import {
	contextSymbol,
	defineReactiveNode,
	type ToolHandle,
} from '@langflower/node-sdk';
import { RuntimeFacade } from '@langflower/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { delay, filter, firstValueFrom, map, of, type Observable } from 'rxjs';
import { toolInvokeNode } from '../../tools/tool-invoke/node.js';
import { loopHandleNode } from './node.js';

type ChainStep = (value: string, count: number) => string;

/** One chain node: `input` → `output`, optionally delayed. */
const defineChain = (type: string, step: ChainStep, delayMs = 0) =>
	defineReactiveNode({
		type,
		displayName: type,
		uiSchema: [] as const,
		bind(_ctx, { makeInput, configureOutput }) {
			let count = 0;
			const input = makeInput<unknown>('input', {
				name: 'input',
				dynamic: true,
				required: true,
			});
			const stepped$ = input.pipeValue(
				map((value) => {
					count += 1;
					return step(String(value), count);
				}),
			);
			const output$ =
				delayMs > 0 ? stepped$.pipeValue(delay(delayMs)) : stepped$;

			return {
				inputs: [input],
				outputs: [
					configureOutput('output', output$, { wireType: 'string' }),
				],
			};
		},
	});

/** Swallows every task and never answers. */
const sinkChain = defineReactiveNode({
	type: 'test-handle-sink',
	displayName: 'Sink',
	uiSchema: [] as const,
	bind(_ctx, { makeInput, configureOutput }) {
		const input = makeInput<unknown>('input', {
			name: 'input',
			dynamic: true,
			required: true,
		});

		return {
			inputs: [input],
			outputs: [
				configureOutput(
					'output',
					input.pipeValue(filter(() => false)),
					{ wireType: 'string' },
				),
			],
		};
	},
});

const nodeContext = (nodeId: string, uiSchema: readonly unknown[] = []) => [
	{
		portId: contextSymbol,
		slotIndex: 0,
		value: {
			projectDir: '/tmp',
			runId: 'test',
			nodeId,
			params: {},
			uiSchema,
		},
	},
];

const toolCtx = { projectDir: '/tmp', runId: 'test' };

const tick = (ms = 30): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

type Rig = {
	readonly runtime: RuntimeFacade;
	readonly tool: ToolHandle;
	readonly taskEmissions: readonly string[];
};

const openRigs: RuntimeFacade[] = [];

afterEach(() => {
	for (const runtime of openRigs.splice(0)) {
		runtime.runner.interrupt('cancel');
		runtime.runner.dispose();
		runtime.editor.dispose();
	}
});

const startRig = async (
	chain: ReturnType<typeof defineChain> | typeof sinkChain,
	options: { readonly name?: string; readonly viaStartNode?: boolean } = {},
): Promise<Rig> => {
	const runtime = new RuntimeFacade({ log: false });
	openRigs.push(runtime);
	const handle = loopHandleNode.getInstance();
	const body = chain.getInstance();

	if (options.name !== undefined) {
		handle.inputs.name.connect(of(options.name));
	}

	for (const [nodeId, instance] of [
		['h', handle],
		['body', body],
	] as const) {
		runtime.editor.addNode({
			nodeId,
			inputs: instance.inputs,
			outputs: instance.outputs,
			bypassPorts: instance.bypassPorts,
		});
	}

	runtime.editor.addEdge({
		fromNodeId: 'h',
		fromPort: ['task', 0],
		toNodeId: 'body',
		toPort: ['input', 0],
	});
	runtime.editor.addEdge({
		fromNodeId: 'body',
		fromPort: ['output', 0],
		toNodeId: 'h',
		toPort: ['taskResult', 0],
	});

	const taskEmissions: string[] = [];
	runtime.runner.events$.subscribe((event) => {
		if (
			event[0] === 'out' &&
			'value' in event[3] &&
			event[1] === 'h' &&
			event[2] === 'task'
		) {
			taskEmissions.push(String(event[3].value));
		}
	});

	const toolsPromise = firstValueFrom(
		runtime.runner.events$.pipe(
			filter(
				(event) =>
					event[0] === 'out' &&
					'value' in event[3] &&
					event[1] === 'h' &&
					event[2] === 'tool',
			),
			map((event) =>
				'value' in event[3]
					? (event[3].value as readonly ToolHandle[])
					: [],
			),
		),
	);

	const seeds = {
		h: nodeContext('h', loopHandleNode.uiSchema),
		body: nodeContext('body', chain.uiSchema),
	};
	if (options.viaStartNode === true) {
		runtime.runner.startNode('body', seeds);
	} else {
		runtime.runner.start(seeds);
	}

	const tools = await toolsPromise;
	const tool = tools[0];

	if (tool === undefined) {
		throw new Error('Loop handle announced no tool');
	}

	return { runtime, tool, taskEmissions };
};

const asObservableTool = (tool: ToolHandle): Observable<ToolHandle> => of(tool);

