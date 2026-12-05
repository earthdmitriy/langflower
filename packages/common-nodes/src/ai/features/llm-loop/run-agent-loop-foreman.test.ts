import type { AgentControlPayload } from '@langflower/node-sdk/llm';
import { Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type {
	ChatCompletionMessage,
	CreateChatCompletionStream,
	CreateChatCompletionStreamArgs,
} from '../chat-completion-stream.js';
import { reduceLlmLoop } from './llm-loop-reducer.js';
import { initialLlmLoopState } from './llm-loop-types.js';
import { runAgentLoop, type ToolLoopChunk } from './run-agent-loop.js';

const BOSS = { nodeId: 'boss', title: 'Boss' } as const;

/** Each call answers with the next text; records the messages it got. */
const answers = (texts: readonly string[]) => {
	const calls: (readonly ChatCompletionMessage[])[] = [];
	const factory: CreateChatCompletionStream = async (
		args: CreateChatCompletionStreamArgs,
	) => {
		const text = texts[calls.length] ?? 'extra';
		calls.push(args.messages);
		return (async function* () {
			yield { kind: 'draft' as const, text };
			yield { kind: 'done' as const, text };
		})();
	};
	return { factory, calls };
};

const run = (
	factory: CreateChatCompletionStream,
	control$: Subject<AgentControlPayload>,
	foreman: typeof BOSS | 'none' = BOSS,
) => {
	const chunks: ToolLoopChunk[] = [];
	const done = new Promise<void>((resolve, reject) => {
		runAgentLoop({
			factory,
			providerId: 'mock',
			model: 'mock',
			messages: [{ role: 'user', content: 'task' }],
			tools: [],
			maxIterations: 5,
			steerControl$: control$,
			...(foreman !== 'none' ? { foreman } : {}),
		}).subscribe({
			next: (chunk) => {
				chunks.push(chunk);
			},
			error: reject,
			complete: resolve,
		});
	});
	return { chunks, done };
};

const activityOf = (chunks: readonly ToolLoopChunk[]) =>
	chunks.flatMap((chunk) =>
		chunk.kind === 'agentActivity' ? [chunk.event] : [],
	);

const responses = (chunks: readonly ToolLoopChunk[]) =>
	chunks.flatMap((chunk) => (chunk.kind === 'response' ? [chunk.text] : []));

/** Wait until the loop holds its `count`-th answer. */
const awaitingHold = (chunks: readonly ToolLoopChunk[], count = 1) =>
	vi.waitFor(() =>
		expect(
			activityOf(chunks).filter(
				(event) =>
					event.kind === 'status' &&
					event.phase === 'awaiting-accept',
			),
		).toHaveLength(count),
	);

describe('runAgentLoop with a Foreman: answer acceptance', () => {
	it('holds the final answer until the Foreman accepts it', async () => {
		const { factory } = answers(['all done']);
		const control$ = new Subject<AgentControlPayload>();
		const { chunks, done } = run(factory, control$);

		await awaitingHold(chunks);
		expect(responses(chunks)).toEqual([]);
		expect(activityOf(chunks)).toContainEqual({
			kind: 'response',
			text: 'all done',
		});
		expect(chunks).toContainEqual(
			expect.objectContaining({
				kind: 'recoveryNotice',
				code: 'suspended',
				pausedBy: BOSS,
			}),
		);

		control$.next({ kind: 'accept', by: 'boss' });
		await done;
		expect(responses(chunks)).toEqual(['all done']);
	});

	it('continues the same turn when the Foreman rejects, then holds again', async () => {
		const { factory, calls } = answers(['done (lie)', 'really done']);
		const control$ = new Subject<AgentControlPayload>();
		const { chunks, done } = run(factory, control$);

		await awaitingHold(chunks);
		control$.next({
			kind: 'steer',
			text: 'no write call; write it',
			by: 'boss',
		});
		await vi.waitFor(() => expect(calls).toHaveLength(2));
		expect(calls[1]?.slice(-2)).toEqual([
			{ role: 'assistant', content: 'done (lie)' },
			{ role: 'user', content: '[Foreman Boss] no write call; write it' },
		]);
		expect(responses(chunks)).toEqual([]);

		await awaitingHold(chunks, 2);
		control$.next({ kind: 'accept', by: 'boss' });
		await done;
		expect(responses(chunks)).toEqual(['really done']);
	});

	it('takes the operator Continue as acceptance and ignores a Foreman resume', async () => {
		const { factory } = answers(['answer']);
		const control$ = new Subject<AgentControlPayload>();
		const { chunks, done } = run(factory, control$);

		await awaitingHold(chunks);
		control$.next({ kind: 'resume', by: 'boss' });
		control$.next({ kind: 'pause' });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(responses(chunks)).toEqual([]);

		control$.next({ kind: 'resume' });
		await done;
		expect(responses(chunks)).toEqual(['answer']);
	});

	it('takes the first verdict: an operator steer wins over a later accept', async () => {
		const { factory, calls } = answers(['first', 'second']);
		const control$ = new Subject<AgentControlPayload>();
		const { chunks, done } = run(factory, control$);

		await awaitingHold(chunks);
		control$.next({ kind: 'steer', text: 'operator says redo' });
		control$.next({ kind: 'accept', by: 'boss' });
		await vi.waitFor(() => expect(calls).toHaveLength(2));
		expect(calls[1]?.at(-1)).toEqual({
			role: 'user',
			content: 'operator says redo',
		});

		await awaitingHold(chunks, 2);
		control$.next({ kind: 'accept', by: 'boss' });
		await done;
		expect(responses(chunks)).toEqual(['second']);
	});

	it('does not hold without a Foreman', async () => {
		const { factory } = answers(['plain']);
		const control$ = new Subject<AgentControlPayload>();
		const { chunks, done } = run(factory, control$, 'none');

		await done;
		expect(responses(chunks)).toEqual(['plain']);
		expect(activityOf(chunks)).toEqual([]);
	});

	it('does not hold the maxIterations stop', async () => {
		const factory: CreateChatCompletionStream = async () =>
			(async function* () {
				yield {
					kind: 'done' as const,
					text: '',
					tool_calls: [{ id: 'c', name: 'missing', arguments: '{}' }],
				};
			})();
		const control$ = new Subject<AgentControlPayload>();
		const chunks: ToolLoopChunk[] = [];
		await new Promise<void>((resolve, reject) => {
			runAgentLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'task' }],
				tools: [],
				maxIterations: 1,
				steerControl$: control$,
				foreman: BOSS,
			}).subscribe({
				next: (chunk) => {
					chunks.push(chunk);
				},
				error: reject,
				complete: resolve,
			});
		});

		expect(responses(chunks)).toEqual([
			'Stopped after 1 tool-loop iterations (maxIterations).',
		]);
	});
});

