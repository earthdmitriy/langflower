import type { RuntimeRunnerEvent } from '@langflower/runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
} from '../helpers/temp-project.js';
import {
	startTestServer,
	stopTestServer,
	type TestServerHandle,
} from '../helpers/test-server.js';
import { fakeLlmForemanWorkflow } from '../helpers/scenarios/fake-llm.js';
import { toolLogText } from '../helpers/tool-log-text.js';
import {
	createLangflowerWsClient,
	runFullGraphAndWaitForOutput,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';
import {
	interruptRunner,
	type LangflowerWsClient,
	waitSessionReady,
} from '@langflower/shared/langflower-ws-waits';

describe('execute Foreman (WS bridge)', () => {
	let projectDir: string;
	let urls: TestServerHandle;
	let client: LangflowerWsClient;

	beforeAll(async () => {
		projectDir = await createTempProject();
		urls = await startTestServer({ projectDir });
		client = createLangflowerWsClient(urls.wsUrl);
		await waitSessionReady(client);
	});

	afterAll(async () => {
		client.close();
		await stopTestServer(urls);
		await removeTempProject(projectDir);
	});

	const collect = (
		nodeId: string,
		portId: string,
	): {
		readonly values: unknown[];
		readonly stop: () => void;
	} => {
		const values: unknown[] = [];
		const sub = client['runner.port'].subscribe(
			(event: RuntimeRunnerEvent) => {
				if (
					event[0] === 'out' &&
					'value' in event[3] &&
					event[1] === nodeId &&
					event[2] === portId
				) {
					values.push(event[3].value);
				}
			},
		);
		return { values, stop: () => sub.unsubscribe() };
	};

	it('holds the Coder answer until the Foreman accepts it', async () => {
		await seedWorkflowFromDisk(
			client,
			projectDir,
			fakeLlmForemanWorkflow({
				name: 'fake-llm-foreman-accept',
				coder: [{ text: 'Plan written to plan.md.' }],
				foreman: [
					{
						toolCalls: [
							{ name: 'accept', arguments: { target: 'Coder' } },
						],
					},
					{ toolCalls: [{ name: 'wait' }] },
				],
			}),
		);
		const coderNotices = collect('coder', 'recovery');
		const bossLog = collect('boss', 'toolLog');

		const { output } = await runFullGraphAndWaitForOutput(client, {
			nodeId: 'preview-1',
			portId: 'text',
			predicate: (value) => value === 'Plan written to plan.md.',
		});

		coderNotices.stop();
		bossLog.stop();
		expect(output[3].value).toBe('Plan written to plan.md.');
		expect(coderNotices.values).toContainEqual(
			expect.objectContaining({
				code: 'suspended',
				pausedBy: { nodeId: 'boss', title: 'Boss' },
			}),
		);
		expect(bossLog.values.map(toolLogText)).toEqual(
			expect.arrayContaining([
				'→ accept({"target":"Coder"})',
				"← accept: Accepted Coder's answer.",
			]),
		);

		await interruptRunner(client);
	});

	it('rejects with send; the Coder continues and the next answer is accepted', async () => {
		await seedWorkflowFromDisk(
			client,
			projectDir,
			fakeLlmForemanWorkflow({
				name: 'fake-llm-foreman-reject',
				coder: [
					{ text: 'Done.' },
					{ text: 'Wrote plan.md with three steps.' },
				],
				foreman: [
					{
						toolCalls: [
							{
								name: 'send',
								arguments: {
									target: 'Coder',
									text: 'No write call this turn; write plan.md.',
								},
							},
						],
					},
					{ toolCalls: [{ name: 'wait' }] },
					{
						toolCalls: [
							{ name: 'accept', arguments: { target: 'Coder' } },
						],
					},
					{ toolCalls: [{ name: 'wait' }] },
				],
			}),
		);
		const coderResponses = collect('coder', 'response');

		const { output } = await runFullGraphAndWaitForOutput(client, {
			nodeId: 'preview-1',
			portId: 'text',
			predicate: (value) => value === 'Wrote plan.md with three steps.',
		});

		coderResponses.stop();
		expect(output[3].value).toBe('Wrote plan.md with three steps.');
		// The rejected answer never left the Coder.
		expect(coderResponses.values).toEqual([
			'Wrote plan.md with three steps.',
		]);

		await interruptRunner(client);
	});
});
