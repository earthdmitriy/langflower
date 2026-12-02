import { contextSymbol } from '@langflower/node-sdk';
import { RuntimeFacade } from '@langflower/runtime';
import { filter, firstValueFrom, map, of, take, toArray } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { attachRunHostServices } from '../../../run-host/run-host-services.js';
import { stringNode } from '../../../primitives/string/node.js';
import type { ScriptedTurn } from '../../features/scripted-chat-completion-stream.js';
import { testLlmCapFields } from '../../features/test-llm-caps.js';
import { fakeLlmNode } from '../fake-llm/node.js';
import { foremanNode } from './node.js';

const plainContext = (nodeId: string, uiSchema: unknown) => [
	{
		portId: contextSymbol,
		slotIndex: 0,
		value: { projectDir: '/tmp', runId: 't', nodeId, params: {}, uiSchema },
	},
];

const llmContext = (
	nodeId: string,
	nodeTitle: string,
	uiSchema: unknown,
	scriptedToolTurns: readonly ScriptedTurn[],
	params: Readonly<Record<string, unknown>> = {},
) => [
	{
		portId: contextSymbol,
		slotIndex: 0,
		value: attachRunHostServices(
			{
				projectDir: '/tmp',
				runId: 't',
				nodeId,
				nodeTitle,
				...testLlmCapFields(),
				params: { tokenDelayMs: 0, scriptedToolTurns, ...params },
				uiSchema,
			},
			{ skillMarkdown: '', authorize: async () => 'allow' as const },
		),
	},
];

/** Agent `coder` (Fake LLM) watched by `boss` (Foreman), both scripted. */
const runWatched = (
	agentTurns: readonly ScriptedTurn[],
	foremanTurns: readonly ScriptedTurn[],
) => {
	const runtime = new RuntimeFacade({ log: false });
	const prompt = stringNode.getInstance();
	const coder = fakeLlmNode.getInstance();
	const boss = foremanNode.getInstance();
	prompt.inputs.value.connect(of('Write the plan to plan.md'));
	for (const [nodeId, instance] of [
		['prompt', prompt],
		['coder', coder],
		['boss', boss],
	] as const) {
		runtime.editor.addNode({
			nodeId,
			inputs: instance.inputs,
			outputs: instance.outputs,
			bypassPorts: instance.bypassPorts,
		});
	}
	runtime.editor.addEdge({
		fromNodeId: 'prompt',
		fromPort: ['value', 0],
		toNodeId: 'coder',
		toPort: ['userPrompt', 0],
	});
	runtime.editor.addEdge({
		fromNodeId: 'boss',
		fromPort: ['foreman', 0],
		toNodeId: 'coder',
		toPort: ['foreman', 0],
	});

	const valuesOf = (nodeId: string, portId: string, count: number) =>
		firstValueFrom(
			runtime.runner.events$.pipe(
				filter(
					(event) =>
						event[0] === 'out' &&
						event[1] === nodeId &&
						event[2] === portId &&
						'value' in event[3],
				),
				map((event) =>
					'value' in event[3] ? event[3].value : undefined,
				),
				take(count),
				toArray(),
			),
		);

	const coderResponse = valuesOf('coder', 'response', 1);
	const bossToolLog = valuesOf('boss', 'toolLog', 2);

	runtime.runner.start({
		prompt: plainContext('prompt', stringNode.uiSchema),
		coder: llmContext('coder', 'Coder', fakeLlmNode.uiSchema, agentTurns),
		boss: llmContext('boss', 'Boss', foremanNode.uiSchema, foremanTurns, {
			intervalSec: 3600,
		}),
	});

	return { runtime, coderResponse, bossToolLog };
};

const textOf = (value: unknown): string =>
	typeof value === 'object' && value !== null && 'text' in value
		? String((value as { readonly text: unknown }).text)
		: String(value);

