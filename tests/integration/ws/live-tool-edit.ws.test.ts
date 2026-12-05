import fs from 'node:fs/promises';
import path from 'node:path';
import type { NodeId, RuntimeRunnerEvent } from '@langflower/runtime';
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

const TOOL_TYPE = 'fixture-live-tools';

const toolSource = `import { defineToolRegistrations } from '@langflower/node-sdk';

export default defineToolRegistrations({
	type: '${TOOL_TYPE}',
	displayName: 'Live Tools',
	category: 'Tools',
	tools: [
		{
			toolId: 'live_echo',
			description: 'Returns a tag.',
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
			handler: async () => 'live-tag',
		},
	],
});
`;

const writeToolPack = async (projectDir: string): Promise<void> => {
	const packDir = path.join(projectDir, '.langflower', 'nodes', 'live-pack');
	await fs.mkdir(packDir, { recursive: true });
	await fs.writeFile(
		path.join(packDir, 'package.json'),
		JSON.stringify({
			name: 'live-pack',
			version: '0.0.0',
			private: true,
			type: 'module',
		}),
		'utf8',
	);
	await fs.writeFile(path.join(packDir, 'live.ts'), toolSource, 'utf8');
};

const call = (name: string, args: Record<string, unknown> = {}) => ({
	toolCalls: [{ name, arguments: args }],
});

