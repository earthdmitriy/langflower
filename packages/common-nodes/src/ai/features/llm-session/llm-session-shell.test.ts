import { statefulObservable } from '@rx-evo/stateful-observable';
import {
	concat,
	delay,
	filter,
	firstValueFrom,
	Observable,
	of,
	Subject,
	throwError,
} from 'rxjs';
import { describe, expect, it } from 'vitest';
import type { NodeStateJson, ToolHandle } from '@langflower/node-sdk';
import type { ChatCompletionMessage } from '../chat-completion-stream.js';
import { critiqueNode } from '../../nodes/critique/node.js';
import { fakeLlmNode } from '../../nodes/fake-llm/node.js';
import { openAiLlmNode } from '../../nodes/openai-llm/node.js';
import { reviewNode } from '../../nodes/review/node.js';
import { subAgentNode } from '../../nodes/sub-agent/node.js';
import {
	assembleLlmAgentInventoryContext,
	createLlmSessionCycle$,
} from './llm-session-shell.js';

type Chunk =
	| { readonly kind: 'reasoning'; readonly text: string }
	| { readonly kind: 'response'; readonly text: string };

describe('createLlmSessionCycle$ pending', () => {
	it('stamps pending before the first chunk and again on the next feedback turn', async () => {
		const turns$ = new Subject<unknown>();
		const context$ = statefulObservable({
			input: of({ maxFeedbackTurns: 0 }),
			loader: (context) => of(context),
		});
		const { cycle$ } = createLlmSessionCycle$<
			{ readonly maxFeedbackTurns: number },
			Chunk,
			undefined,
			unknown,
			undefined
		>(
			context$,
			turns$,
			() => ({
				history: [],
				trackAssistantHistory: true,
				appendUserFeedbackToHistory: true,
				session: undefined,
			}),
			(_context, payload) =>
				concat(
					of({
						kind: 'reasoning' as const,
						text: 'think',
					}).pipe(delay(20)),
					of({
						kind: 'response' as const,
						text:
							payload === undefined
								? 't0'
								: `fb:${String(payload)}`,
					}),
				),
		);

		const pendingTrue: number[] = [];
		const responses: string[] = [];
		const sub = cycle$.subscribe({
			pending: (pending) => {
				if (pending) {
					pendingTrue.push(Date.now());
				}
			},
			next: (chunk) => {
				if (chunk.kind === 'response') {
					responses.push(chunk.text);
				}
			},
		});

		await firstValueFrom(
			cycle$.value$.pipe(
				filter(
					(chunk): chunk is Extract<Chunk, { kind: 'response' }> =>
						chunk.kind === 'response' && chunk.text === 't0',
				),
			),
		);
		expect(pendingTrue.length).toBeGreaterThanOrEqual(1);
		expect(responses).toEqual(['t0']);
		const pendingAfterTurn0 = pendingTrue.length;

		turns$.next('again');
		await firstValueFrom(
			cycle$.value$.pipe(
				filter(
					(chunk): chunk is Extract<Chunk, { kind: 'response' }> =>
						chunk.kind === 'response' && chunk.text === 'fb:again',
				),
			),
		);
		sub.unsubscribe();

		expect(pendingTrue.length).toBeGreaterThan(pendingAfterTurn0);
		expect(responses).toEqual(['t0', 'fb:again']);
	});
});