describe('common-foreman', () => {
	it('gets the held answer at once and releases it with accept', async () => {
		const { runtime, coderResponse, bossToolLog } = runWatched(
			[{ text: 'Plan written to plan.md.' }],
			[
				{
					toolCalls: [
						{ name: 'accept', arguments: { target: 'Coder' } },
					],
				},
				{ toolCalls: [{ name: 'wait' }] },
			],
		);

		await expect(coderResponse).resolves.toEqual([
			'Plan written to plan.md.',
		]);
		const log = (await bossToolLog).map(textOf);
		expect(log).toContain('→ accept({"target":"Coder"})');
		expect(log).toContain("← accept: Accepted Coder's answer.");
		runtime.runner.interrupt('cancel');
	});

	it('rejects an answer with send; the agent continues and is held again', async () => {
		const { runtime, coderResponse } = runWatched(
			[{ text: 'Done (no writes).' }, { text: 'Written plan.md.' }],
			[
				{
					toolCalls: [
						{
							name: 'send',
							arguments: {
								target: 'Coder',
								text: 'No write call in this turn; write plan.md.',
							},
						},
					],
				},
				{ toolCalls: [{ name: 'wait' }] },
				{
					toolCalls: [
						{ name: 'accept', arguments: { target: 'coder' } },
					],
				},
				{ toolCalls: [{ name: 'wait' }] },
			],
		);

		await expect(coderResponse).resolves.toEqual(['Written plan.md.']);
		runtime.runner.interrupt('cancel');
	});

	it('watches again on a second Start of the same nodes', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const prompt = stringNode.getInstance();
		const coder = fakeLlmNode.getInstance();
		const boss = foremanNode.getInstance();
		prompt.inputs.value.connect(of('Write the plan'));
		for (const [nodeId, instance] of [
			['prompt', prompt],
			['coder', coder],
			['boss', boss],
		] as const) {
			runtime.editor.addNode({
				nodeId,
				inputs: instance.inputs,
				outputs: instance.outputs,
				bypassPorts: instance.bypassPorts,
			});
		}
		runtime.editor.addEdge({
			fromNodeId: 'prompt',
			fromPort: ['value', 0],
			toNodeId: 'coder',
			toPort: ['userPrompt', 0],
		});
		runtime.editor.addEdge({
			fromNodeId: 'boss',
			fromPort: ['foreman', 0],
			toNodeId: 'coder',
			toPort: ['foreman', 0],
		});
		const nextResponse = () =>
			firstValueFrom(
				runtime.runner.events$.pipe(
					filter(
						(event) =>
							event[0] === 'out' &&
							event[1] === 'coder' &&
							event[2] === 'response' &&
							'value' in event[3],
					),
					map((event) =>
						'value' in event[3] ? event[3].value : undefined,
					),
				),
			);
		const start = (answer: string) =>
			runtime.runner.start({
				prompt: plainContext('prompt', stringNode.uiSchema),
				coder: llmContext('coder', 'Coder', fakeLlmNode.uiSchema, [
					{ text: answer },
				]),
				boss: llmContext(
					'boss',
					'Boss',
					foremanNode.uiSchema,
					[
						{
							toolCalls: [
								{
									name: 'accept',
									arguments: { target: 'Coder' },
								},
							],
						},
						{ toolCalls: [{ name: 'wait' }] },
					],
					{ intervalSec: 3600 },
				),
			});

		const first = nextResponse();
		start('first run');
		await expect(first).resolves.toBe('first run');
		runtime.runner.interrupt('cancel');

		const second = nextResponse();
		start('second run');
		await expect(second).resolves.toBe('second run');
		runtime.runner.interrupt('cancel');
	});

	it('exposes a foreman-handle output and the oversight settings', () => {
		const instance = foremanNode.getInstance();
		expect(Object.keys(instance.outputs)).toEqual(
			expect.arrayContaining(['foreman', 'response', 'toolLog']),
		);
		expect(foremanNode.uiSchema.map((item) => item.field)).toEqual(
			expect.arrayContaining([
				'providerId',
				'model',
				'intervalSec',
				'maxArgChars',
				'maxResponseChars',
			]),
		);
	});
});