describe('live tool edits during a run (WS)', () => {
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

	const open = async (
		turns: readonly unknown[],
		options: { readonly langflowerTools: boolean },
	) => {
		projectDir = await createTempProject();
		await writeToolPack(projectDir);
		await writeWorkflowDocument(
			projectDir,
			savePayload(
				'other',
				scenarioMetadata('Other'),
				[stringNode('note', 'old', { x: 0, y: 0 }, 'Note')],
				[],
			),
		);
		urls = await startTestServer({ projectDir });
		const ws = createLangflowerWsClient(urls.wsUrl);
		client = ws;
		const compiled = firstValueFrom(
			ws['customPalette.snapshot'].pipe(
				filter(({ status }) => status === 'ok'),
				take(1),
				timeout(60_000),
			),
		);
		await waitSessionReady(ws);
		await compiled;

		await seedWorkflowFromDisk(
			ws,
			projectDir,
			savePayload(
				'live-tools',
				scenarioMetadata('Live Tools'),
				[
					fakeLlmNode(
						'llm-1',
						{ x: 400, y: 0 },
						{
							tokenDelayMs: 0,
							toolPermissions: { read: 'ask' },
							maxIterations: 12,
							scriptedToolTurns: turns,
						},
					),
					stringNode('prompt-1', 'go', { x: 0, y: 240 }, 'Prompt'),
					previewNode('preview-1', { x: 800, y: 0 }),
					...(options.langflowerTools
						? [
								{
									id: 'lf-tools',
									type: 'common-langflower-tools',
									params: {},
									inputs: {},
									ui: ui(0, 0, 'Langflower Tools'),
								},
							]
						: []),
				],
				[
					edge('e-in', 'prompt-1', 'value', 'llm-1', 'userPrompt'),
					edge('e-out', 'llm-1', 'response', 'preview-1', 'input'),
					...(options.langflowerTools
						? [
								edge(
									'e-tools',
									'lf-tools',
									'tools',
									'llm-1',
									'tools',
								),
							]
						: []),
				],
			),
		);

		const toolLogs: string[] = [];
		ws['runner.port'].subscribe((event: RuntimeRunnerEvent) => {
			if (
				event[0] === 'out' &&
				'value' in event[3] &&
				event[2] === 'toolLog'
			) {
				toolLogs.push(toolLogText(event[3].value));
			}
		});

		return { ws, toolLogs, projectDir };
	};

	const runToEnd = (ws: LangflowerWsClient) =>
		runFromNodeAndWaitForOutput(ws, 'llm-1', {
			nodeId: 'llm-1',
			portId: 'response',
			predicate: (value) =>
				typeof value === 'string' && value.includes('finished'),
		});

	it('an agent adds and wires a tool, calls it, and loses it when unwired', async () => {
		const { ws, toolLogs } = await open(
			[
				call('edit_workflow', {
					edits: [
						{
							op: 'addNode',
							ref: 't',
							type: TOOL_TYPE,
							label: 'Live',
						},
						{ op: 'addWire', from: 't.tools', to: 'llm-1.tools' },
					],
				}),
				call('live_echo'),
				call('edit_workflow', {
					edits: [
						{
							op: 'removeWire',
							from: 'Live.tools',
							to: 'llm-1.tools',
						},
					],
				}),
				call('live_echo'),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);
		const addedNodes = firstValueFrom(ws['editor.addNodes']);
		const addedEdges = firstValueFrom(ws['editor.addEdges']);
		const deletedEdges = firstValueFrom(ws['editor.deleteEdges']);
		const fitted = firstValueFrom(ws['editor.fit']);

		await runToEnd(ws);

		const log = toolLogs.join('\n');
		expect(log).toContain('during its run');
		expect(log).toContain('(live now)');
		expect(log.match(/← live_echo: live-tag/g)).toHaveLength(1);

		// Other tabs see the same edits, then zoom to fit.
		expect((await addedNodes)[0]?.type).toBe(TOOL_TYPE);
		expect((await addedEdges)[0]?.toNodeId).toBe('llm-1');
		expect(await deletedEdges).toHaveLength(1);
		await fitted;
		await interruptRunner(ws);
	}, 90_000);

	it('an agent edits a workflow that is not open, and a refused batch changes nothing', async () => {
		const {
			ws,
			toolLogs,
			projectDir: dir,
		} = await open(
			[
				call('edit_workflow', {
					workflow: 'Other',
					edits: [
						{
							op: 'updateNode',
							node: 'Note',
							inputs: { value: 'new' },
						},
					],
				}),
				call('edit_workflow', {
					edits: [
						{ op: 'addNode', ref: 't', type: TOOL_TYPE },
						{ op: 'removeNode', node: 'Prompt' },
					],
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);
		const changes: unknown[] = [];
		ws['editor.addNodes'].subscribe((nodes) => changes.push(nodes));

		await runToEnd(ws);

		const log = toolLogs.join('\n');
		expect(log).toContain('Saved "Other" (other)');
		expect(log).toContain(
			'removing a node is not possible while the workflow runs.',
		);
		expect(changes).toEqual([]);
		const other = JSON.parse(
			await fs.readFile(
				path.join(dir, '.langflower', 'workflows', 'other.json'),
				'utf8',
			),
		) as { graph: { nodes: { inputs: unknown }[] } };
		expect(other.graph.nodes[0]?.inputs).toEqual({ value: 'new' });
		await interruptRunner(ws);
	}, 90_000);

	it('an agent tries a custom node beside its run without changing the canvas', async () => {
		const { ws, toolLogs } = await open(
			[
				call('try_node', { nodeType: TOOL_TYPE }),
				call('try_node', { nodeType: 'common-string' }),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);
		const changes: unknown[] = [];
		ws['editor.addNodes'].subscribe((nodes) => changes.push(nodes));

		await runToEnd(ws);

		const log = toolLogs.join('\n');
		expect(log).toContain(`${TOOL_TYPE} gave:`);
		expect(log).toContain('tools: live_echo');
		expect(log).toContain('try_node runs custom nodes.');
		expect(changes).toEqual([]);
		await interruptRunner(ws);
	}, 90_000);

	it('the user adds and connects a tool during a run', async () => {
		const { ws, toolLogs } = await open(
			[
				call('read', { path: 'package.json' }),
				call('live_echo'),
				{ text: 'finished' },
			],
			{ langflowerTools: false },
		);
		// The agent waits at a permission question while the user edits.
		const asked = firstValueFrom(ws['runner.permission.ask']);
		const done = runToEnd(ws);
		const ask = await asked;

		const added = firstValueFrom(ws['editor.addNodes']);
		ws['editor.addNode.requested'].next({
			type: TOOL_TYPE,
			position: { x: 0, y: 0 },
		});
		const [node] = await added;
		const wired = firstValueFrom(ws['editor.addEdges']);
		ws['editor.addEdge.requested'].next({
			fromNodeId: node!.id as NodeId,
			fromPort: ['tools', 0],
			toNodeId: 'llm-1' as NodeId,
			toPort: ['tools', 0],
		});
		await wired;
		ws['runner.permission.reply'].next({
			runId: ask.runId,
			askId: ask.askId,
			decision: 'allow',
		});
		await done;

		expect(toolLogs.join('\n')).toContain('← live_echo: live-tag');
		await interruptRunner(ws);
	}, 90_000);

	it('an agent without Langflower Tools cannot change the workflow', async () => {
		const { ws, toolLogs } = await open(
			[
				call('edit_workflow', {
					edits: [{ op: 'addNode', ref: 't', type: TOOL_TYPE }],
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: false },
		);
		const changes: unknown[] = [];
		ws['editor.addNodes'].subscribe((nodes) => changes.push(nodes));

		await runToEnd(ws);

		expect(toolLogs.join('\n')).not.toContain('during its run');
		expect(changes).toEqual([]);
		await interruptRunner(ws);
	}, 90_000);
});
