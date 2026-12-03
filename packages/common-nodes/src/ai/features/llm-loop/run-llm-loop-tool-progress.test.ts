import type { ToolHandle } from '@langflower/node-sdk';
import type { SteerControlPayload } from '@langflower/node-sdk/llm';
import { firstValueFrom, ReplaySubject, toArray } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type {
	CreateChatCompletionStream,
	CreateChatCompletionStreamArgs,
} from '../chat-completion-stream.js';
import {
	createScriptedFactory,
	parseScriptedTurns,
} from '../scripted-chat-completion-stream.js';
import { runAgentLoop, type ToolLoopChunk } from './run-agent-loop.js';
import { toolLogPortValue, type ToolLogChunk } from './run-llm-loop.js';
import { runPathChoiceToolLoop } from '../path-choice/run-reactive-path-choice-loop.js';

const echo: ToolHandle = {
	toolId: 'emit',
	name: 'emit',
	description: 'emit',
	inputSchema: { type: 'object', properties: {} },
	invoke: async () => 'ok',
};

const toolLogs = (chunks: readonly ToolLoopChunk[]) =>
	chunks.flatMap((chunk) =>
		chunk.kind === 'toolLog'
			? [
					{
						callId: chunk.callId,
						status: chunk.status,
						text: chunk.text,
					},
				]
			: [],
	);

describe('runLlmLoop tool-call progress', () => {
	it('logs generating → running → done for one call id', async () => {
		let call = 0;
		const factory: CreateChatCompletionStream = async () => {
			call += 1;
			if (call === 1) {
				return (async function* () {
					yield {
						kind: 'toolCallStarted' as const,
						callId: 'c1',
						name: 'emit',
					};
					yield {
						kind: 'toolCallProgress' as const,
						callId: 'c1',
						name: 'emit',
						chars: 14540,
						elapsedMs: 55_200,
					};
					yield {
						kind: 'done' as const,
						text: '',
						tool_calls: [
							{ id: 'c1', name: 'emit', arguments: '{}' },
						],
					};
				})();
			}
			return (async function* () {
				yield { kind: 'done' as const, text: 'written' };
			})();
		};

		const chunks = await firstValueFrom(
			runAgentLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'go' }],
				tools: [echo],
				toolCtx: { projectDir: '/tmp', runId: 'r' },
				maxIterations: 3,
			}).pipe(toArray()),
		);

		expect(toolLogs(chunks)).toEqual([
			{
				callId: 'c1',
				status: 'generating',
				text: '⋯ emit — generating arguments',
			},
			{
				callId: 'c1',
				status: 'generating',
				text: '⋯ emit — generating arguments (14.2 KB, 55 s)',
			},
			{ callId: 'c1', status: 'running', text: '→ emit({})' },
			{ callId: 'c1', status: 'done', text: '← emit: ok' },
		]);
		expect(chunks).toContainEqual({ kind: 'response', text: 'written' });
	});

	it('closes a generating call that a pause stops before it runs', async () => {
		let call = 0;
		const factory: CreateChatCompletionStream = async (
			args: CreateChatCompletionStreamArgs,
		) => {
			call += 1;
			if (call === 1) {
				return (async function* () {
					yield {
						kind: 'toolCallStarted' as const,
						callId: 'c1',
						name: 'emit',
					};
					await new Promise<void>((resolve) => {
						args.signal?.addEventListener(
							'abort',
							() => resolve(),
							{
								once: true,
							},
						);
					});
				})();
			}
			return (async function* () {
				yield { kind: 'done' as const, text: 'after steer' };
			})();
		};
		const steerControl$ = new ReplaySubject<SteerControlPayload>(1);
		const seen: ToolLoopChunk[] = [];
		const done = new Promise<void>((resolve, reject) => {
			runAgentLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'go' }],
				tools: [echo],
				toolCtx: { projectDir: '/tmp', runId: 'r' },
				maxIterations: 3,
				steerControl$,
			}).subscribe({
				next: (chunk) => {
					seen.push(chunk);
				},
				error: reject,
				complete: resolve,
			});
		});

		await vi.waitFor(() =>
			expect(toolLogs(seen)).toContainEqual(
				expect.objectContaining({ status: 'generating' }),
			),
		);
		steerControl$.next({ kind: 'pause' });
		await vi.waitFor(() =>
			expect(toolLogs(seen)).toContainEqual({
				callId: 'c1',
				status: 'done',
				text: '⋯ emit — not run (paused)',
			}),
		);
		steerControl$.next({ kind: 'steer', text: 'continue' });
		await done;

		expect(seen).toContainEqual({ kind: 'response', text: 'after steer' });
	});
});

