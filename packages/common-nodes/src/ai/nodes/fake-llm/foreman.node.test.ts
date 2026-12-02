import { contextSymbol, defineReactiveNode } from '@langflower/node-sdk';
import {
	FOREMAN_HANDLE_WIRE_TYPE,
	type AgentActivity,
	type ForemanControl,
	type ForemanHandle,
} from '@langflower/node-sdk/llm';
import { RuntimeFacade } from '@langflower/runtime';
import { filter, firstValueFrom, map, of, take } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { attachRunHostServices } from '../../../run-host/run-host-services.js';
import { stringNode } from '../../../primitives/string/node.js';
import { testLlmCapFields } from '../../features/test-llm-caps.js';
import { fakeLlmNode } from './node.js';

/**
 * Stand-in Foreman: records what it sees and accepts every held answer.
 * The real node is P3; this checks the agent side of the handle.
 */
const createStubForeman = () => {
	const seen: AgentActivity[] = [];
	const attached: string[] = [];
	const handle: ForemanHandle = {
		foremanNodeId: 'boss',
		title: 'Boss',
		attach: (target) => {
			attached.push(`${target.nodeId}:${target.title}`);
			return target.activity$.pipe(
				filter((event) => {
					seen.push(event);
					return event.kind === 'response';
				}),
				map((): ForemanControl => ({ kind: 'accept', by: 'boss' })),
			);
		},
	};
	const node = defineReactiveNode({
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
	});
	return { node, seen, attached };
};

describe('common-fake-llm with a Foreman wired', () => {
	it('reports its work, holds the answer, and emits it on accept', async () => {
		const foreman = createStubForeman();
		const runtime = new RuntimeFacade({ log: false });
		const llm = fakeLlmNode.getInstance();
		const boss = foreman.node.getInstance();
		const str = stringNode.getInstance();
		str.inputs.value.connect(of('Summarize the plan'));

		for (const [nodeId, instance] of [
			['prompt-1', str],
			['boss', boss],
			['llm-1', llm],
		] as const) {
			runtime.editor.addNode({
				nodeId,
				inputs: instance.inputs,
				outputs: instance.outputs,
				bypassPorts: instance.bypassPorts,
			});
		}
		runtime.editor.addEdge({
			fromNodeId: 'prompt-1',
			fromPort: ['value', 0],
			toNodeId: 'llm-1',
			toPort: ['userPrompt', 0],
		});
		runtime.editor.addEdge({
			fromNodeId: 'boss',
			fromPort: ['foreman', 0],
			toNodeId: 'llm-1',
			toPort: ['foreman', 0],
		});

		const response = firstValueFrom(
			runtime.runner.events$.pipe(
				filter(
					(event) =>
						event[0] === 'out' &&
						'value' in event[3] &&
						event[1] === 'llm-1' &&
						event[2] === 'response',
				),
				map((event) =>
					'value' in event[3] ? event[3].value : undefined,
				),
				take(1),
			),
		);

		runtime.runner.start({
			'prompt-1': [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: {
						projectDir: '/tmp',
						runId: 'test',
						nodeId: 'prompt-1',
						params: {},
						uiSchema: stringNode.uiSchema,
					},
				},
			],
			boss: [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: {
						projectDir: '/tmp',
						runId: 'test',
						nodeId: 'boss',
						params: {},
						uiSchema: [],
					},
				},
			],
			'llm-1': [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: attachRunHostServices(
						{
							projectDir: '/tmp',
							runId: 'test',
							nodeId: 'llm-1',
							nodeTitle: 'Planner',
							...testLlmCapFields(),
							params: {
								tokenDelayMs: 0,
								scriptedToolTurns: [
									{ text: 'Plan summarized.' },
								],
							},
							uiSchema: fakeLlmNode.uiSchema,
						},
						{ skillMarkdown: '' },
					),
				},
			],
		});

		await expect(response).resolves.toBe('Plan summarized.');
		runtime.runner.interrupt('cancel');

		expect(foreman.attached).toEqual(['llm-1:Planner']);
		const kinds = foreman.seen.map((event) =>
			event.kind === 'status' ? `status:${event.phase}` : event.kind,
		);
		expect(kinds).toEqual([
			'session',
			'input',
			'status:working',
			'status:awaiting-accept',
			'response',
			'status:idle',
		]);
		expect(foreman.seen.map((event) => event.seq)).toEqual([
			1, 2, 3, 4, 5, 6,
		]);

		const session = foreman.seen[0];
		expect(session?.kind === 'session' && session.systemPrompt).toContain(
			'observed by the Foreman agent "Boss"',
		);
		expect(foreman.seen[1]).toMatchObject({
			kind: 'input',
			source: 'userPrompt',
			text: 'Summarize the plan',
		});
		expect(foreman.seen[4]).toMatchObject({
			kind: 'response',
			text: 'Plan summarized.',
		});
	});
});
