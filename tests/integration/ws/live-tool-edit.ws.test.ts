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

const GATE_TYPE = 'fixture-live-gate';

/** Passes its trigger on with proof that it got a run context. */
const gateSource = `import { defineReactiveNode } from '@langflower/node-sdk';

export default defineReactiveNode({
	type: '${GATE_TYPE}',
	displayName: 'Live Gate',
	category: 'Logic',
	uiSchema: [] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const trigger = makeInput<unknown>('trigger', {
			name: 'trigger',
			dynamic: true,
			required: true,
			defaultValue: null,
		});
		const ok$ = combineInputs([trigger, ctx], ([value, ec]) =>
			\`checked \${String(value)} in \${ec.projectDir ? 'the project' : 'no project'}\`,
		);
		return {
			inputs: [trigger],
			outputs: [configureOutput('ok', ok$, { wireType: 'string' })],
		};
	},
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
	await fs.writeFile(path.join(packDir, 'gate.ts'), gateSource, 'utf8');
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
		options: {
			readonly langflowerTools: boolean;
			readonly bash?: 'ask' | 'deny';
		},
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
							toolPermissions: {
								read: 'ask',
								...(options.bash === undefined
									? {}
									: { bash: options.bash }),
							},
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
		// The result names the caller's tool change, so a model notices it.
		expect(log).toContain('Your tools now include: live_echo.');
		expect(log).toContain('No longer in your tools: live_echo.');

		// Other tabs see the same edits, then zoom to fit.
		expect((await addedNodes)[0]?.type).toBe(TOOL_TYPE);
		expect((await addedEdges)[0]?.toNodeId).toBe('llm-1');
		expect(await deletedEdges).toHaveLength(1);
		await fitted;
		await interruptRunner(ws);
	}, 90_000);

	it('an agent inserts a node after its own response, and its answer passes through it', async () => {
		const { ws, toolLogs } = await open(
			[
				call('edit_workflow', {
					edits: [
						{
							op: 'removeWire',
							from: 'llm-1.response',
							to: 'preview-1.input',
						},
						{
							op: 'addNode',
							ref: 'gate',
							type: 'common-string',
							label: 'Gate',
						},
						{
							op: 'addWire',
							from: 'llm-1.response',
							to: 'gate.value',
						},
						{
							op: 'addWire',
							from: 'gate.value',
							to: 'preview-1.input',
						},
					],
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);
		const finishedAt = (direction: 'in' | 'out', port: string) =>
			firstValueFrom(
				ws['runner.port'].pipe(
					filter(
						(event: RuntimeRunnerEvent) =>
							event[0] === direction &&
							event[2] === port &&
							'value' in event[3] &&
							typeof event[3].value === 'string' &&
							event[3].value.includes('finished'),
					),
					take(1),
					timeout(60_000),
				),
			);
		const added = firstValueFrom(ws['editor.addNodes']);
		const gateOut = finishedAt('out', 'value');
		const previewIn = finishedAt('in', 'input');

		await runToEnd(ws);
		const [gate] = await added;

		// The answer reaches the preview through the new node.
		expect((await gateOut)[1]).toBe(gate?.id);
		expect((await previewIn)[1]).toBe('preview-1');
		expect(gate?.type).toBe('common-string');
		const log = toolLogs.join('\n');
		expect(log).toContain('(live now)');
		expect(log).not.toContain('Nothing changed');
		await interruptRunner(ws);
	}, 90_000);

	const gateSaid = (ws: LangflowerWsClient, text: string) =>
		firstValueFrom(
			ws['runner.port'].pipe(
				filter(
					(event: RuntimeRunnerEvent) =>
						event[0] === 'out' &&
						event[2] === 'ok' &&
						'value' in event[3] &&
						event[3].value === text,
				),
				take(1),
				timeout(60_000),
			),
		);

	it('a value → gate → preview branch with no wire to the run stays outside it', async () => {
		const { ws, toolLogs } = await open(
			[
				call('edit_workflow', {
					edits: [
						{
							op: 'addNode',
							ref: 'v',
							type: 'common-string',
							label: 'Value',
						},
						{
							op: 'addNode',
							ref: 'gate',
							type: GATE_TYPE,
							label: 'Gate',
						},
						{ op: 'addNode', ref: 'show', type: 'common-preview' },
						{ op: 'addWire', from: 'gate.ok', to: 'show.input' },
					],
				}),
				call('edit_node', {
					node: 'Value',
					inputs: { value: 'build' },
				}),
				call('edit_workflow', {
					edits: [
						{
							op: 'addWire',
							from: 'Value.value',
							to: 'Gate.trigger',
						},
					],
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);
		const said: unknown[] = [];
		const subscription = ws['runner.port']
			.pipe(
				filter(
					(event: RuntimeRunnerEvent) =>
						event[0] === 'out' && event[2] === 'ok',
				),
			)
			.subscribe((event) => said.push(event[3]));

		await runToEnd(ws);
		subscription.unsubscribe();
		expect(said).toEqual([]);

		const log = toolLogs.join('\n');
		expect(log).toContain('(live now)');
		expect(log).toContain('The node gets the new input values now.');
		await interruptRunner(ws);
	}, 90_000);

	it('a gate wired from an output that already has a value checks it at once', async () => {
		const { ws } = await open(
			[
				call('edit_workflow', {
					edits: [
						{ op: 'addNode', ref: 'gate', type: GATE_TYPE },
						{ op: 'addNode', ref: 'show', type: 'common-preview' },
						{
							op: 'addWire',
							from: 'Prompt.value',
							to: 'gate.trigger',
						},
						{ op: 'addWire', from: 'gate.ok', to: 'show.input' },
					],
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);
		const verdict = gateSaid(ws, 'checked go in the project');

		await runToEnd(ws);
		await verdict;
		await interruptRunner(ws);
	}, 90_000);

	it('an agent fires a gate through a loop handle it adds and wires in one edit', async () => {
		const { ws, toolLogs } = await open(
			[
				call('edit_workflow', {
					edits: [
						{
							op: 'addNode',
							ref: 'handle',
							type: 'common-loop-handle',
							label: 'Check',
						},
						{ op: 'addNode', ref: 'gate', type: GATE_TYPE },
						{
							op: 'addWire',
							from: 'handle.task',
							to: 'gate.trigger',
						},
						{
							op: 'addWire',
							from: 'gate.ok',
							to: 'handle.taskResult',
						},
						{
							op: 'addWire',
							from: 'handle.tool',
							to: 'llm-1.tools',
						},
					],
				}),
				call('edit_node', {
					node: 'Check',
					inputs: { name: 'run_check' },
				}),
				call('run_check', { task: 'build' }),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);

		await runToEnd(ws);

		const log = toolLogs.join('\n');
		expect(log).toContain('← run_check: checked build in the project');
		await interruptRunner(ws);
	}, 90_000);

	it('an agent edits a workflow that is not open, and a refused batch changes nothing', async () => {
		const {
			ws,
			toolLogs,
			projectDir: dir,
		} = await open(
			[
				call('edit_node', {
					workflow: 'Other',
					node: 'Note',
					inputs: { value: 'new' },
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
		expect(log).toContain('Saved "Other": Note — inputs.value.');
		expect(log).toContain(
			'was in the run from its start; remove it after the run stops.',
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

	it('an agent reads and changes the settings of an agent node', async () => {
		const { ws, toolLogs } = await open(
			[
				call('read_node', { node: 'llm-1' }),
				call('edit_node', {
					node: 'llm-1',
					label: 'Writer',
					settings: {
						maxIterations: 20,
						toolPermissions: { read: 'allow' },
					},
				}),
				call('edit_node', {
					node: 'Writer',
					settings: { toolPermissions: { nope: 'allow' } },
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true },
		);
		const updated = firstValueFrom(
			ws['editor.updateNodes'].pipe(
				filter((nodes) => nodes.some((node) => node.id === 'llm-1')),
				take(1),
				timeout(60_000),
			),
		);

		await runToEnd(ws);

		const log = toolLogs.join('\n');
		expect(log).toMatch(/- read: ask \(may be /);
		expect(log).toContain(
			'The node takes the new settings from its next step',
		);
		expect(log).toContain('settings.toolPermissions: no tool "nope"');
		const node = (await updated).find((item) => item.id === 'llm-1');
		expect(node?.ui.label).toBe('Writer');
		expect(node?.params).toMatchObject({
			maxIterations: 20,
			toolPermissions: { read: 'allow' },
		});
		await interruptRunner(ws);
	}, 90_000);

	it('an agent tries a custom and a built-in node beside its run without changing the canvas', async () => {
		const { ws, toolLogs } = await open(
			[
				call('try_node', { nodeType: TOOL_TYPE }),
				call('try_node', {
					nodeType: 'common-string',
					inputs: { value: 'built-in tried' },
				}),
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
		expect(log).toContain('common-string gave:');
		expect(log).toContain('built-in tried');
		expect(changes).toEqual([]);
		await interruptRunner(ws);
	}, 90_000);

	it('try_node on a CLI node follows the agent bash permission: deny refuses it', async () => {
		const {
			ws,
			toolLogs,
			projectDir: dir,
		} = await open(
			[
				call('try_node', {
					nodeType: 'common-cli',
					inputs: {
						command: 'echo shell-ran > shell-marker.txt',
						run: 'go',
					},
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true, bash: 'deny' },
		);

		await runToEnd(ws);

		expect(toolLogs.join('\n')).toContain('Permission denied for bash');
		await expect(
			fs.access(path.join(dir, 'shell-marker.txt')),
		).rejects.toThrow();
		await interruptRunner(ws);
	}, 90_000);

	it.each([
		['allow', 'shell-ran', true],
		['deny', 'The user denied bash', false],
	] as const)(
		'try_node on a CLI node asks the user when bash is ask: %s',
		async (decision, logged, ran) => {
			const {
				ws,
				toolLogs,
				projectDir: dir,
			} = await open(
				[
					call('try_node', {
						nodeType: 'common-cli',
						inputs: {
							command: 'echo shell-ran > shell-marker.txt',
							run: 'go',
						},
					}),
					{ text: 'finished' },
				],
				{ langflowerTools: true, bash: 'ask' },
			);
			const asked: { toolId: string; detail: string }[] = [];
			ws['runner.permission.ask'].subscribe((ask) => {
				if (ask.toolId === 'bash') {
					asked.push(ask);
					ws['runner.permission.reply'].next({
						runId: ask.runId,
						askId: ask.askId,
						decision,
					});
				}
			});

			await runToEnd(ws);

			expect(asked).toEqual([
				expect.objectContaining({
					toolId: 'bash',
					detail: 'echo shell-ran > shell-marker.txt',
				}),
			]);
			if (!ran) {
				expect(toolLogs.join('\n')).toContain(logged);
			}
			await expect(
				fs.access(path.join(dir, 'shell-marker.txt')).then(
					() => true,
					() => false,
				),
			).resolves.toBe(ran);
			await interruptRunner(ws);
		},
		90_000,
	);

	it('edit_node does not set a CLI command the agent bash permission denies', async () => {
		const {
			ws,
			toolLogs,
			projectDir: dir,
		} = await open(
			[
				call('edit_workflow', {
					workflow: 'Other',
					edits: [{ op: 'addNode', ref: 'sh', type: 'common-cli' }],
				}),
				call('edit_node', {
					workflow: 'Other',
					node: 'sh',
					inputs: { command: 'echo no' },
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true, bash: 'deny' },
		);

		await runToEnd(ws);

		const log = toolLogs.join('\n');
		expect(log).toContain('Permission denied for bash (echo no)');
		const other = await fs.readFile(
			path.join(dir, '.langflower', 'workflows', 'other.json'),
			'utf8',
		);
		expect(other).not.toContain('echo no');
		await interruptRunner(ws);
	}, 90_000);

	it('edit_workflow does not wire text into a CLI command when the agent bash is ask', async () => {
		const { ws, toolLogs } = await open(
			[
				call('edit_workflow', {
					workflow: 'Other',
					edits: [
						{ op: 'addNode', ref: 'sh', type: 'common-cli' },
						{ op: 'addWire', from: 'Note.value', to: 'sh.command' },
					],
				}),
				{ text: 'finished' },
			],
			{ langflowerTools: true, bash: 'ask' },
		);

		await runToEnd(ws);

		const log = toolLogs.join('\n');
		expect(log).toContain('Set the command with edit_node');
		expect(log).toContain('Nothing changed.');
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
