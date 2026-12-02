import {
	contextSymbol,
	defineReactiveNode,
	type ToolHandle,
} from '@langflower/node-sdk';
import {
	FOREMAN_HANDLE_WIRE_TYPE,
	type ForemanControl,
	type ForemanHandle,
} from '@langflower/node-sdk/llm';
import { RuntimeFacade, type NodeId } from '@langflower/runtime';
import { of, Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { attachRunHostServices } from '../../../run-host/run-host-services.js';
import { stringNode } from '../../../primitives/string/node.js';
import { testLlmCapFields } from '../../features/test-llm-caps.js';
import { fakeLlmNode } from './node.js';

/**
 * Regression: a Pause sent while a tool runs was dropped — the port stream
 * does not replay and the loop listens only around provider calls. The UI
 * showed Steer while the agent kept working
 * (docs/bugs/BUG-2026-12-02-pause-during-tool-call-is-lost.md).
 */

const setup = (options: { readonly withForeman: boolean }) => {
	const timeline: string[] = [];
	const commands$ = new Subject<ForemanControl>();
	const slow: ToolHandle = {
		toolId: 'slow',
		name: 'slow',
		description: 'slow',
		inputSchema: { type: 'object', properties: {} },
		invoke: async () => {
			timeline.push('tool:start');
			await new Promise((resolve) => setTimeout(resolve, 60));
			timeline.push('tool:end');
			return 'ok';
		},
	};
	const handle: ForemanHandle = {
		foremanNodeId: 'boss',
		title: 'Boss',
		attach: () => commands$,
	};
	const boss = defineReactiveNode({
		type: 'test-stub-foreman',
		displayName: 'Stub Foreman',
		category: 'Test',
		uiSchema: [] as const,
		bind(ctx, { configureOutput, combineInputs }) {
			return {
				inputs: [],
				outputs: [
					configureOutput(
						'foreman',
						combineInputs([ctx], () => handle),
						{ wireType: FOREMAN_HANDLE_WIRE_TYPE },
					),
				],
			};
		},
	}).getInstance();

	const runtime = new RuntimeFacade({ log: false });
	const llm = fakeLlmNode.getInstance();
	const str = stringNode.getInstance();
	str.inputs.value.connect(of('go'));
	const nodes = [
		['p', str],
		['llm', llm],
		...(options.withForeman ? ([['boss', boss]] as const) : []),
	] as const;
	for (const [nodeId, instance] of nodes) {
		runtime.editor.addNode({
			nodeId,
			inputs: instance.inputs,
			outputs: instance.outputs,
			bypassPorts: instance.bypassPorts,
		});
	}
	runtime.editor.addEdge({
		fromNodeId: 'p',
		fromPort: ['value', 0],
		toNodeId: 'llm',
		toPort: ['userPrompt', 0],
	});
	if (options.withForeman) {
		runtime.editor.addEdge({
			fromNodeId: 'boss',
			fromPort: ['foreman', 0],
			toNodeId: 'llm',
			toPort: ['foreman', 0],
		});
	}

	runtime.runner.events$.subscribe((event) => {
		if (
			event[0] === 'out' &&
			event[1] === 'llm' &&
			event[2] === 'response' &&
			'value' in event[3]
		) {
			timeline.push(`response:${String(event[3].value)}`);
		}
	});

	const plain = (nodeId: string, uiSchema: unknown) => [
		{
			portId: contextSymbol,
			slotIndex: 0,
			value: {
				projectDir: '/tmp',
				runId: 't',
				nodeId,
				params: {},
				uiSchema,
			},
		},
	];
	runtime.runner.start({
		p: plain('p', stringNode.uiSchema),
		...(options.withForeman ? { boss: plain('boss', []) } : {}),
		llm: [
			{
				portId: contextSymbol,
				slotIndex: 0,
				value: attachRunHostServices(
					{
						projectDir: '/tmp',
						runId: 't',
						nodeId: 'llm',
						...testLlmCapFields(),
						params: {
							tokenDelayMs: 0,
							scriptedToolTurns: [
								{
									toolCalls: [
										{ name: 'slow', arguments: {} },
									],
								},
								{
									toolCalls: [
										{ name: 'slow', arguments: {} },
									],
								},
								{ text: 'finished' },
							],
						},
						uiSchema: fakeLlmNode.uiSchema,
						toolHandles: [slow],
					},
					{
						skillMarkdown: '',
						authorize: async () => 'allow' as const,
					},
				),
			},
		],
	});

	return { runtime, timeline, commands$ };
};

const toolEnds = (timeline: readonly string[]) =>
	timeline.filter((entry) => entry === 'tool:end').length;

describe('pause while a tool runs', () => {
	it('an operator Pause stops the agent before its next model call', async () => {
		const { runtime, timeline } = setup({ withForeman: false });

		await vi.waitFor(() => expect(timeline).toContain('tool:start'));
		runtime.runner.pushIntoInput({
			nodeId: 'llm' as NodeId,
			portId: 'steerControl',
			payload: { kind: 'pause' },
		});
		await vi.waitFor(() => expect(toolEnds(timeline)).toBe(1));
		await new Promise((resolve) => setTimeout(resolve, 150));

		// Still paused: the second tool call has not started.
		expect(timeline.filter((entry) => entry === 'tool:start')).toHaveLength(
			1,
		);

		runtime.runner.pushIntoInput({
			nodeId: 'llm' as NodeId,
			portId: 'steerControl',
			payload: { kind: 'resume' },
		});
		await vi.waitFor(() => expect(timeline).toContain('response:finished'));
		// The handled Pause is not replayed into the second tool round.
		expect(toolEnds(timeline)).toBe(2);
		runtime.runner.interrupt('cancel');
	});

	it('a Foreman pause sent while a tool runs holds until its instructions', async () => {
		const { runtime, timeline, commands$ } = setup({ withForeman: true });

		await vi.waitFor(() => expect(timeline).toContain('tool:start'));
		commands$.next({ kind: 'pause', by: 'boss' });
		await vi.waitFor(() => expect(toolEnds(timeline)).toBe(1));
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(timeline.filter((entry) => entry === 'tool:start')).toHaveLength(
			1,
		);

		commands$.next({ kind: 'steer', text: 'carry on', by: 'boss' });
		await vi.waitFor(() => expect(toolEnds(timeline)).toBe(2));
		commands$.next({ kind: 'accept', by: 'boss' });
		await vi.waitFor(() => expect(timeline).toContain('response:finished'));
		runtime.runner.interrupt('cancel');
	});
});