describe('assembleLlmAgentInventoryContext', () => {
	it('attaches getTools that re-reads collected inventory', () => {
		const handle: ToolHandle = {
			toolId: 'read',
			name: 'read',
			description: 'read',
			inputSchema: { type: 'object' },
			invoke: async () => 'ok',
		};
		const assembled = assembleLlmAgentInventoryContext(
			'hello',
			[handle],
			'',
			{
				projectDir: '/p',
				runId: 'r1',
				nodeId: 'n1',
				params: {},
				chat: async () =>
					(async function* () {
						yield { kind: 'done' as const, text: '' };
					})(),
				toolHandles: [],
				skillMarkdown: '',
				agentsMarkdown: '',
				requestPermission: async () => 'allow',
				getLiveWiredTools: () => [],
			},
		);

		expect(assembled.prompt).toBe('hello');
		expect(assembled.tools.map((tool) => tool.toolId)).toEqual(['read']);
		expect(assembled.getTools?.().map((tool) => tool.toolId)).toEqual([
			'read',
		]);
		expect(assembled.toolCtx).toEqual({
			projectDir: '/p',
			runId: 'r1',
			nodeId: 'n1',
		});
		expect(assembled.resetSessionOnInput).toBe(false);
	});

	it('drops a tool disconnected during the run, keeps one never read live', () => {
		const handle = (toolId: string): ToolHandle => ({
			toolId,
			name: toolId,
			description: toolId,
			inputSchema: { type: 'object' },
			invoke: async () => 'ok',
		});
		let live: readonly ToolHandle[] = [handle('wired')];
		const assembled = assembleLlmAgentInventoryContext(
			'hello',
			[handle('wired'), handle('routed')],
			'',
			{
				projectDir: '/p',
				runId: 'r1',
				nodeId: 'n1',
				params: {},
				chat: async () =>
					(async function* () {
						yield { kind: 'done' as const, text: '' };
					})(),
				toolHandles: [],
				skillMarkdown: '',
				agentsMarkdown: '',
				requestPermission: async () => 'allow',
				getLiveWiredTools: () => live,
			},
		);
		const ids = () =>
			assembled.getTools?.().map((tool) => tool.toolId) ?? [];

		expect([...ids()].sort()).toEqual(['routed', 'wired']);

		live = [handle('added')];
		expect([...ids()].sort()).toEqual(['added', 'routed']);
	});

	it('reads resetSessionOnInput only when the param is true', () => {
		const base = {
			projectDir: '/p',
			runId: 'r1',
			nodeId: 'n1',
			params: { resetSessionOnInput: true },
			chat: async () =>
				(async function* () {
					yield { kind: 'done' as const, text: '' };
				})(),
			toolHandles: [],
			skillMarkdown: '',
			agentsMarkdown: '',
			requestPermission: async () => 'allow' as const,
			getLiveWiredTools: () => [],
		};
		expect(
			assembleLlmAgentInventoryContext('hello', [], '', base)
				.resetSessionOnInput,
		).toBe(true);
		expect(
			assembleLlmAgentInventoryContext('hello', [], '', {
				...base,
				params: { resetSessionOnInput: 'true' },
			}).resetSessionOnInput,
		).toBe(false);
	});
	it('puts the requested session context into the effective system prompt', () => {
		const assembled = assembleLlmAgentInventoryContext('hello', [], '', {
			projectDir: '/p',
			runId: 'r1',
			nodeId: 'n1',
			params: {},
			chat: async () =>
				(async function* () {
					yield { kind: 'done' as const, text: '' };
				})(),
			toolHandles: [],
			skillMarkdown: '',
			agentsMarkdown: '',
			sessionContext: {
				readmeMarkdown: '',
				environment: {
					os: 'linux 6',
					workDir: '/p',
					date: '2026-10-26',
				},
				harness: true,
				skillCatalog: [],
			},
			requestPermission: async () => 'allow' as const,
			getLiveWiredTools: () => [],
		});

		expect(assembled.effectiveSystemPrompt).toContain('- OS: linux 6');
		expect(assembled.effectiveSystemPrompt).toContain(
			'## Langflower harness',
		);
	});
});

type AgentContext = {
	readonly maxFeedbackTurns: number;
	readonly prompt: string;
	readonly resetSessionOnInput?: boolean;
	readonly toolCtx?: { readonly runId: string };
	readonly settingsFrom?: object;
	readonly system?: string;
};

type TurnChunk =
	| {
			readonly kind: 'usage';
			readonly provider: string;
			readonly model: string;
			readonly inputTokens: number | null;
			readonly outputTokens: number | null;
	  }
	| { readonly kind: 'response'; readonly text: string }
	| { readonly kind: 'toolLog'; readonly text: string }
	| {
			readonly kind: 'historySync';
			readonly messages: readonly ChatCompletionMessage[];
	  };

type SeenTurn = {
	readonly payload: unknown;
	readonly history: readonly ChatCompletionMessage[];
};

const agentPrelude = (prompt: string): readonly ChatCompletionMessage[] => [
	{ role: 'system', content: 'sys' },
	{ role: 'user', content: prompt },
];

const systemPrelude = (): readonly ChatCompletionMessage[] => [
	{ role: 'system', content: 'sys' },
];

const longHistory = (): readonly ChatCompletionMessage[] => [
	{ role: 'system', content: 'sys' },
	...Array.from({ length: 6 }, (_, index) => [
		{ role: 'user' as const, content: `u${index}` },
		{ role: 'assistant' as const, content: `a${index}` },
	]).flat(),
];

