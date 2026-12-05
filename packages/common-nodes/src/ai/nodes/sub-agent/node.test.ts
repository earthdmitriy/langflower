import { contextSymbol } from '@langflower/node-sdk';
import type { NodeStateJson, ToolHandle } from '@langflower/node-sdk';
import type {
	CreateChatCompletionStream,
	CreateChatCompletionStreamArgs,
} from '../../features/chat-completion-stream.js';
import { RuntimeFacade } from '@langflower/runtime';
import { describe, expect, it } from 'vitest';
import { filter, firstValueFrom, map } from 'rxjs';
import { attachRunHostServices } from '../../../run-host/run-host-services.js';
import { testLlmCapFields } from '../../features/test-llm-caps.js';
import { subAgentNode } from './node.js';

const echoUserFactory: CreateChatCompletionStream = async (
	_args: CreateChatCompletionStreamArgs,
) =>
	(async function* () {
		const user = _args.messages.find((message) => message.role === 'user');
		const text =
			typeof user?.content === 'string'
				? `Done: ${user.content}`
				: 'Done';
		yield { kind: 'draft' as const, text };
		yield { kind: 'done' as const, text };
	})();

const subAgentContext = (
	nodeId: string,
	params: Record<string, unknown> = {},
	factory: CreateChatCompletionStream = echoUserFactory,
) => [
	{
		portId: contextSymbol,
		slotIndex: 0,
		value: attachRunHostServices(
			{
				projectDir: '/tmp',
				runId: 'test',
				nodeId,
				params: {
					name: 'Explorer',
					description: 'researches',
					skillIds: ['explore'],
					providerId: 'mock',
					model: 'mock',
					...params,
				},
				uiSchema: subAgentNode.uiSchema,
				...testLlmCapFields({
					chat: factory,
				}),
			},
			{
				skillMarkdown: '',
				createChatCompletionStream: factory,
			},
		),
	},
];

const waitTools = (
	runtime: RuntimeFacade,
	nodeId: string,
): Promise<readonly ToolHandle[]> =>
	firstValueFrom(
		runtime.runner.events$.pipe(
			filter(
				(event) =>
					event[0] === 'out' &&
					'value' in event[3] &&
					event[1] === nodeId &&
					event[2] === 'subagent-registration',
			),
			map((event) => event[3].value as readonly ToolHandle[]),
		),
	);

