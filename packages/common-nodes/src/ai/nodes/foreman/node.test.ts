import { contextSymbol, type ToolHandle } from '@langflower/node-sdk';
import { RuntimeFacade, type NodeId } from '@langflower/runtime';
import { filter, firstValueFrom, map, of, take, toArray } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { attachRunHostServices } from '../../../run-host/run-host-services.js';
import { chatLoopNode } from '../../../hitl/chat-loop/node.js';
import { stringNode } from '../../../primitives/string/node.js';
import type { ScriptedTurn } from '../../features/scripted-chat-completion-stream.js';
import { testLlmCapFields } from '../../features/test-llm-caps.js';
import { fakeLlmNode } from '../fake-llm/node.js';
import { openAiLlmNode } from '../openai-llm/node.js';
import { FOREMAN_DEFAULT_POLICY } from '../../features/foreman/foreman-prompts.js';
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
	toolHandles: readonly ToolHandle[] = [],
	runId = 't',
) => [
	{
		portId: contextSymbol,
		slotIndex: 0,
		value: attachRunHostServices(
			{
				projectDir: '/tmp',
				runId,
				nodeId,
				nodeTitle,
				...testLlmCapFields(),
				params: { tokenDelayMs: 0, scriptedToolTurns, ...params },
				uiSchema,
				toolHandles,
			},
			{ skillMarkdown: '', authorize: async () => 'allow' as const },
		),
	},
];