describe('common-loop-handle', () => {
	it('announces one long-running tool with a task-only schema', async () => {
		const { tool } = await startRig(defineChain('test-echo', (v) => v));

		expect(tool.toolId).toBe('Loop_handle');
		expect(tool.name).toBe('Loop handle');
		expect(tool.longRunning).toBe(true);
		expect(tool.inputSchema).toMatchObject({
			type: 'object',
			required: ['task'],
			additionalProperties: false,
		});
		expect(
			Object.keys(
				(tool.inputSchema as { properties: object }).properties,
			),
		).toEqual(['task']);
		await expect(firstValueFrom(asObservableTool(tool))).resolves.toBe(
			tool,
		);
	});

	it('names the tool from the name input', async () => {
		const { tool } = await startRig(
			defineChain('test-echo-n', (v) => v),
			{
				name: 'Planner pipeline',
			},
		);

		expect(tool.name).toBe('Planner pipeline');
		expect(tool.toolId).toBe('Planner_pipeline');
	});

	it('returns the chain result as the tool result', async () => {
		const { tool } = await startRig(
			defineChain('test-echo-1', (v) => `${v}!`),
		);

		await expect(tool.invoke({ task: 'hello' }, toolCtx)).resolves.toBe(
			'hello!',
		);
	});

	it('answers two sequential calls with their own results', async () => {
		const { tool } = await startRig(
			defineChain('test-echo-2', (v, n) => `${v}#${String(n)}`),
		);

		await expect(tool.invoke({ task: 'a' }, toolCtx)).resolves.toBe('a#1');
		await expect(tool.invoke({ task: 'b' }, toolCtx)).resolves.toBe('b#2');
	});

	it('fires the chain again for an identical task string', async () => {
		const { tool, taskEmissions } = await startRig(
			defineChain('test-echo-3', (v, n) => `${v}#${String(n)}`),
		);

		await expect(tool.invoke({ task: 'same' }, toolCtx)).resolves.toBe(
			'same#1',
		);
		await expect(tool.invoke({ task: 'same' }, toolCtx)).resolves.toBe(
			'same#2',
		);
		expect(taskEmissions).toEqual(['same', 'same']);
	});

	it('queues simultaneous calls and runs them one at a time in order', async () => {
		const { tool } = await startRig(
			defineChain('test-echo-4', (v, n) => `${v}#${String(n)}`, 15),
		);

		const results = await Promise.all([
			tool.invoke({ task: 'a' }, toolCtx),
			tool.invoke({ task: 'b' }, toolCtx),
			tool.invoke({ task: 'c' }, toolCtx),
		]);

		expect(results).toEqual(['a#1', 'b#2', 'c#3']);
	});

	it('does not resolve a late call with the previous call result', async () => {
		const { tool } = await startRig(
			defineChain('test-echo-5', (v, n) => `${v}#${String(n)}`, 25),
		);

		const first = await tool.invoke({ task: 'one' }, toolCtx);
		const second = await tool.invoke({ task: 'two' }, toolCtx);

		expect(first).toBe('one#1');
		expect(second).toBe('two#2');
	});

	it('rejects an empty task without queueing it', async () => {
		const { tool, taskEmissions } = await startRig(
			defineChain('test-echo-6', (v) => v),
		);

		await expect(tool.invoke({ task: '   ' }, toolCtx)).resolves.toContain(
			'non-empty task',
		);
		await expect(tool.invoke({}, toolCtx)).resolves.toContain(
			'non-empty task',
		);
		expect(taskEmissions).toEqual([]);
	});

	it('emits no task until a call is made', async () => {
		const { taskEmissions } = await startRig(
			defineChain('test-echo-7', (v) => v),
		);

		await tick();
		expect(taskEmissions).toEqual([]);
	});

	it('emits no stray task when a chain node is the start node', async () => {
		const { taskEmissions, tool } = await startRig(
			defineChain('test-echo-8', (v) => v),
			{ viaStartNode: true },
		);

		await tick();
		expect(taskEmissions).toEqual([]);
		await expect(tool.invoke({ task: 'x' }, toolCtx)).resolves.toBe('x');
	});

	it('settles a pending call when the run is stopped', async () => {
		const { runtime, tool } = await startRig(sinkChain);

		const pending = tool.invoke({ task: 'never answered' }, toolCtx);
		await tick();
		runtime.runner.interrupt('cancel');

		await expect(pending).resolves.toContain('stopped');
	});

	it('settles queued calls too when the run is stopped', async () => {
		const { runtime, tool } = await startRig(sinkChain);

		const first = tool.invoke({ task: 'first' }, toolCtx);
		const second = tool.invoke({ task: 'second' }, toolCtx);
		await tick();
		runtime.runner.interrupt('cancel');

		await expect(first).resolves.toContain('stopped');
		await expect(second).resolves.toContain('stopped');
	});

	it('settles a call when the caller aborts', async () => {
		const { tool } = await startRig(sinkChain);
		const controller = new AbortController();

		const pending = tool.invoke(
			{ task: 'abort me' },
			{ ...toolCtx, signal: controller.signal },
		);
		await tick();
		controller.abort();

		await expect(pending).resolves.toBe('Error: Tool aborted.');
	});

	it('announces the tool before any taskResult value exists', async () => {
		const { tool, taskEmissions } = await startRig(
			defineChain('test-echo-9', (v) => v),
		);

		expect(tool.name).toBe('Loop handle');
		expect(taskEmissions).toEqual([]);
	});

	it('is driven by Tool invoke with no agent in the graph', async () => {
		const runtime = new RuntimeFacade({ log: false });
		openRigs.push(runtime);
		const handle = loopHandleNode.getInstance();
		const body = defineChain('test-echo-10', (v) => `${v}!`).getInstance();
		const invoke = toolInvokeNode.getInstance();

		invoke.inputs.toolId.connect(of('Loop_handle'));
		invoke.inputs.args.connect(of('{"task":"hi"}'));

		for (const [nodeId, instance] of [
			['h', handle],
			['body', body],
			['inv', invoke],
		] as const) {
			runtime.editor.addNode({
				nodeId,
				inputs: instance.inputs,
				outputs: instance.outputs,
				bypassPorts: instance.bypassPorts,
			});
		}

		for (const [edgeId, from, fromPort, to, toPort] of [
			['e1', 'h', 'task', 'body', 'input'],
			['e2', 'body', 'output', 'h', 'taskResult'],
			['e3', 'h', 'tool', 'inv', 'tools'],
		] as const) {
			runtime.editor.addEdge({
				edgeId,
				fromNodeId: from,
				fromPort: [fromPort, 0],
				toNodeId: to,
				toPort: [toPort, 0],
			});
		}

		const result = firstValueFrom(
			runtime.runner.events$.pipe(
				filter(
					(event) =>
						event[0] === 'out' &&
						'value' in event[3] &&
						event[1] === 'inv' &&
						event[2] === 'result',
				),
				map((event) =>
					'value' in event[3] ? event[3].value : undefined,
				),
			),
		);

		runtime.runner.start({
			h: nodeContext('h', loopHandleNode.uiSchema),
			body: nodeContext('body', []),
			inv: nodeContext('inv', []),
		});

		await expect(result).resolves.toBe('hi!');
	});

	it('routes by tool choice: two handles, two chains, own result each', async () => {
		const runtime = new RuntimeFacade({ log: false });
		openRigs.push(runtime);
		const billing = loopHandleNode.getInstance();
		const technical = loopHandleNode.getInstance();
		billing.inputs.name.connect(of('Billing'));
		technical.inputs.name.connect(of('Technical'));
		const billingChain = defineChain('test-route-a', (v) => `billing:${v}`);
		const technicalChain = defineChain('test-route-b', (v) => `tech:${v}`);
		const nodes = [
			['hb', billing],
			['ht', technical],
			['cb', billingChain.getInstance()],
			['ct', technicalChain.getInstance()],
		] as const;

		for (const [nodeId, instance] of nodes) {
			runtime.editor.addNode({
				nodeId,
				inputs: instance.inputs,
				outputs: instance.outputs,
				bypassPorts: instance.bypassPorts,
			});
		}

		for (const [edgeId, from, fromPort, to, toPort] of [
			['e1', 'hb', 'task', 'cb', 'input'],
			['e2', 'cb', 'output', 'hb', 'taskResult'],
			['e3', 'ht', 'task', 'ct', 'input'],
			['e4', 'ct', 'output', 'ht', 'taskResult'],
		] as const) {
			runtime.editor.addEdge({
				edgeId,
				fromNodeId: from,
				fromPort: [fromPort, 0],
				toNodeId: to,
				toPort: [toPort, 0],
			});
		}

		const toolOf = (nodeId: string) =>
			firstValueFrom(
				runtime.runner.events$.pipe(
					filter(
						(event) =>
							event[0] === 'out' &&
							'value' in event[3] &&
							event[1] === nodeId &&
							event[2] === 'tool',
					),
					map((event) =>
						'value' in event[3]
							? ((event[3].value as readonly ToolHandle[])[0] ??
								undefined)
							: undefined,
					),
				),
			);
		const billingTool = toolOf('hb');
		const technicalTool = toolOf('ht');

		runtime.runner.start({
			hb: nodeContext('hb', loopHandleNode.uiSchema),
			ht: nodeContext('ht', loopHandleNode.uiSchema),
			cb: nodeContext('cb', []),
			ct: nodeContext('ct', []),
		});

		const [billingHandle, technicalHandle] = await Promise.all([
			billingTool,
			technicalTool,
		]);

		expect(billingHandle?.name).toBe('Billing');
		expect(technicalHandle?.name).toBe('Technical');
		expect(billingHandle?.toolId).not.toBe(technicalHandle?.toolId);
		await expect(
			technicalHandle?.invoke({ task: 'vpn down' }, toolCtx),
		).resolves.toBe('tech:vpn down');
		await expect(
			billingHandle?.invoke({ task: 'refund' }, toolCtx),
		).resolves.toBe('billing:refund');
	});

	it('describes the wires, not example jobs', () => {
		expect(loopHandleNode.description).toContain('**tool**');
		expect(loopHandleNode.description).toContain('**task**');
		expect(loopHandleNode.description).toContain('**taskResult**');
	});
});