const openCycle = (options: {
	readonly primeTurn0: boolean;
	readonly context: AgentContext | Subject<AgentContext>;
	readonly prelude: (
		context: AgentContext,
	) => readonly ChatCompletionMessage[];
	readonly appendUserFeedbackToHistory?: boolean;
	readonly trackAssistantHistory?: boolean;
	readonly beforeStart?: (hook: {
		readonly restore: (value: NodeStateJson | null) => {
			readonly ok: boolean;
			readonly message?: string;
		};
	}) => void;
	readonly runTurn?: (
		context: AgentContext,
		payload: unknown,
		history: readonly ChatCompletionMessage[],
	) => Observable<TurnChunk>;
}) => {
	const turns$ = new Subject<unknown>();
	const seen: SeenTurn[] = [];
	const persisted: NodeStateJson[] = [];
	const chunks: TurnChunk[] = [];
	const errors: unknown[] = [];
	const contextInput =
		options.context instanceof Subject
			? options.context
			: of(options.context);
	const context$ = statefulObservable({
		input: contextInput,
		loader: (context: AgentContext) => of(context),
	});
	const innerTurn =
		options.runTurn ??
		((_context, payload) =>
			of({
				kind: 'response' as const,
				text: payload === undefined ? 't0' : `fb:${String(payload)}`,
			}));
	const { cycle$, state } = createLlmSessionCycle$<
		AgentContext,
		TurnChunk,
		undefined,
		unknown,
		undefined
	>(
		context$,
		turns$,
		(context) => ({
			history: options.prelude(context),
			trackAssistantHistory: options.trackAssistantHistory ?? true,
			appendUserFeedbackToHistory:
				options.appendUserFeedbackToHistory ?? true,
			session: undefined,
		}),
		(context, payload, history) => {
			seen.push({ payload, history: [...history] });
			return innerTurn(context, payload, history);
		},
		{ primeTurn0: options.primeTurn0 },
	);

	options.beforeStart?.(state);

	const persistSub = state.persist$.subscribe((value) => {
		persisted.push(value);
	});
	const cycleSub = cycle$.subscribe({
		next: (chunk) => {
			chunks.push(chunk);
		},
		error: (error: unknown) => {
			errors.push(error);
		},
	});

	return {
		turns$,
		seen,
		persisted,
		chunks,
		errors,
		state,
		cycleSub,
		persistSub,
		stop: () => {
			cycleSub.unsubscribe();
			persistSub.unsubscribe();
		},
	};
};

const isStateObject = (
	value: NodeStateJson,
): value is { readonly [key: string]: NodeStateJson } =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const historyOf = (
	snapshot: NodeStateJson | undefined,
): NodeStateJson | undefined => {
	if (snapshot === undefined || !isStateObject(snapshot)) {
		return undefined;
	}

	return snapshot['history'];
};