describe('runLlmLoop announced calls that do not run', () => {
	const isToolLogChunk = (chunk: {
		readonly kind: string;
	}): chunk is ToolLogChunk => chunk.kind === 'toolLog';
	const entriesOf = (chunks: readonly { readonly kind: string }[]) =>
		chunks
			.filter(isToolLogChunk)
			.filter((chunk) => chunk.callId !== undefined)
			.map(({ callId, status, text }) => ({ callId, status, text }));

	it('closes a call the final completion dropped', async () => {
		const factory: CreateChatCompletionStream = async () =>
			(async function* () {
				yield {
					kind: 'toolCallStarted' as const,
					callId: 'c1',
					name: 'emit',
				};
				yield { kind: 'done' as const, text: 'answered instead' };
			})();

		const chunks = await firstValueFrom(
			runAgentLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'go' }],
				tools: [echo],
				maxIterations: 3,
			}).pipe(toArray()),
		);

		expect(entriesOf(chunks)).toEqual([
			{
				callId: 'c1',
				status: 'generating',
				text: '⋯ emit — generating arguments',
			},
			{ callId: 'c1', status: 'done', text: '⋯ emit — not run' },
		]);
	});

	it('logs a Review control call as running then done, not as unrun', async () => {
		const factory: CreateChatCompletionStream = async () =>
			(async function* () {
				yield {
					kind: 'toolCallStarted' as const,
					callId: 'a1',
					name: 'accept',
				};
				yield {
					kind: 'done' as const,
					text: '',
					tool_calls: [
						{
							id: 'a1',
							name: 'accept',
							arguments: '{"notes":"fine"}',
						},
					],
				};
			})();

		const chunks = await firstValueFrom(
			runPathChoiceToolLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'review' }],
				maxIterations: 3,
			}).pipe(toArray()),
		);

		expect(entriesOf(chunks)).toEqual([
			{
				callId: 'a1',
				status: 'generating',
				text: '⋯ accept — generating arguments',
			},
			{
				callId: 'a1',
				status: 'running',
				text: '→ accept({"notes":"fine"})',
			},
			{ callId: 'a1', status: 'done', text: '← accept: fine' },
		]);
	});
});

describe('runLlmLoop failed tool calls', () => {
	const failureOf = async (name: string, result: string) => {
		let call = 0;
		const factory: CreateChatCompletionStream = async () => {
			call += 1;
			const first = call === 1;
			return (async function* () {
				yield {
					kind: 'done' as const,
					text: first ? '' : 'done',
					...(first
						? { tool_calls: [{ id: 'c1', name, arguments: '{}' }] }
						: {}),
				};
			})();
		};
		const chunks = await firstValueFrom(
			runAgentLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'go' }],
				tools: [
					{ ...echo, toolId: name, name, invoke: async () => result },
				],
				toolCtx: {
					projectDir: '/tmp',
					runId: 'r',
					authorize: async () => ({ ok: true as const }),
				},
				maxIterations: 3,
			}).pipe(toArray()),
		);
		return chunks.flatMap((chunk) =>
			chunk.kind === 'toolLog' && chunk.status === 'done'
				? [chunk.call?.failed]
				: [],
		);
	};

	it('tells a failed command and an error from a success', async () => {
		expect(await failureOf('bash', 'exit 1\nstdout:\n2 failed')).toEqual([
			'exit 1',
		]);
		expect(await failureOf('bash', 'exit 0\nstdout: ok')).toEqual([
			undefined,
		]);
		expect(await failureOf('emit', 'Error: no such file')).toEqual([
			'error',
		]);
		expect(await failureOf('emit', 'exit 1 is in this text')).toEqual([
			undefined,
		]);
	});
});

describe('toolLogPortValue', () => {
	it('is an entry for a call line and plain text otherwise', () => {
		expect(
			toolLogPortValue({
				callId: 'c1',
				status: 'running',
				text: '→ a({})',
			}),
		).toEqual({ callId: 'c1', status: 'running', text: '→ a({})' });
		expect(toolLogPortValue({ text: 'Paused.' })).toBe('Paused.');
		expect(
			toolLogPortValue({
				text: 'note',
				files: [{ fileId: 'f', name: 'a.png', mimeType: 'image/png' }],
			}),
		).toEqual({
			text: 'note',
			files: [{ fileId: 'f', name: 'a.png', mimeType: 'image/png' }],
		});
	});
});

describe('scripted tool-call generating', () => {
	it('streams started and progress chunks before done', async () => {
		const turns = parseScriptedTurns([
			{
				toolCalls: [
					{
						name: 'write',
						arguments: { content: 'x'.repeat(100) },
						generating: { steps: 2, stepMs: 0 },
					},
				],
			},
		]);
		expect(turns).toBeDefined();
		const stream = await createScriptedFactory(turns ?? [])({
			providerId: 'p',
			model: 'm',
			messages: [],
		});
		const kinds: string[] = [];
		for await (const chunk of stream) {
			kinds.push(chunk.kind);
		}

		expect(kinds).toEqual([
			'toolCallStarted',
			'toolCallProgress',
			'toolCallProgress',
			'done',
		]);
	});
});
