import type { ToolHandle } from '@langflower/node-sdk';
import { Subject, toArray, lastValueFrom } from 'rxjs';
import { describe, expect, it } from 'vitest';
import type {
	ChatCompletionMessage,
	ChatCompletionToolCall,
	CreateChatCompletionStream,
} from '../chat-completion-stream.js';
import {
	createControlToolHandles,
	createHandoverToolHandle,
	createSkillToolHandle,
	DEFAULT_MAX_HANDOVERS,
	type LlmHandoverConfig,
} from './handover.js';
import { DEFAULT_LLM_RECOVERY_POLICY } from './llm-loop-types.js';
import { runAgentLoop } from './run-agent-loop.js';

const call = (
	id: string,
	name: string,
	args: Readonly<Record<string, unknown>>,
): ChatCompletionToolCall => ({ id, name, arguments: JSON.stringify(args) });

type Round = {
	readonly text?: string;
	readonly toolCalls?: readonly ChatCompletionToolCall[];
};

const scripted = (rounds: readonly Round[]) => {
	const seen: ChatCompletionMessage[][] = [];
	const factory: CreateChatCompletionStream = async (args) => {
		const round = rounds[seen.length] ?? { text: 'end' };
		seen.push([...args.messages]);

		return (async function* () {
			yield {
				kind: 'done' as const,
				text: round.text ?? '',
				...(round.toolCalls !== undefined
					? { tool_calls: round.toolCalls }
					: {}),
			};
		})();
	};

	return { factory, seen };
};

const textOf = (message: ChatCompletionMessage): string =>
	typeof message.content === 'string'
		? message.content
		: message.content.text;

const echoTool = (invoked: string[]): ToolHandle => ({
	toolId: 'echo',
	name: 'echo',
	description: 'echo',
	inputSchema: { type: 'object' },
	invoke: async (args) => {
		invoked.push(JSON.stringify(args));
		return 'echoed';
	},
});

const config = (
	overrides: Partial<LlmHandoverConfig> = {},
): LlmHandoverConfig => ({
	maxHandovers: DEFAULT_MAX_HANDOVERS,
	readSkill: async (id) => (id === 'coder' ? 'CODER SKILL' : ''),
	buildSystemPrompt: (skill) => `SYSTEM[${skill}]`,
	...overrides,
});

const original: ChatCompletionMessage = {
	role: 'user',
	content: 'Build the feature',
};

const run = (options: {
	readonly rounds: readonly Round[];
	readonly tools: readonly ToolHandle[];
	readonly handover?: LlmHandoverConfig;
	readonly messages?: readonly ChatCompletionMessage[];
	readonly maxIterations?: number;
}) => {
	const { factory, seen } = scripted(options.rounds);
	const chunks = lastValueFrom(
		runAgentLoop({
			factory,
			providerId: 'mock',
			model: 'mock',
			messages: options.messages ?? [
				{ role: 'system', content: 'SYSTEM[]' },
				original,
				{ role: 'assistant', content: 'old answer' },
			],
			tools: options.tools,
			getTools: () => options.tools,
			toolCtx: { projectDir: '/tmp', runId: 'r' },
			maxIterations: options.maxIterations ?? 10,
			recovery: { ...DEFAULT_LLM_RECOVERY_POLICY, autokickOnIdle: false },
			...(options.handover !== undefined
				? { handover: options.handover }
				: {}),
		}).pipe(toArray()),
	);

	return { chunks, seen };
};