describe('createLlmSessionCycle$ node state', () => {
	it('persists a user file ref as fileId and not bytes', () => {
		const fixture = 'PNG-BYTES-fixture';
		const encoded = btoa(fixture);
		const fileId = '11111111-1111-4111-8111-111111111111';
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'next' },
			prelude: () => [{ role: 'system', content: 'sys' }],
			beforeStart: (hook) => {
				expect(
					hook.restore({
						history: [
							{
								role: 'user',
								content: {
									text: 'what is this?',
									files: [
										{
											fileId,
											name: 'pixel.png',
											mimeType: 'image/png',
											size: fixture.length,
										},
									],
								},
							},
						],
					}),
				).toEqual({ ok: true });
			},
		});

		expect(historyOf(cycle.persisted[0])).toEqual([
			{
				role: 'user',
				content: {
					text: 'what is this?',
					files: [
						{
							fileId,
							name: 'pixel.png',
							mimeType: 'image/png',
							size: fixture.length,
						},
					],
				},
			},
			{ role: 'user', content: 'next' },
			{ role: 'assistant', content: 't0' },
		]);
		const saved = JSON.stringify(cycle.persisted);
		expect(saved).toContain(fileId);
		expect(saved).not.toContain('data:');
		expect(saved).not.toContain(encoded);
		expect(saved).not.toContain(fixture);
		cycle.stop();
	});

	it('assigns ChatCompletionMessage to NodeStateJson', () => {
		const message: ChatCompletionMessage = {
			role: 'assistant',
			content: 'hi',
			tool_calls: [{ id: '1', name: 'fn', arguments: '{}' }],
		};
		const asJson = (value: ChatCompletionMessage): NodeStateJson => value;
		expect(asJson(message)).toEqual(message);
	});

	it('persists { history } once per completed turn and not when the turn errors', () => {
		let calls = 0;
		const cycle = openCycle({
			primeTurn0: true,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'original',
			},
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () => {
				calls += 1;
				if (calls === 1) {
					return of({ kind: 'response', text: 't0' });
				}

				return concat(
					of({ kind: 'response' as const, text: 'PARTIAL' }),
					throwError(() => new Error('boom')),
				);
			},
		});

		expect(cycle.persisted).toEqual([
			{
				history: [
					{ role: 'system', content: 'sys' },
					{ role: 'user', content: 'original' },
					{ role: 'assistant', content: 't0' },
				],
			},
		]);

		cycle.turns$.next('again');
		expect(cycle.errors).toHaveLength(1);
		expect(cycle.persisted).toHaveLength(1);
		expect(JSON.stringify(cycle.persisted)).not.toContain('PARTIAL');
		cycle.stop();
	});

	it('does not persist when a turn is unsubscribed mid-stream', () => {
		const gate = new Subject<TurnChunk>();
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () => gate.asObservable(),
		});

		expect(cycle.seen).toHaveLength(1);
		expect(cycle.persisted).toEqual([]);
		cycle.cycleSub.unsubscribe();
		gate.next({ kind: 'response', text: 'PARTIAL' });
		gate.complete();
		expect(cycle.persisted).toEqual([]);
		cycle.persistSub.unsubscribe();
		gate.complete();
	});

	it('restore on primeTurn0 appends the new prompt and the priming turn runs', () => {
		const stored: readonly ChatCompletionMessage[] = [
			{ role: 'system', content: 'FROZEN' },
			{
				role: 'assistant',
				content: '',
				tool_calls: [{ id: 'call-1', name: 'fn', arguments: '{}' }],
			},
		];
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'new prompt' },
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				expect(hook.restore({ history: [...stored] })).toEqual({
					ok: true,
				});
			},
		});

		expect(cycle.seen[0]).toEqual({
			payload: undefined,
			history: [...stored, { role: 'user', content: 'new prompt' }],
		});
		expect(historyOf(cycle.persisted[0])).toEqual([
			...stored,
			{ role: 'user', content: 'new prompt' },
			{ role: 'assistant', content: 't0' },
		]);
		cycle.stop();
	});

	it('restoring the history a run saved, in that same run, waits for the next turn and does not replay the opening prompt', () => {
		const stored: readonly ChatCompletionMessage[] = [
			{ role: 'system', content: 'FROZEN' },
			{ role: 'user', content: 'opening prompt' },
			{ role: 'assistant', content: 'first answer' },
		];
		const cycle = openCycle({
			primeTurn0: true,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'opening prompt',
				toolCtx: { runId: 'run-1' },
			},
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				expect(
					hook.restore({ history: [...stored], runId: 'run-1' }),
				).toEqual({ ok: true });
			},
		});

		// Nothing ran: the priming turn and the opening prompt are not replayed.
		expect(cycle.seen).toEqual([]);

		cycle.turns$.next('feedback');
		expect(cycle.seen).toEqual([
			{
				payload: 'feedback',
				history: [...stored, { role: 'user', content: 'feedback' }],
			},
		]);
		cycle.stop();
	});

	it('restoring history that another run saved still appends the new prompt', () => {
		const stored: readonly ChatCompletionMessage[] = [
			{ role: 'system', content: 'FROZEN' },
			{ role: 'user', content: 'opening prompt' },
			{ role: 'assistant', content: 'first answer' },
		];
		const cycle = openCycle({
			primeTurn0: true,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'new prompt',
				toolCtx: { runId: 'run-2' },
			},
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				hook.restore({ history: [...stored], runId: 'run-1' });
			},
		});

		expect(cycle.seen[0]).toEqual({
			payload: undefined,
			history: [...stored, { role: 'user', content: 'new prompt' }],
		});
		cycle.stop();
	});

	it('saves the run id with the history', () => {
		const cycle = openCycle({
			primeTurn0: true,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'hello',
				toolCtx: { runId: 'run-9' },
			},
			prelude: (context) => agentPrelude(context.prompt),
		});

		expect(cycle.persisted.at(-1)).toMatchObject({ runId: 'run-9' });
		cycle.stop();
	});

	it('restore on path-choice waits with turn0Done until the turn input', () => {
		const stored = longHistory();
		const cycle = openCycle({
			primeTurn0: false,
			context: { maxFeedbackTurns: 1, prompt: 'task' },
			prelude: () => systemPrelude(),
			appendUserFeedbackToHistory: false,
			trackAssistantHistory: false,
			beforeStart: (hook) => {
				expect(hook.restore({ history: stored })).toEqual({ ok: true });
			},
		});

		expect(cycle.seen).toEqual([]);
		cycle.turns$.next('revision');
		expect(cycle.seen).toEqual([{ payload: 'revision', history: stored }]);
		cycle.turns$.next('again');
		expect(cycle.seen).toHaveLength(1);
		expect(cycle.errors).toHaveLength(1);
		expect(cycle.chunks.some((chunk) => chunk.kind === 'toolLog')).toBe(
			true,
		);
		cycle.stop();
	});

	it('starts feedbackTurns at 0 after restore even when history is long', () => {
		const stored = longHistory();
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 1, prompt: 'new prompt' },
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				hook.restore({ history: stored });
			},
		});

		expect(cycle.seen).toHaveLength(1);
		cycle.turns$.next('one');
		expect(cycle.seen).toHaveLength(2);
		expect(cycle.errors).toEqual([]);
		cycle.turns$.next('two');
		expect(cycle.seen).toHaveLength(2);
		expect(cycle.errors).toHaveLength(1);
		cycle.stop();
	});

	it('drops a restored session when a later context changes preparation', () => {
		const contexts = new Subject<AgentContext>();
		const stored: readonly ChatCompletionMessage[] = [
			{ role: 'system', content: 'FROZEN' },
			{ role: 'assistant', content: 'old' },
		];
		const cycle = openCycle({
			primeTurn0: true,
			context: contexts,
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				hook.restore({ history: [...stored] });
			},
		});

		contexts.next({ maxFeedbackTurns: 0, prompt: 'first' });
		expect(cycle.seen[0]?.history[0]).toEqual({
			role: 'system',
			content: 'FROZEN',
		});
		contexts.next({ maxFeedbackTurns: 0, prompt: 'second' });
		expect(cycle.seen[1]?.history).toEqual(agentPrelude('second'));
		expect(historyOf(cycle.persisted.at(-1))).toEqual([
			...agentPrelude('second'),
			{ role: 'assistant', content: 't0' },
		]);
		cycle.stop();
	});

	it('waits for feedback when the same opening context is rebuilt', () => {
		const contexts = new Subject<AgentContext>();
		const settings = {};
		const cycle = openCycle({
			primeTurn0: true,
			context: contexts,
			prelude: (context) => [
				{ role: 'system', content: context.system ?? 'sys' },
				{ role: 'user', content: context.prompt },
			],
		});
		const opening = {
			maxFeedbackTurns: 0,
			prompt: 'hi',
			toolCtx: { runId: 'run-1' },
			settingsFrom: settings,
			system: 'sys',
		};

		contexts.next(opening);
		expect(cycle.seen).toHaveLength(1);
		contexts.next({ ...opening, system: 'tools refreshed' });
		expect(cycle.seen).toHaveLength(1);

		cycle.turns$.next('note');
		expect(cycle.seen).toHaveLength(2);
		expect(cycle.seen[1]?.history).toEqual([
			{ role: 'system', content: 'tools refreshed' },
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: 't0' },
			{ role: 'user', content: 'note' },
		]);
		cycle.stop();
	});

	it('does not queue an opening turn when context rebuilds during the turn', () => {
		const contexts = new Subject<AgentContext>();
		const settings = {};
		let finish: ((chunk: TurnChunk) => void) | undefined;
		const cycle = openCycle({
			primeTurn0: true,
			context: contexts,
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () =>
				new Observable<TurnChunk>((subscriber) => {
					finish = (chunk) => {
						subscriber.next(chunk);
						subscriber.complete();
					};
				}),
		});
		const opening = {
			maxFeedbackTurns: 0,
			prompt: 'hi',
			toolCtx: { runId: 'run-1' },
			settingsFrom: settings,
		};

		contexts.next(opening);
		contexts.next({ ...opening });
		expect(cycle.seen).toHaveLength(1);
		finish?.({ kind: 'response', text: 't0' });
		expect(cycle.seen).toHaveLength(1);
		expect(
			cycle.chunks.filter((chunk) => chunk.kind === 'response'),
		).toEqual([{ kind: 'response', text: 't0' }]);
		cycle.stop();
	});

	it('takes settings changed live in the same run on the next turn and keeps the history', () => {
		const contexts = new Subject<AgentContext>();
		const cycle = openCycle({
			primeTurn0: true,
			context: contexts,
			prelude: (context) => [
				{ role: 'system', content: context.system ?? 'sys' },
				{ role: 'user', content: context.prompt },
			],
		});
		const opening = {
			maxFeedbackTurns: 0,
			prompt: 'hi',
			toolCtx: { runId: 'run-1' },
			system: 'old',
		};

		contexts.next({ ...opening, settingsFrom: {} });
		contexts.next({ ...opening, settingsFrom: {}, system: 'new' });
		expect(cycle.seen).toHaveLength(1);

		cycle.turns$.next('more');
		expect(cycle.seen).toHaveLength(2);
		expect(cycle.seen[1]?.history).toEqual([
			{ role: 'system', content: 'new' },
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: 't0' },
			{ role: 'user', content: 'more' },
		]);
		cycle.stop();
	});

	it('opens a fresh session for the same prompt in a new run', () => {
		const contexts = new Subject<AgentContext>();
		const cycle = openCycle({
			primeTurn0: true,
			context: contexts,
			prelude: (context) => agentPrelude(context.prompt),
		});
		const opening = { maxFeedbackTurns: 0, prompt: 'hi' };

		contexts.next({
			...opening,
			settingsFrom: {},
			toolCtx: { runId: 'run-1' },
		});
		contexts.next({
			...opening,
			settingsFrom: {},
			toolCtx: { runId: 'run-2' },
		});
		expect(cycle.seen).toHaveLength(2);
		expect(cycle.seen[1]?.history).toEqual(agentPrelude('hi'));
		cycle.stop();
	});

	it('resetSessionOnInput replaces OpenAI history before the feedback turn', () => {
		const stored: readonly ChatCompletionMessage[] = [
			{ role: 'system', content: 'FROZEN' },
			{ role: 'assistant', content: 'old' },
		];
		const cycle = openCycle({
			primeTurn0: true,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'original',
				resetSessionOnInput: true,
			},
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				hook.restore({ history: [...stored] });
			},
		});

		expect(cycle.seen[0]?.history[0]).toEqual({
			role: 'system',
			content: 'FROZEN',
		});
		cycle.turns$.next('   ');
		expect(cycle.seen).toHaveLength(1);
		cycle.turns$.next('fresh input');
		expect(cycle.seen[1]).toEqual({
			payload: 'fresh input',
			history: [
				...agentPrelude('original'),
				{ role: 'user', content: 'fresh input' },
			],
		});
		cycle.stop();
	});

	it('resetSessionOnInput is a no-op when the flag is off', () => {
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
		});

		cycle.turns$.next('more');
		expect(cycle.seen[1]?.history).toEqual([
			...agentPrelude('original'),
			{ role: 'assistant', content: 't0' },
			{ role: 'user', content: 'more' },
		]);
		cycle.stop();
	});

	it('resetSessionOnInput starts path-choice from the system prelude', () => {
		const kept: readonly ChatCompletionMessage[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'kept' },
			{ role: 'assistant', content: 'kept' },
		];
		const on = openCycle({
			primeTurn0: false,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'task',
				resetSessionOnInput: true,
			},
			prelude: () => systemPrelude(),
			appendUserFeedbackToHistory: false,
			trackAssistantHistory: false,
			runTurn: (_context, payload) =>
				payload === 'first'
					? of({ kind: 'historySync', messages: kept })
					: of({ kind: 'response', text: 'ok' }),
		});

		on.turns$.next('first');
		on.turns$.next('second');
		expect(on.seen[0]?.history).toEqual(systemPrelude());
		expect(on.seen[1]?.history).toEqual(systemPrelude());
		on.stop();

		const off = openCycle({
			primeTurn0: false,
			context: { maxFeedbackTurns: 0, prompt: 'task' },
			prelude: () => systemPrelude(),
			appendUserFeedbackToHistory: false,
			trackAssistantHistory: false,
			runTurn: (_context, payload) =>
				payload === 'first'
					? of({ kind: 'historySync', messages: kept })
					: of({ kind: 'response', text: 'ok' }),
		});
		off.turns$.next('first');
		off.turns$.next('second');
		expect(off.seen[1]?.history).toEqual(kept);
		off.stop();
	});

	it('runs one more turn from an interrupted resume without a new user message', () => {
		const stored: readonly ChatCompletionMessage[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: 'partial' },
		];
		const cycle = openCycle({
			primeTurn0: true,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'task',
				toolCtx: { runId: 'run-1' },
			},
			prelude: () => [
				{ role: 'system', content: 'sys' },
				{ role: 'user', content: 'task' },
			],
			beforeStart: (hook) => {
				expect(
					hook.restore({
						history: [...stored],
						runId: 'run-1',
						interruptedContinue: { kind: 'resume' },
					}),
				).toEqual({ ok: true });
			},
		});
		expect(cycle.seen).toHaveLength(1);
		expect(cycle.seen[0]?.payload).toBeUndefined();
		expect(cycle.seen[0]?.history).toEqual(stored);
		cycle.stop();
	});

	it('refuses a restore value that is not { history } and restore(null) clears it', () => {
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				const stored: readonly ChatCompletionMessage[] = [
					{ role: 'system', content: 'FROZEN' },
				];
				expect(hook.restore({ history: 'nope' })).toEqual({
					ok: false,
					message:
						'Node state must be { history: ChatCompletionMessage[] }',
				});
				expect(hook.restore({ history: [...stored] })).toEqual({
					ok: true,
				});
				expect(
					hook.restore({
						history: [...stored],
						feedbackTurns: 9,
					}),
				).toMatchObject({ ok: false });
			},
		});

		expect(cycle.seen[0]?.history[0]).toEqual({
			role: 'system',
			content: 'FROZEN',
		});
		cycle.stop();

		const cleared = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				expect(
					hook.restore({
						history: [{ role: 'system', content: 'FROZEN' }],
					}),
				).toEqual({ ok: true });
				expect(hook.restore(null)).toEqual({ ok: true });
			},
		});
		expect(cleared.seen[0]?.history).toEqual(agentPrelude('original'));
		cleared.stop();
	});

	it('keeps resetSessionOnInput off Sub-Agent and on the session agents', () => {
		const field = {
			field: 'resetSessionOnInput',
			type: 'boolean',
			label: 'Reset session on input',
			default: false,
		};
		for (const node of [
			openAiLlmNode,
			fakeLlmNode,
			reviewNode,
			critiqueNode,
		]) {
			expect(node.uiSchema).toContainEqual(field);
			const instance = node.getInstance();
			expect(instance.state?.restore({ history: [] })).toEqual({
				ok: true,
			});
			expect(instance.state?.persist$).toBeDefined();
		}

		expect(subAgentNode.uiSchema.map((item) => item.field)).not.toContain(
			'resetSessionOnInput',
		);
		// Sub-Agent keeps no transcript: its only state is the usage log.
		const subAgentState = subAgentNode.getInstance().state;
		expect(subAgentState?.restore({ usage: [] })).toEqual({ ok: true });
		expect(subAgentState?.restore({ history: [] })).toMatchObject({
			ok: false,
		});
	});
});