/** Agent `coder` (Fake LLM) watched by `boss` (Foreman), both scripted. */
const runWatched = (
	agentTurns: readonly ScriptedTurn[],
	foremanTurns: readonly ScriptedTurn[],
	foremanTools: readonly ToolHandle[] = [],
	coderTools: readonly ToolHandle[] = [],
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

	const bossSaved: unknown[] = [];
	boss.state?.persist$.subscribe((saved) => bossSaved.push(saved));
	const coderResponse = valuesOf('coder', 'response', 1);
	const bossToolLog = valuesOf('boss', 'toolLog', 2);

	runtime.runner.start({
		prompt: plainContext('prompt', stringNode.uiSchema),
		coder: llmContext(
			'coder',
			'Coder',
			fakeLlmNode.uiSchema,
			agentTurns,
			{},
			coderTools,
		),
		boss: llmContext(
			'boss',
			'Boss',
			foremanNode.uiSchema,
			foremanTurns,
			{ intervalSec: 3600 },
			foremanTools,
		),
	});

	return { runtime, coderResponse, bossToolLog, bossSaved };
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
				{
					toolCalls: [
						{ name: 'accept', arguments: { target: 'coder' } },
					],
				},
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
		// Each Start is a new run, with its own run id.
		const start = (answer: string) =>
			runtime.runner.start({
				prompt: plainContext('prompt', stringNode.uiSchema),
				coder: llmContext(
					'coder',
					'Coder',
					fakeLlmNode.uiSchema,
					[{ text: answer }],
					{},
					[],
					answer,
				),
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

	it('releases each accepted answer to a Chat Loop, turn after turn', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const prompt = stringNode.getInstance();
		const coder = fakeLlmNode.getInstance();
		const boss = foremanNode.getInstance();
		const chat = chatLoopNode.getInstance();
		prompt.inputs.value.connect(of('hi'));
		for (const [nodeId, instance] of [
			['prompt', prompt],
			['coder', coder],
			['boss', boss],
			['chat', chat],
		] as const) {
			runtime.editor.addNode({
				nodeId,
				inputs: instance.inputs,
				outputs: instance.outputs,
				bypassPorts: instance.bypassPorts,
			});
		}
		for (const [from, fromPort, to, toPort] of [
			['prompt', 'value', 'coder', 'userPrompt'],
			['boss', 'foreman', 'coder', 'foreman'],
			['coder', 'response', 'chat', 'result'],
			['chat', 'feedback', 'coder', 'feedback'],
		] as const) {
			runtime.editor.addEdge({
				fromNodeId: from,
				fromPort: [fromPort, 0],
				toNodeId: to,
				toPort: [toPort, 0],
			});
		}

		/** Last frame per `dir:node:port`; a settled port ends on a value. */
		const last = new Map<string, unknown>();
		runtime.runner.events$.subscribe((event) => {
			if (event[0] === 'in' || event[0] === 'out') {
				last.set(`${event[0]}:${event[1]}:${event[2]}`, event[3]);
			}
		});
		const bossStates: unknown[] = [];
		boss.state?.persist$.subscribe((saved) => bossStates.push(saved));
		const accept = [
			{ toolCalls: [{ name: 'accept', arguments: { target: 'Coder' } }] },
		];
		runtime.runner.start({
			prompt: plainContext('prompt', stringNode.uiSchema),
			chat: plainContext('chat', chatLoopNode.uiSchema),
			coder: llmContext('coder', 'Coder', fakeLlmNode.uiSchema, [
				{ text: 'first answer' },
				{ text: 'second answer' },
			]),
			boss: llmContext(
				'boss',
				'Boss',
				foremanNode.uiSchema,
				[...accept, ...accept],
				{ intervalSec: 3600 },
			),
		});

		const settled = async (answer: string) => {
			await vi.waitFor(() =>
				expect(last.get('in:chat:result')).toEqual({ value: answer }),
			);
			// Nothing may follow the answer and un-settle the port.
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(last.get('out:coder:response')).toEqual({ value: answer });
			expect(last.get('in:chat:result')).toEqual({ value: answer });
		};

		await settled('first answer');
		runtime.runner.pushIntoInput({
			nodeId: 'chat' as NodeId,
			portId: 'message',
			payload: 'and now?',
		});
		await settled('second answer');

		// The Foreman settles too (blank: it had nothing to say), and it
		// remembers its verdicts: no observation is answered twice.
		expect(last.get('out:boss:response')).toEqual({ value: '' });
		const { history } = bossStates.at(-1) as {
			readonly history: readonly { readonly role: string }[];
		};
		// observation, accept, its result: no extra call to end the turn.
		const turn = ['user', 'assistant', 'tool'];
		expect(history.map((message) => message.role)).toEqual([
			'system',
			...turn,
			...turn,
		]);
		runtime.runner.interrupt('cancel');
	});

	it('extends the agent panel and withdraws nothing from it', () => {
		const fieldsOf = (schema: readonly { readonly field: string }[]) =>
			schema.map((item) => item.field);
		const foremanFields = fieldsOf(foremanNode.uiSchema);

		// A reset would make the Foreman forget the briefing it gets once.
		expect(
			fieldsOf(openAiLlmNode.uiSchema).filter(
				(field) => !foremanFields.includes(field),
			),
		).toEqual(['resetSessionOnInput']);
		expect(
			foremanNode.uiSchema.find(
				(item) => item.field === 'toolPermissions',
			),
		).toMatchObject({
			default: {
				read: 'allow',
				glob: 'allow',
				grep: 'allow',
				write: 'deny',
				bash: 'deny',
			},
		});
	});

	it('shows the Foreman that the command behind a claim failed', async () => {
		const { coderResponse, bossSaved, runtime } = runWatched(
			[
				{
					toolCalls: [
						{ name: 'bash', arguments: { command: 'npm test' } },
					],
				},
				{ text: 'All tests pass.' },
			],
			[
				{
					toolCalls: [
						{ name: 'accept', arguments: { target: 'Coder' } },
					],
				},
			],
			[],
			[
				{
					toolId: 'bash',
					name: 'bash',
					description: 'bash',
					inputSchema: { type: 'object', properties: {} },
					invoke: async () => 'exit 1',
				},
			],
		);

		await coderResponse;
		await vi.waitFor(() =>
			expect(JSON.stringify(bossSaved.at(-1))).toContain(
				'failed (exit 1)',
			),
		);
		runtime.runner.interrupt('cancel');
	});

	it('can check a claim with its own tools before the verdict', async () => {
		const opened: unknown[] = [];
		const { coderResponse, runtime } = runWatched(
			[{ text: 'Plan written to plan.md.' }],
			[
				{
					toolCalls: [
						{ name: 'read', arguments: { path: 'plan.md' } },
					],
				},
				{
					toolCalls: [
						{ name: 'accept', arguments: { target: 'Coder' } },
					],
				},
			],
			[
				{
					toolId: 'read',
					name: 'read',
					description: 'read',
					inputSchema: { type: 'object', properties: {} },
					invoke: async (args) => {
						opened.push(args['path']);
						return '1. Plan';
					},
				},
			],
		);

		await expect(coderResponse).resolves.toEqual([
			'Plan written to plan.md.',
		]);
		expect(opened).toEqual(['plan.md']);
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
		expect(
			foremanNode.uiSchema.find((item) => item.field === 'intervalSec'),
		).toMatchObject({ default: 180 });
		expect(
			foremanNode.inputsConfigs.find(
				(item) => item.portId === 'systemPrompt',
			),
		).toMatchObject({ defaultValue: FOREMAN_DEFAULT_POLICY });
	});
});
