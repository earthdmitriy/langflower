import fs from 'node:fs/promises';
import path from 'node:path';
import {
	interruptRunner,
	waitSessionReady,
	type LangflowerWsClient,
} from '@langflower/shared/langflower-ws-waits';
import { filter, firstValueFrom, take, timeout } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
	writeWorkflowDocument,
} from '../helpers/temp-project.js';
import {
	startTestServer,
	stopTestServer,
	type TestServerHandle,
} from '../helpers/test-server.js';
import { toolLogText } from '../helpers/tool-log-text.js';
import {
	edge,
	fakeLlmNode,
	previewNode,
	savePayload,
	scenarioMetadata,
	stringNode,
	ui,
} from '../helpers/workflow-scenario-builders.js';
import {
	createLangflowerWsClient,
	runFromNodeAndWaitForOutput,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';

const call = (name: string, args: Record<string, unknown> = {}) => ({
	toolCalls: [{ name, arguments: args }],
});

describe('activate_workflow (WS)', () => {
	let projectDir: string | undefined;
	let urls: TestServerHandle | undefined;
	let client: LangflowerWsClient | undefined;

	afterEach(async () => {
		client?.close();
		client = undefined;
		await stopTestServer(urls);
		urls = undefined;
		if (projectDir !== undefined) {
			await removeTempProject(projectDir);
			projectDir = undefined;
		}
	});

	const open = async (turns: readonly unknown[]) => {
		projectDir = await createTempProject();
		// A second workflow the agent will activate.
		await writeWorkflowDocument(
			projectDir,
			savePayload(
				'target',
				scenarioMetadata('Target'),
				[
					stringNode('prompt-1', 'hello', { x: 0, y: 0 }, 'Prompt'),
					previewNode('preview-1', { x: 320, y: 0 }, 'Preview'),
				],
				[edge('e1', 'prompt-1', 'value', 'preview-1', 'input')],
			),
		);

		urls = await startTestServer({ projectDir });
		const ws = createLangflowerWsClient(urls.wsUrl);
		client = ws;
		await waitSessionReady(ws);

		await seedWorkflowFromDisk(
			ws,
			projectDir,
			savePayload(
				'main',
				scenarioMetadata('Main'),
				[
					fakeLlmNode(
						'llm-1',
						{ x: 400, y: 0 },
						{
							tokenDelayMs: 0,
							maxIterations: 8,
							scriptedToolTurns: turns,
						},
					),
					stringNode('prompt-1', 'go', { x: 0, y: 240 }, 'Prompt'),
					previewNode('preview-1', { x: 800, y: 0 }),
					{
						id: 'lf-tools',
						type: 'common-langflower-tools',
						params: {},
						inputs: {},
						ui: ui(0, 0, 'Langflower Tools'),
					},
				],
				[
					edge('e-in', 'prompt-1', 'value', 'llm-1', 'userPrompt'),
					edge('e-out', 'llm-1', 'response', 'preview-1', 'input'),
					edge('e-tools', 'lf-tools', 'tools', 'llm-1', 'tools'),
				],
			),
		);

		const toolLogs: string[] = [];
		ws['runner.port'].subscribe((event) => {
			if (
				event[0] === 'out' &&
				'value' in event[3] &&
				event[2] === 'toolLog'
			) {
				toolLogs.push(toolLogText(event[3].value));
			}
		});

		return { ws, toolLogs };
	};

	it('stops the running agent and opens the target as a fresh session', async () => {
		const { ws, toolLogs } = await open([
			call('activate_workflow', { workflow: 'target' }),
			// The switch stops the run; this turn is a fallback that should
			// never be needed.
			{ text: 'done' },
		]);

		const interrupted = firstValueFrom(
			ws['runner.interrupted'].pipe(take(1)),
		);
		const currentTarget = firstValueFrom(
			ws['workflow.current.snapshot'].pipe(
				filter((snap) => snap.activeWorkflow?.workflowId === 'target'),
				take(1),
				timeout(60_000),
			),
		);
		const freshSession = firstValueFrom(
			ws['workflowSession.current.snapshot'].pipe(
				filter(
					(snap) =>
						snap.workflowId === 'target' &&
						typeof snap.sessionId === 'string' &&
						snap.sessionId.length > 0,
				),
				take(1),
				timeout(60_000),
			),
		);
		const feedCleared = firstValueFrom(
			ws['executionFeed.snapshot'].pipe(
				filter((snap) => snap === null),
				take(1),
				timeout(60_000),
			),
		);
		const listHasBoth = firstValueFrom(
			ws['workflow.list.snapshot'].pipe(
				filter((snap) => {
					const ids = snap.workflows.map((w) => w.workflowId);
					return ids.includes('main') && ids.includes('target');
				}),
				take(1),
				timeout(60_000),
			),
		);

		// Start the agent. It will call activate_workflow, the server will
		// return the result and then stop the run + switch workflows.
		ws['runner.startNode.requested'].next(['llm-1']);

		await interrupted;
		const current = await currentTarget;
		const sessionSnap = await freshSession;
		await feedCleared;
		const list = await listHasBoth;

		expect(current.activeWorkflow?.workflowId).toBe('target');
		expect(current.activeWorkflow?.metadata.name).toBe('Target');
		expect(sessionSnap.sessionId).not.toBeNull();
		expect(sessionSnap.points).toEqual([]);
		// The temp project seeds product workflows (starter, advanced-coder, …)
		// plus the harness `example`; the catalog must list all of them and ours.
		const ids = list.workflows.map((w) => w.workflowId);
		expect(ids).toContain('main');
		expect(ids).toContain('target');

		const log = toolLogs.join('\n');
		expect(log).toContain('Opening "Target" (target)');
		expect(log).toContain('fresh session');
	}, 90_000);

	it('refuses a repair-needed target and the agent keeps running', async () => {
		// Corrupt the target on disk so load drops an unknown node.
		// (We need projectDir; open() sets it.)
		const { ws, toolLogs } = await open([
			call('activate_workflow', { workflow: 'broken' }),
			{ text: 'stayed' },
		]);

		// Write the broken workflow after open() created the temp project.
		await writeWorkflowDocument(
			projectDir!,
			savePayload(
				'broken',
				scenarioMetadata('Broken'),
				[
					stringNode('ok', 'x', { x: 0, y: 0 }, 'Ok'),
					{
						id: 'ghost',
						type: 'no-such-type',
						params: {},
						inputs: {},
						ui: { position: { x: 200, y: 0 } },
					},
				],
				[],
			),
		);

		const result = await runFromNodeAndWaitForOutput(ws, 'llm-1', {
			nodeId: 'llm-1',
			portId: 'response',
			predicate: (value) =>
				typeof value === 'string' && value.includes('stayed'),
		});

		expect(result.output[3]).toMatchObject({
			value: expect.stringContaining('stayed'),
		});
		const log = toolLogs.join('\n');
		expect(log).toContain('needs repair');
		expect(log).toContain('nodes: ghost');
		await interruptRunner(ws);
	}, 90_000);

	// The unbound-dirty refusal is covered by unit tests
	// (activate-workflow.test.ts): a running agent always has a bound session
	// (ensureSessionForRun binds at run start), so it cannot observe that state.
});
