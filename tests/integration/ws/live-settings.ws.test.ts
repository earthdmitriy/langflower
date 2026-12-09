import type { RuntimeRunnerEvent } from '@langflower/runtime';
import {
	interruptRunner,
	sendHitlInput,
	startRunner,
	waitForRunnerOutput,
	waitSessionReady,
	type LangflowerWsClient,
} from '@langflower/shared/langflower-ws-waits';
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
import {
	chatLoopNode,
	edge,
	fakeLlmNode,
	savePayload,
	scenarioMetadata,
	stringNode,
} from '../helpers/workflow-scenario-builders.js';
import {
	createLangflowerWsClient,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';

const usedModel = (model: string) => (value: unknown) =>
	typeof value === 'object' &&
	value !== null &&
	'model' in value &&
	value.model === model;

describe('settings changed during a run (WS)', () => {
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

	it('an agent takes a new model on its next turn, and the change runs no turn', async () => {
		const agent = fakeLlmNode(
			'agent',
			{ x: 280, y: 0 },
			{ tokenDelayMs: 0, rolePreset: 'custom', model: 'first-model' },
		);
		await seedWorkflowFromDisk(
			client,
			projectDir,
			savePayload(
				'live-settings',
				scenarioMetadata('Live settings'),
				[
					stringNode('goal', 'hi', { x: 0, y: 0 }, 'Goal'),
					agent,
					chatLoopNode('chat', { x: 560, y: 0 }),
				],
				[
					edge('e-goal', 'goal', 'value', 'agent', 'userPrompt'),
					edge('e-chat', 'agent', 'response', 'chat', 'result'),
					edge('e-feedback', 'chat', 'feedback', 'agent', 'feedback'),
				],
			),
		);
		const responses: unknown[] = [];
		const sub = client['runner.port'].subscribe(
			(event: RuntimeRunnerEvent) => {
				if (
					event[0] === 'out' &&
					event[1] === 'agent' &&
					event[2] === 'response' &&
					'value' in event[3]
				) {
					responses.push(event[3].value);
				}
			},
		);

		const firstTurn = waitForRunnerOutput(client, {
			nodeId: 'agent',
			portId: 'usage',
			predicate: usedModel('first-model'),
		});
		const firstResponse = waitForRunnerOutput(client, {
			nodeId: 'agent',
			portId: 'response',
		});
		await startRunner(client);
		await Promise.all([firstTurn, firstResponse]);

		const updated = waitForRunnerOutput(client, {
			nodeId: 'agent',
			portId: 'usage',
			predicate: usedModel('second-model'),
		});
		client['editor.updateNode.requested'].next({
			nodeId: 'agent',
			params: { ...agent.params, model: 'second-model' },
		});
		// No turn runs for the change itself.
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(responses).toHaveLength(1);

		const secondResponse = waitForRunnerOutput(client, {
			nodeId: 'agent',
			portId: 'response',
		});
		await sendHitlInput(client, {
			nodeId: 'chat',
			portId: 'message',
			payload: 'more',
		});
		await Promise.all([updated, secondResponse]);
		expect(responses).toHaveLength(2);

		sub.unsubscribe();
		await interruptRunner(client);
	}, 60_000);
});