describe('common-sub-agent', () => {
	it('exposes agent panel fields plus registration identity', () => {
		const fields = subAgentNode.uiSchema.map((item) => item.field);

		expect(fields).toEqual(
			expect.arrayContaining([
				'name',
				'description',
				'skillIds',
				'includeAgentsMd',
				'providerId',
				'model',
				'contextSize',
				'compactOnError',
				'maxIterations',
				'reasoningEffort',
			]),
		);
		expect(fields).not.toContain('tokenDelayMs');
		expect(
			subAgentNode.uiSchema.find(
				(item) => item.field === 'compactOnError',
			),
		).toMatchObject({ default: true });
		expect(
			subAgentNode.uiSchema.find((item) => item.field === 'description'),
		).toMatchObject({
			type: 'text-multiline',
			label: 'Subagent description',
			default: expect.stringContaining('General-purpose specialist'),
		});
	});

	it('announces Inspector skills on the tools handle and invoke runs chat', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');

		runtime.runner.start({
			explorer: subAgentContext('explorer'),
		});

		const tools = await toolsPromise;
		expect(tools).toHaveLength(1);
		const handle = tools[0]!;
		expect(handle.toolId).toBe('Explorer_subagent');
		expect(handle.name).toBe('Explorer(subagent)');
		expect(handle.description).toContain('Sub-Agent');
		expect(handle.description).toContain('not a regular tool');
		expect(handle.description).toContain('explore');
		// The author's description leads: the caller picks a specialist by it.
		expect(handle.description).toMatch(/^researches\n\n/);
		const schema = handle.inputSchema as {
			readonly properties?: {
				readonly skillId?: { readonly enum?: readonly string[] };
			};
			readonly required?: readonly string[];
		};
		expect(schema.required).toEqual(['task']);
		expect(schema.properties?.skillId?.enum).toEqual(['explore']);

		const text = await handle.invoke(
			{
				task: 'Research line A\nand keep newlines',
				skillId: 'explore',
			},
			{ projectDir: '/tmp', runId: 'test' },
		);
		expect(text).toContain('Research line A\nand keep newlines');
		expect(text).toContain('[skill:explore]');
	});

	it('persists each completion of an invoke as { usage } and nothing else', async () => {
		const reporting: CreateChatCompletionStream = async () =>
			(async function* () {
				yield {
					kind: 'done' as const,
					text: 'ok',
					usage: { inputTokens: 7, outputTokens: 2 },
				};
			})();
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();
		const persisted: NodeStateJson[] = [];
		sub.state?.persist$.subscribe((value) => {
			persisted.push(value);
		});

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');
		runtime.runner.start({
			explorer: subAgentContext('explorer', {}, reporting),
		});

		const handle = (await toolsPromise)[0]!;
		await handle.invoke(
			{ task: 'do it' },
			{ projectDir: '/tmp', runId: 'test' },
		);

		expect(persisted).toEqual([
			{
				usage: [
					{
						provider: 'mock',
						model: 'mock',
						inputTokens: 7,
						outputTokens: 2,
					},
				],
			},
		]);
	});

	it('omits skillId from schema when Inspector skills are empty', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');
		runtime.runner.start({
			explorer: subAgentContext('explorer', { skillIds: [] }),
		});

		const tools = await toolsPromise;
		const schema = tools[0]!.inputSchema as {
			readonly properties?: { readonly skillId?: unknown };
		};
		expect(schema.properties?.skillId).toBeUndefined();
	});

	it('returns an error string for an unknown skillId', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');
		runtime.runner.start({
			explorer: subAgentContext('explorer'),
		});

		const handle = (await toolsPromise)[0]!;
		const text = await handle.invoke(
			{ task: 'Go', skillId: 'missing' },
			{ projectDir: '/tmp', runId: 'test' },
		);
		expect(text).toContain('missing');
		expect(text.startsWith('Error:')).toBe(true);
	});

	it('returns an error string when invoke exceeds subagentTimeoutMs', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');
		runtime.runner.start({
			explorer: [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: attachRunHostServices(
						{
							projectDir: '/tmp',
							runId: 'test',
							nodeId: 'explorer',
							params: {
								name: 'Explorer',
								description: 'researches',
								skillIds: [],
								providerId: 'mock',
								model: 'mock',
								subagentTimeoutMs: 40,
							},
							uiSchema: subAgentNode.uiSchema,
							...testLlmCapFields({
								chat: async () =>
									// TODO(lint): require-yield — 2 findings in this file; test generator with no yield; a real yielding stub needs a test rewrite.
									(async function* () {
										await new Promise<void>(
											() => undefined,
										);
									})(),
							}),
						},
						{
							skillMarkdown: '',
							createChatCompletionStream: async () =>
								(async function* () {
									await new Promise<void>(() => undefined);
								})(),
						},
					),
				},
			],
		});

		const handle = (await toolsPromise)[0]!;
		const text = await handle.invoke(
			{ task: 'Hang' },
			{ projectDir: '/tmp', runId: 'test' },
		);
		expect(text).toContain('timed out');
		expect(text.startsWith('Error:')).toBe(true);
	});

	it('returns Error when the inner loop completes with empty text', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');
		runtime.runner.start({
			explorer: subAgentContext('explorer', {}, async () =>
				(async function* () {
					yield { kind: 'done' as const, text: '' };
				})(),
			),
		});

		const handle = (await toolsPromise)[0]!;
		const text = await handle.invoke(
			{ task: 'Ping' },
			{ projectDir: '/tmp', runId: 'test' },
		);
		expect(text).toBe('Error: Sub-Agent returned no content');
	});

	it('returns reasoning text when done is empty', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');
		runtime.runner.start({
			explorer: subAgentContext('explorer', {}, async () =>
				(async function* () {
					yield {
						kind: 'reasoning' as const,
						text: 'hello from reasoning',
					};
					yield { kind: 'done' as const, text: '' };
				})(),
			),
		});

		const handle = (await toolsPromise)[0]!;
		const text = await handle.invoke(
			{ task: 'Ping' },
			{ projectDir: '/tmp', runId: 'test' },
		);
		expect(text).toBe('hello from reasoning');
	});

	it('does not emit pending on sibling feed ports for each inner chunk', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const sub = subAgentNode.getInstance();

		runtime.editor.addNode({
			nodeId: 'explorer',
			inputs: sub.inputs,
			outputs: sub.outputs,
			bypassPorts: sub.bypassPorts,
		});

		const toolsPromise = waitTools(runtime, 'explorer');
		runtime.runner.start({
			explorer: subAgentContext('explorer', {}, async () =>
				(async function* () {
					yield { kind: 'reasoning' as const, text: 'one' };
					yield { kind: 'reasoning' as const, text: 'two' };
					yield { kind: 'draft' as const, text: 'done' };
					yield { kind: 'done' as const, text: 'done' };
				})(),
			),
		});

		const handle = (await toolsPromise)[0]!;
		const pendingByPort = new Map<string, number>();
		const subscription = runtime.runner.events$.subscribe((event) => {
			if (
				event[0] !== 'out' ||
				event[1] !== 'explorer' ||
				!('pending' in event[3])
			) {
				return;
			}

			const portId = String(event[2]);
			pendingByPort.set(portId, (pendingByPort.get(portId) ?? 0) + 1);
		});

		const text = await handle.invoke(
			{ task: 'Ping', skillId: 'explore' },
			{ projectDir: '/tmp', runId: 'test' },
		);
		subscription.unsubscribe();

		expect(text).toBe('done');
		// One pending per invoke (demux fans loading). Four inner chunks
		// must not re-stamp pending on siblings.
		for (const portId of [
			'toolLog',
			'recovery',
			'response',
			'draftResponse',
			'reasoning',
		]) {
			const count = pendingByPort.get(portId) ?? 0;
			expect(count).toBeGreaterThanOrEqual(1);
			expect(count).toBeLessThan(4);
		}
	});

	it('exposes inventory tools in and specialist registration out without spawn ports', () => {
		const inputIds = subAgentNode.inputsConfigs.map((meta) =>
			String(meta.portId),
		);
		const outputIds = subAgentNode.outputsConfigs.map((meta) =>
			String(meta.portId),
		);

		expect(inputIds).toEqual(
			expect.arrayContaining(['tools', 'systemPrompt', 'steerControl']),
		);
		expect(inputIds).not.toContain('task');
		expect(inputIds).not.toContain('subagentRegistration');
		expect(inputIds).not.toContain('subagentResult');
		expect(outputIds).toEqual(
			expect.arrayContaining([
				'subagent-registration',
				'response',
				'reasoning',
				'draftResponse',
				'toolLog',
			]),
		);
		expect(outputIds).not.toContain('tools');
		expect(outputIds).not.toContain('registration');
		expect(outputIds).not.toContain('result');
		expect(outputIds).not.toContain('subagent');
	});
});