describe('context handover', () => {
	it('resets the history to system prompt, original task and brief', async () => {
		const invoked: string[] = [];
		const { chunks, seen } = run({
			rounds: [
				{
					toolCalls: [
						call('c1', 'echo', { x: 1 }),
						call('c2', 'handover', {
							task: 'Implement retry in send()',
						}),
						call('c3', 'echo', { x: 2 }),
					],
				},
				{ text: 'done' },
			],
			tools: [echoTool(invoked), createHandoverToolHandle()],
			handover: config(),
		});

		const all = await chunks;
		const second = seen[1];

		expect(invoked).toEqual([]);
		expect(second).toHaveLength(3);
		expect(second?.[0]).toEqual({ role: 'system', content: 'SYSTEM[]' });
		expect(second?.[1]).toEqual(original);
		expect(second?.[2]?.role).toBe('user');
		expect(textOf(second![2]!)).toContain('Implement retry in send()');
		expect(textOf(second![2]!)).toContain('handed over');
		expect(all).toContainEqual({ kind: 'response', text: 'done' });
		expect(all.find((chunk) => chunk.kind === 'historySync')).toEqual({
			kind: 'historySync',
			messages: second,
		});
		expect(
			all.some(
				(chunk) =>
					chunk.kind === 'toolLog' &&
					chunk.text.includes('handed over'),
			),
		).toBe(true);
	});

	it('loads the passed skill into the new system prompt', async () => {
		const { seen, chunks } = run({
			rounds: [
				{
					toolCalls: [
						call('c1', 'handover', { task: 'go', skill: 'coder' }),
					],
				},
				{ text: 'ok' },
			],
			tools: [createHandoverToolHandle()],
			handover: config(),
		});
		await chunks;

		expect(seen[1]?.[0]).toEqual({
			role: 'system',
			content: 'SYSTEM[CODER SKILL]',
		});
	});

	it('starts without a skill when none is passed', async () => {
		const { seen, chunks } = run({
			rounds: [
				{ toolCalls: [call('c1', 'handover', { task: 'go' })] },
				{ text: 'ok' },
			],
			tools: [createHandoverToolHandle()],
			handover: config(),
		});
		await chunks;

		expect(seen[1]?.[0]).toEqual({ role: 'system', content: 'SYSTEM[]' });
	});

	it('keeps the history and returns an error for an unknown skill', async () => {
		const { seen, chunks } = run({
			rounds: [
				{
					toolCalls: [
						call('c1', 'handover', { task: 'go', skill: 'nope' }),
					],
				},
				{ text: 'ok' },
			],
			tools: [createHandoverToolHandle()],
			handover: config(),
		});
		await chunks;

		const second = seen[1] ?? [];
		const toolMessage = second.find((message) => message.role === 'tool');

		expect(second.some((message) => textOf(message) === 'old answer')).toBe(
			true,
		);
		expect(toolMessage && textOf(toolMessage)).toContain('Unknown skill');
	});

	it('rejects an empty brief', async () => {
		const { seen, chunks } = run({
			rounds: [
				{ toolCalls: [call('c1', 'handover', { task: '  ' })] },
				{ text: 'ok' },
			],
			tools: [createHandoverToolHandle()],
			handover: config(),
		});
		await chunks;

		const tool = seen[1]?.find((message) => message.role === 'tool');

		expect(tool && textOf(tool)).toContain('non-empty task');
	});

	it('stops after maxHandovers and keeps the context', async () => {
		const { seen, chunks } = run({
			rounds: [
				{ toolCalls: [call('c1', 'handover', { task: 'one' })] },
				{ toolCalls: [call('c2', 'handover', { task: 'two' })] },
				{ text: 'end' },
			],
			tools: [createHandoverToolHandle()],
			handover: config({ maxHandovers: 1 }),
		});
		await chunks;

		const third = seen[2] ?? [];
		const tool = third.find((message) => message.role === 'tool');

		expect(tool && textOf(tool)).toContain('Handover limit reached');
		expect(textOf(third[2]!)).toContain('one');
	});

	it('does not reset iterations, so maxIterations bounds a handover loop', async () => {
		const { seen, chunks } = run({
			rounds: Array.from({ length: 10 }, (_, index) => ({
				toolCalls: [
					call(`c${index}`, 'handover', { task: `t${index}` }),
				],
			})),
			tools: [createHandoverToolHandle()],
			handover: config({ maxHandovers: 99 }),
			maxIterations: 3,
		});
		await chunks;

		expect(seen).toHaveLength(3);
	});

	it('runs the other calls when the tool is not in the inventory', async () => {
		const invoked: string[] = [];
		const { seen, chunks } = run({
			rounds: [
				{
					toolCalls: [
						call('c1', 'echo', { x: 1 }),
						call('c2', 'handover', { task: 'go' }),
					],
				},
				{ text: 'ok' },
			],
			tools: [echoTool(invoked)],
			handover: config(),
		});
		await chunks;

		const tools = (seen[1] ?? []).filter(
			(message) => message.role === 'tool',
		);

		expect(invoked).toHaveLength(1);
		expect(tools).toHaveLength(2);
		expect(textOf(tools[1]!)).toContain('not in the enabled allowlist');
	});

	it('leaves the context alone when the user denies an ask', async () => {
		const { seen, chunks } = run({
			rounds: [
				{ toolCalls: [call('c1', 'handover', { task: 'go' })] },
				{ text: 'ok' },
			],
			tools: [createHandoverToolHandle()],
			handover: config({ confirm: async () => false }),
		});
		await chunks;

		const tool = (seen[1] ?? []).find((message) => message.role === 'tool');

		expect(tool && textOf(tool)).toContain('Permission denied');
		expect(seen[1]).toContainEqual({
			role: 'assistant',
			content: 'old answer',
		});
	});

	it('ignores a handover that finishes streaming after Pause', async () => {
		const steerControl$ = new Subject<{ readonly kind: 'pause' }>();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let providerCalls = 0;
		const factory: CreateChatCompletionStream = async () => {
			providerCalls += 1;

			return (async function* () {
				yield { kind: 'draft' as const, text: 'thinking' };
				await gate;
				yield {
					kind: 'done' as const,
					text: '',
					tool_calls: [call('c1', 'handover', { task: 'go' })],
				};
			})();
		};
		const seenChunks: { readonly kind: string }[] = [];
		const subscription = runAgentLoop({
			factory,
			providerId: 'mock',
			model: 'mock',
			messages: [original],
			tools: [createHandoverToolHandle()],
			toolCtx: { projectDir: '/tmp', runId: 'r' },
			maxIterations: 5,
			steerControl$,
			handover: config(),
			recovery: { ...DEFAULT_LLM_RECOVERY_POLICY, autokickOnIdle: false },
		}).subscribe((chunk) => seenChunks.push(chunk));

		await new Promise((resolve) => setTimeout(resolve, 20));
		steerControl$.next({ kind: 'pause' });
		await new Promise((resolve) => setTimeout(resolve, 20));
		release();
		await new Promise((resolve) => setTimeout(resolve, 40));
		subscription.unsubscribe();

		expect(providerCalls).toBe(1);
		expect(seenChunks.some((chunk) => chunk.kind === 'historySync')).toBe(
			false,
		);
	});
});