describe('runAgentLoop with a Foreman: pause and steer', () => {
	it('attributes a Foreman pause and prefixes its instructions', async () => {
		const calls: (readonly ChatCompletionMessage[])[] = [];
		const factory: CreateChatCompletionStream = async (args) => {
			calls.push(args.messages);
			if (calls.length === 1) {
				return (async function* () {
					yield { kind: 'draft' as const, text: 'drifting' };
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
				yield { kind: 'done' as const, text: 'back on track' };
			})();
		};
		const control$ = new Subject<AgentControlPayload>();
		const { chunks, done } = run(factory, control$, BOSS);

		await vi.waitFor(() =>
			expect(chunks).toContainEqual({
				kind: 'draftResponse',
				text: 'drifting',
			}),
		);
		control$.next({ kind: 'pause', by: 'boss' });
		await vi.waitFor(() =>
			expect(activityOf(chunks)).toContainEqual({
				kind: 'status',
				phase: 'paused',
				pausedBy: 'boss',
			}),
		);
		expect(chunks).toContainEqual(
			expect.objectContaining({
				kind: 'recoveryNotice',
				code: 'suspended',
				pausedBy: BOSS,
			}),
		);

		control$.next({ kind: 'steer', text: 'stick to the task', by: 'boss' });
		await awaitingHold(chunks);
		expect(calls[1]?.at(-1)).toEqual({
			role: 'user',
			content: '[Foreman Boss] stick to the task',
		});
		expect(activityOf(chunks)).toContainEqual({
			kind: 'input',
			source: 'steer',
			text: '[Foreman Boss] stick to the task',
		});

		control$.next({ kind: 'accept', by: 'boss' });
		await done;
		expect(responses(chunks)).toEqual(['back on track']);
	});

	it('does not miss commands sent the moment the pause or hold is announced', async () => {
		const calls: (readonly ChatCompletionMessage[])[] = [];
		const factory: CreateChatCompletionStream = async (args) => {
			calls.push(args.messages);
			if (calls.length === 1) {
				// TODO(lint): require-yield — 2 findings in this file; test generator with no yield; a real yielding stub needs a test rewrite.
				return (async function* () {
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
				yield { kind: 'done' as const, text: 'fixed' };
			})();
		};
		const control$ = new Subject<AgentControlPayload>();
		const chunks: ToolLoopChunk[] = [];
		const done = new Promise<void>((resolve, reject) => {
			runAgentLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'task' }],
				tools: [],
				maxIterations: 5,
				steerControl$: control$,
				foreman: BOSS,
			}).subscribe({
				next: (chunk) => {
					chunks.push(chunk);
					// A Foreman that reacts synchronously to what it sees.
					if (chunk.kind !== 'agentActivity') {
						return;
					}
					if (
						chunk.event.kind === 'status' &&
						chunk.event.phase === 'paused'
					) {
						control$.next({
							kind: 'steer',
							text: 'refocus',
							by: 'boss',
						});
					}
					if (chunk.event.kind === 'response') {
						control$.next({ kind: 'accept', by: 'boss' });
					}
				},
				error: reject,
				complete: resolve,
			});
		});

		await new Promise((resolve) => setTimeout(resolve, 10));
		control$.next({ kind: 'pause', by: 'boss' });
		await done;

		expect(calls[1]?.at(-1)).toEqual({
			role: 'user',
			content: '[Foreman Boss] refocus',
		});
		expect(responses(chunks)).toEqual(['fixed']);
	});

	it('takes a pause sent while a tool runs before the next model call, without starting it', async () => {
		let calls = 0;
		let releaseTool: () => void = () => undefined;
		const factory: CreateChatCompletionStream = async () => {
			calls += 1;
			return calls === 1
				? (async function* () {
						yield {
							kind: 'done' as const,
							text: '',
							tool_calls: [
								{ id: 't1', name: 'wait', arguments: '{}' },
							],
						};
					})()
				: (async function* () {
						yield { kind: 'done' as const, text: 'after' };
					})();
		};
		const control$ = new Subject<AgentControlPayload>();
		const chunks: ToolLoopChunk[] = [];
		const done = new Promise<void>((resolve, reject) => {
			runAgentLoop({
				factory,
				providerId: 'mock',
				model: 'mock',
				messages: [{ role: 'user', content: 'task' }],
				tools: [
					{
						toolId: 'wait',
						name: 'wait',
						description: 'wait',
						inputSchema: { type: 'object', properties: {} },
						invoke: () =>
							new Promise<string>((resolve) => {
								releaseTool = () => resolve('ok');
							}),
					},
				],
				toolCtx: { projectDir: '/tmp', runId: 'r' },
				maxIterations: 5,
				steerControl$: control$,
			}).subscribe({
				next: (chunk) => {
					chunks.push(chunk);
				},
				error: reject,
				complete: resolve,
			});
		});

		await vi.waitFor(() =>
			expect(chunks).toContainEqual(
				expect.objectContaining({ kind: 'toolLog', status: 'running' }),
			),
		);
		control$.next({ kind: 'pause' });
		releaseTool();
		await vi.waitFor(() =>
			expect(activityOf(chunks)).toContainEqual({
				kind: 'status',
				phase: 'paused',
			}),
		);
		expect(calls).toBe(1);

		control$.next({ kind: 'resume' });
		await done;
		expect(calls).toBe(2);
		expect(responses(chunks)).toEqual(['after']);
	});

	it('keeps an operator pause unattributed', async () => {
		const factory: CreateChatCompletionStream = async (args) =>
			(async function* () {
				await new Promise<void>((resolve) => {
					args.signal?.addEventListener('abort', () => resolve(), {
						once: true,
					});
				});
			})();
		const control$ = new Subject<AgentControlPayload>();
		const { chunks } = run(factory, control$, BOSS);

		await new Promise((resolve) => setTimeout(resolve, 10));
		control$.next({ kind: 'pause' });
		await vi.waitFor(() =>
			expect(activityOf(chunks)).toContainEqual({
				kind: 'status',
				phase: 'paused',
			}),
		);
		expect(chunks).not.toContainEqual(
			expect.objectContaining({ kind: 'recoveryNotice' }),
		);
	});
});

describe('reduceLlmLoop Foreman actions', () => {
	it('records a Foreman pause as foreman-pause', () => {
		const state = reduceLlmLoop(initialLlmLoopState([]), {
			type: 'stream.paused',
			by: 'boss',
		});
		expect(state.suspendedBy).toEqual({
			kind: 'foreman-pause',
			foremanNodeId: 'boss',
		});
	});

	it('keeps a rejected answer and the instructions, then prepares again', () => {
		const base = initialLlmLoopState([{ role: 'user', content: 'task' }]);
		const state = reduceLlmLoop(base, {
			type: 'answer.rejected',
			answer: 'done',
			text: 'not done',
		});
		expect(state.phase).toBe('prepare');
		expect(state.roundCheckpoint).toEqual([
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'done' },
			{ role: 'user', content: 'not done' },
		]);
		expect(state.iteration).toBe(1);
	});
});