describe('createLlmSessionCycle$ usage log', () => {
	const usageChunk = (
		inputTokens: number | null,
		outputTokens: number | null,
	) =>
		({
			kind: 'usage',
			provider: 'p',
			model: 'm',
			inputTokens,
			outputTokens,
		}) as const;
	const record = (
		inputTokens: number | null,
		outputTokens: number | null,
	) => ({
		provider: 'p',
		model: 'm',
		inputTokens,
		outputTokens,
	});

	it('persists usage as it arrives, before the turn commits', () => {
		const gate = new Subject<TurnChunk>();
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () => gate.asObservable(),
		});

		gate.next(usageChunk(7, 3));

		// No history has committed yet: the state carries an empty transcript.
		expect(cycle.persisted).toEqual([
			{ history: [], usage: [record(7, 3)] },
		]);
		cycle.stop();
	});

	it('keeps the usage of a turn that never completes', () => {
		const gate = new Subject<TurnChunk>();
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () => gate.asObservable(),
		});

		gate.next(usageChunk(1, 1));
		cycle.cycleSub.unsubscribe();

		expect(cycle.persisted).toHaveLength(1);
		cycle.persistSub.unsubscribe();
	});

	it('appends one record per completion and saves them with the committed history', () => {
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () =>
				of(usageChunk(10, 2), usageChunk(null, null), {
					kind: 'response' as const,
					text: 't0',
				}),
		});

		const last = cycle.persisted[cycle.persisted.length - 1];
		expect(last).toEqual({
			history: [
				{ role: 'system', content: 'sys' },
				{ role: 'user', content: 'original' },
				{ role: 'assistant', content: 't0' },
			],
			usage: [record(10, 2), record(null, null)],
		});
		cycle.stop();
	});

	it('restores the stored log and appends to it', () => {
		const gate = new Subject<TurnChunk>();
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'new' },
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () => gate.asObservable(),
			beforeStart: (hook) => {
				expect(
					hook.restore({
						history: [{ role: 'system', content: 'FROZEN' }],
						usage: [record(4, 4)],
					}),
				).toEqual({ ok: true });
			},
		});

		gate.next(usageChunk(5, 5));

		expect(cycle.persisted[0]).toEqual({
			history: [{ role: 'system', content: 'FROZEN' }],
			usage: [record(4, 4), record(5, 5)],
		});
		cycle.stop();
	});

	it('drops a malformed log and still restores the history', () => {
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'new' },
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				expect(
					hook.restore({
						history: [{ role: 'system', content: 'FROZEN' }],
						usage: [{ provider: 'p', model: 'm', inputTokens: -1 }],
					}),
				).toEqual({ ok: true });
			},
		});

		expect(cycle.seen[0]?.history[0]).toEqual({
			role: 'system',
			content: 'FROZEN',
		});
		expect(JSON.stringify(cycle.persisted)).not.toContain('"usage"');
		cycle.stop();
	});

	it('restore(null) clears the log', () => {
		const gate = new Subject<TurnChunk>();
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'new' },
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () => gate.asObservable(),
			beforeStart: (hook) => {
				hook.restore({
					history: [{ role: 'system', content: 'FROZEN' }],
					usage: [record(4, 4)],
				});
				hook.restore(null);
			},
		});

		gate.next(usageChunk(1, 2));

		expect(cycle.persisted[0]).toEqual({
			history: [],
			usage: [record(1, 2)],
		});
		cycle.stop();
	});

	it('treats a usage-only state as a fresh transcript and keeps the log', () => {
		const gate = new Subject<TurnChunk>();
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'new' },
			prelude: (context) => agentPrelude(context.prompt),
			runTurn: () => gate.asObservable(),
			beforeStart: (hook) => {
				expect(
					hook.restore({ history: [], usage: [record(4, 4)] }),
				).toEqual({ ok: true });
			},
		});

		expect(cycle.seen[0]?.history).toEqual(agentPrelude('new'));
		gate.next(usageChunk(1, 1));
		expect(cycle.persisted[0]).toEqual({
			history: [],
			usage: [record(4, 4), record(1, 1)],
		});
		cycle.stop();
	});

	it('resetSessionOnInput drops the transcript and folds the log to totals', () => {
		const cycle = openCycle({
			primeTurn0: true,
			context: {
				maxFeedbackTurns: 0,
				prompt: 'original',
				resetSessionOnInput: true,
			},
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				hook.restore({
					history: [{ role: 'system', content: 'FROZEN' }],
					usage: [record(4, 4), record(1, 1)],
				});
			},
		});

		cycle.turns$.next('   ');
		expect(cycle.persisted).toHaveLength(1);

		cycle.turns$.next('fresh input');

		expect(cycle.persisted).toContainEqual({
			history: agentPrelude('original'),
			usage: [{ ...record(5, 5), completions: 2 }],
		});
		cycle.stop();
	});

	it('resetSessionOnInput off keeps every record', () => {
		const cycle = openCycle({
			primeTurn0: true,
			context: { maxFeedbackTurns: 0, prompt: 'original' },
			prelude: (context) => agentPrelude(context.prompt),
			beforeStart: (hook) => {
				hook.restore({
					history: [{ role: 'system', content: 'FROZEN' }],
					usage: [record(4, 4), record(1, 1)],
				});
			},
		});

		cycle.turns$.next('fresh input');

		expect(JSON.stringify(cycle.persisted)).not.toContain('completions');
		cycle.stop();
	});
});