describe('control tool handles', () => {
	const toolIds = (permissions: Record<string, 'allow' | 'ask' | 'deny'>) =>
		createControlToolHandles({
			permissions,
			readSkill: async () => 'skill text',
			confirm: async () => true,
		}).map((tool) => tool.toolId);

	it('are off unless the permission is allow or ask', () => {
		expect(toolIds({})).toEqual([]);
		expect(toolIds({ handover: 'deny', skill: 'deny' })).toEqual([]);
		expect(toolIds({ handover: 'allow' })).toEqual(['handover']);
		expect(toolIds({ handover: 'ask', skill: 'allow' })).toEqual([
			'handover',
			'skill',
		]);
	});

	it('describe when and how to hand over', () => {
		const description = createHandoverToolHandle().description;

		expect(description).toContain('Call it when');
		expect(description).toContain('Do not call it');
		expect(description).toContain('Good «task»');
		expect(description).toContain('Bad «task»');
	});

	it('teach what a brief must hold, including later user instructions', () => {
		const description = createHandoverToolHandle().description;

		for (const part of [
			'User requirements',
			'AFTER the original request',
			'Decisions',
			'rejected',
			'Open issues',
			'Next step',
			'Finish line',
			'Self-check',
		]) {
			expect(description).toContain(part);
		}
	});

	it('tell the new context it is continuing earlier work', async () => {
		const { seen, chunks } = run({
			rounds: [
				{ toolCalls: [call('c1', 'handover', { task: 'go' })] },
				{ text: 'ok' },
			],
			tools: [createHandoverToolHandle()],
			handover: config(),
		});
		await chunks;

		const brief = textOf(seen[1]![2]!);

		expect(brief).toContain('written by that earlier you');
		expect(brief).toContain('do not repeat');
		expect(brief.endsWith('go')).toBe(true);
	});

	it('skill appends text, rejects an unknown id', async () => {
		const tool = createSkillToolHandle({
			readSkill: async (id) => (id === 'a' ? 'A TEXT' : ''),
		});
		const ctx = { projectDir: '/tmp', runId: 'r' };

		await expect(tool.invoke({ id: 'a' }, ctx)).resolves.toBe('A TEXT');
		await expect(tool.invoke({ id: 'b' }, ctx)).rejects.toThrow(
			'Unknown skill',
		);
		await expect(tool.invoke({}, ctx)).rejects.toThrow('non-empty id');
	});
});
