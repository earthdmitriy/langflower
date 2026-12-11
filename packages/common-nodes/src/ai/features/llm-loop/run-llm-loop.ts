import type { HitlUploadedFile, ToolHandle } from '@langflower/node-sdk';
import {
	controlIssuer,
	isSteerControlContinue,
	isSteerControlPause,
	UNKNOWN_LLM_USAGE,
	type AgentActivityEvent,
	type AgentControlPayload,
	type LlmRecoveryNotice,
	type LlmRecoveryRetryReason,
	type LlmUsageRecord,
	type ToolLogFeedValue,
	type ToolLogStatus,
} from '@langflower/node-sdk/llm';
import {
	failedBashExit,
	isBuiltinToolId,
} from '@langflower/tools/create-project-harness';
import type { ToolHandlerContext } from '@langflower/tools/domain-tool-configs';
import type { PermissionAskRequest } from '@langflower/tools/permission';
import {
	EMPTY,
	catchError,
	concat,
	connectable,
	concatMap,
	defer,
	delay,
	expand,
	filter,
	finalize,
	from,
	fromEvent,
	map,
	merge,
	mergeMap,
	NEVER,
	of,
	race,
	ReplaySubject,
	scan,
	switchMap,
	take,
	takeUntil,
	tap,
	throwError,
	TimeoutError,
	timeout,
	type Observable,
} from 'rxjs';
import type {
	ChatCompletionMessage,
	ChatCompletionToolCall,
	ChatCompletionToolDefinition,
	CreateChatCompletionStream,
} from '../chat-completion-stream.js';
import {
	findToolHandle,
	invokePreparedInventoryTool,
	prepareInventoryTool,
	toChatToolDefinitions,
} from './inventory-tool-round.js';
import { prepareChatCompletion } from '../openai/prepare-chat-completion.js';
import type { LlmCompactionConfig } from '../openai/normalize-compaction-params.js';
import type { ReasoningEffortValue } from '../openai/normalize-reasoning-effort.js';
import {
	compactMessagesWithSummary,
	estimateRequestTokens,
	resolveForceTargetTokens,
} from '../openai/llm-context-compaction.js';
import {
	applyHandover,
	HANDOVER_TOOL_ID,
	narrowToHandover,
	type LlmHandoverConfig,
} from './handover.js';
import { classifyLlmFailure } from './classify-llm-failure.js';
import { autokickBackoffMs, autokickPenalties } from './autokick-recovery.js';
import { reduceLlmLoop } from './llm-loop-reducer.js';
import {
	initialLlmLoopState,
	type LlmFailure,
	type LlmLoopState,
	type LlmRecoveryPolicy,
} from './llm-loop-types.js';
import {
	observeProviderStream,
	type ProviderStreamFact,
} from './operators/observe-provider-stream.js';
import { normalizeToolResult } from './operators/normalize-tool-result.js';

/** One `toolLog` line. `callId` + `status` mark a line about one tool call. */
export type ToolLogChunk = {
	readonly kind: 'toolLog';
	readonly text: string;
	/** Staged uploads for this completed call. Absent on request lines. */
	readonly files?: readonly HitlUploadedFile[];
	readonly callId?: string;
	readonly status?: ToolLogStatus;
	/** Structured call facts for a Foreman; not part of the port value. */
	readonly call?: ToolLogCall;
};

type ToolLogCall = {
	readonly name: string;
	readonly args?: string;
	readonly chars?: number;
	readonly failed?: string;
};

/** Identity of the Foreman wired to this agent. */
export type ForemanIdentity = {
	readonly nodeId: string;
	readonly title: string;
};

export type SharedLlmLoopChunk =
	| { readonly kind: 'reasoning'; readonly text: string }
	| { readonly kind: 'draftResponse'; readonly text: string }
	| ToolLogChunk
	| ({ readonly kind: 'recoveryNotice' } & LlmRecoveryNotice)
	| ({ readonly kind: 'usage' } & LlmUsageRecord)
	| {
			readonly kind: 'historySync';
			readonly messages: readonly ChatCompletionMessage[];
	  }
	/** What a Foreman sees besides tool lines; no port of its own. */
	| { readonly kind: 'agentActivity'; readonly event: AgentActivityEvent };

/**
 * Port value for one toolLog chunk. A line about one call is an entry; a
 * call-less line is its text, with staged files beside it when present.
 */
export const toolLogPortValue = (
	chunk: Omit<ToolLogChunk, 'kind'>,
): ToolLogFeedValue => {
	const files =
		chunk.files === undefined || chunk.files.length === 0
			? undefined
			: chunk.files;

	if (chunk.callId !== undefined && chunk.status !== undefined) {
		return {
			callId: chunk.callId,
			status: chunk.status,
			text: chunk.text,
			...(files !== undefined ? { files } : {}),
		};
	}

	return files === undefined ? chunk.text : { text: chunk.text, files };
};

const activity = <Chunk>(event: AgentActivityEvent): LlmLoopPacket<Chunk> =>
	emit<Chunk>({ kind: 'agentActivity', event });

const PAUSED_TEXT = 'Paused. Send Steer feedback or Resume to continue.';

/**
 * Lines that announce a pause. A Foreman pause also emits a suspended
 * notice, which opens the operator's Steer tab (no port signal carries it).
 */
const pauseAnnouncementPackets = <Chunk>(
	by: string | undefined,
	options: LoopOptions<Chunk>,
): readonly LlmLoopPacket<Chunk>[] => {
	const foreman =
		by !== undefined && options.foreman?.nodeId === by
			? options.foreman
			: undefined;

	return [
		emit<Chunk>({ kind: 'toolLog', text: PAUSED_TEXT }),
		...(foreman === undefined
			? []
			: [
					emit<Chunk>({
						kind: 'recoveryNotice',
						code: 'suspended',
						text: `Paused by ${foreman.title}. Its instructions follow; Send or Continue to act first.`,
						pausedBy: foreman,
					}),
				]),
		activity<Chunk>({
			kind: 'status',
			phase: 'paused',
			...(by !== undefined ? { pausedBy: by } : {}),
		}),
	];
};

/**
 * Wait in `paused` for Steer or Resume. Listens before it announces the
 * pause: a Foreman reacts to the announcement, and a command it sends at
 * once must not be missed (its stream does not replay).
 */
const pausedPackets = <Chunk>(
	paused: LlmLoopState,
	by: string | undefined,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> => {
	const control$ = unhandledControl(options, paused);
	return control$ === undefined
		? from([
				...pauseAnnouncementPackets(by, options),
				transition<Chunk>(paused),
			])
		: merge(
				control$.pipe(
					filter((control) =>
						isSteerControlContinue(control.payload),
					),
					take(1),
					switchMap((control) =>
						steerPackets(paused, control, options),
					),
				),
				from(pauseAnnouncementPackets<Chunk>(by, options)),
			);
};

const pausePackets = <Chunk>(
	state: LlmLoopState,
	pause: NumberedControl,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> => {
	const by = controlIssuer(pause.payload);
	return pausedPackets(
		reduceLlmLoop(state, {
			type: 'stream.paused',
			seq: pause.seq,
			...(by !== undefined ? { by } : {}),
		}),
		by,
		options,
	);
};

/** Steer text as the model sees it: a Foreman's carries its name. */
const steerText = <Chunk>(
	payload: AgentControlPayload,
	options: LoopOptions<Chunk>,
): string => {
	const text = payload.kind === 'steer' ? payload.text.trim() : '';
	const by = controlIssuer(payload);
	if (text.length === 0 || by === undefined) {
		return text;
	}

	const title = options.foreman?.nodeId === by ? options.foreman.title : by;
	return `[Foreman ${title}] ${text}`;
};

/** Continue after a pause: the steer turn (if any), then back to work. */
const steerPackets = <Chunk>(
	state: LlmLoopState,
	control: NumberedControl,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> => {
	const payload = control.payload;
	const text = steerText(payload, options);
	const files = payload.kind === 'steer' ? (payload.files ?? []) : [];

	return from([
		...(text.length > 0
			? [activity<Chunk>({ kind: 'input', source: 'steer', text })]
			: []),
		activity<Chunk>({ kind: 'status', phase: 'working' }),
		transition<Chunk>(
			reduceLlmLoop(state, {
				type: 'steer.received',
				seq: control.seq,
				...(text.length > 0 ? { text } : {}),
				...(files.length > 0 ? { files } : {}),
			}),
		),
	]);
};

/**
 * A verdict on a held answer: the Foreman's `accept`, or the operator's
 * Continue (accept); any `steer` (reject). A Foreman's `resume` and any
 * pause are not verdicts.
 */
const isVerdict = (payload: AgentControlPayload): boolean =>
	payload.kind === 'accept' ||
	payload.kind === 'steer' ||
	(payload.kind === 'resume' && controlIssuer(payload) === undefined);

/**
 * Hold a final answer until it is accepted (foreman epic, answer
 * acceptance). Accept emits the policy's chunks and completes the round;
 * reject keeps the answer as the assistant message and continues the turn.
 */
const holdAnswerPackets = <Chunk>(
	state: LlmLoopState,
	answer: string,
	accepted: readonly Chunk[],
	foreman: ForemanIdentity,
	control$: Observable<NumberedControl>,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> =>
	// Listen before announcing, as in `pausedPackets`; the answer goes last
	// because that is what a Foreman reacts to.
	merge(
		control$.pipe(
			filter((control) => isVerdict(control.payload)),
			take(1),
			switchMap(({ seq, payload: verdict }) => {
				if (verdict.kind !== 'steer') {
					return concat(
						from(accepted).pipe(map((chunk) => emit<Chunk>(chunk))),
						of(
							transition<Chunk>(
								reduceLlmLoop(state, {
									type: 'round.completed',
								}),
							),
						),
					);
				}

				const text = steerText(verdict, options);
				const files = verdict.files ?? [];
				return from([
					activity<Chunk>({ kind: 'input', source: 'steer', text }),
					activity<Chunk>({ kind: 'status', phase: 'working' }),
					transition<Chunk>(
						reduceLlmLoop(state, {
							type: 'answer.rejected',
							answer,
							text,
							seq,
							...(files.length > 0 ? { files } : {}),
						}),
					),
				]);
			}),
		),
		from([
			emit<Chunk>({
				kind: 'recoveryNotice',
				code: 'suspended',
				text: `Waiting for ${foreman.title} to accept the answer. Continue accepts it; Send rejects it with your correction.`,
				pausedBy: foreman,
			}),
			activity<Chunk>({
				kind: 'status',
				phase: 'awaiting-accept',
				pausedBy: foreman.nodeId,
			}),
			activity<Chunk>({ kind: 'response', text: answer }),
		]),
	);

const formatArgumentSize = (chars: number): string =>
	chars < 1024 ? `${chars} chars` : `${(chars / 1024).toFixed(1)} KB`;

/** `⋯ write — generating arguments (14.2 KB, 55 s)`. */
const generatingText = (
	name: string,
	progress?: { readonly chars: number; readonly elapsedMs: number },
): string =>
	progress === undefined
		? `⋯ ${name} — generating arguments`
		: `⋯ ${name} — generating arguments (${formatArgumentSize(progress.chars)}, ${Math.round(progress.elapsedMs / 1000)} s)`;

type LlmCompletionDecision<Chunk> =
	| {
			readonly kind: 'complete';
			readonly chunks: readonly Chunk[];
			/**
			 * Set when this completion is the agent's final answer. With a
			 * Foreman attached the loop holds it until it is accepted.
			 */
			readonly answer?: string;
	  }
	| {
			readonly kind: 'run-tools';
			readonly calls: readonly ChatCompletionToolCall[];
	  }
	| {
			readonly kind: 'continue';
			readonly messages: readonly ChatCompletionMessage[];
			readonly chunks: readonly Chunk[];
	  }
	| { readonly kind: 'fail'; readonly failure: LlmFailure };

export type LlmLoopPolicy<Chunk> = {
	readonly decideCompletion: (input: {
		readonly state: LlmLoopState;
		readonly text: string;
		readonly toolCalls: readonly ChatCompletionToolCall[];
	}) => LlmCompletionDecision<Chunk>;
	/**
	 * Asked when a tool round is done, before the model is called again. A
	 * decision ends or redirects the turn; `undefined` goes on as usual.
	 */
	readonly decideAfterTools?: (
		state: LlmLoopState,
	) => Promise<LlmCompletionDecision<Chunk> | undefined>;
	readonly toolNotAllowedText?: (toolName: string) => string;
	readonly maxIterationsFailure: (
		maxIterations: number,
	) => LlmCompletionDecision<Chunk>;
};

export type RunLlmLoopOptions<Chunk> = {
	readonly factory: CreateChatCompletionStream;
	readonly providerId: string;
	readonly model: string;
	readonly messages: readonly ChatCompletionMessage[];
	readonly chatTools: readonly ChatCompletionToolDefinition[];
	readonly inventoryTools: readonly ToolHandle[];
	readonly getTools?: () => readonly ToolHandle[];
	readonly toolCtx?: ToolHandlerContext;
	readonly maxIterations: number;
	readonly compaction: LlmCompactionConfig;
	readonly recovery: LlmRecoveryPolicy;
	readonly reasoningEffort?: ReasoningEffortValue;
	readonly policy: LlmLoopPolicy<Chunk>;
	/**
	 * When set, maxIterations exhaustion asks HITL continue instead of
	 * immediately applying {@link LlmLoopPolicy.maxIterationsFailure}.
	 */
	readonly requestPermission?: (
		request: PermissionAskRequest,
	) => Promise<'allow' | 'deny'>;
	/** Operator Pause / Steer merged with the Foreman's commands. */
	readonly steerControl$?: Observable<AgentControlPayload>;
	/** Set when a Foreman is wired: pauses are attributed, answers held. */
	readonly foreman?: ForemanIdentity;
	/**
	 * Context handover (epic 53). The loop applies a `handover` call itself,
	 * and only while the tool is in the live inventory.
	 */
	readonly handover?: LlmHandoverConfig;
};

/** One operator or Foreman command, numbered in arrival order per loop run. */
type NumberedControl = {
	readonly seq: number;
	readonly payload: AgentControlPayload;
};

/** Loop options with the run's latched, numbered command stream. */
type LoopOptions<Chunk> = RunLlmLoopOptions<Chunk> & {
	readonly control$?: Observable<NumberedControl>;
};

/**
 * Commands this state has not acted on yet. The stream replays every
 * command of the run, so one sent while nobody listened (a tool was
 * running) reaches the next wait; one already handled does not.
 */
const unhandledControl = <Chunk>(
	options: LoopOptions<Chunk>,
	state: LlmLoopState,
): Observable<NumberedControl> | undefined =>
	options.control$?.pipe(filter((control) => control.seq > state.controlSeq));

const inventoryChatName = (handle: ToolHandle): string =>
	handle.toolId.length > 0 ? handle.toolId : handle.name;

const resolveGetTools = <Chunk>(
	options: LoopOptions<Chunk>,
): (() => readonly ToolHandle[]) | undefined => options.getTools;

const resolveInventoryTools = <Chunk>(
	options: LoopOptions<Chunk>,
): readonly ToolHandle[] => {
	const getTools = resolveGetTools(options);
	return getTools === undefined ? options.inventoryTools : getTools();
};

/**
 * Rebuild provider `tools` from live inventory. Keep extras (Review
 * accept/feedback) in their original positions; drop removed inventory ids;
 * append brand-new ids.
 */
const resolveChatTools = <Chunk>(
	options: LoopOptions<Chunk>,
): readonly ChatCompletionToolDefinition[] => {
	if (resolveGetTools(options) === undefined) {
		return options.chatTools;
	}

	const liveDefs = toChatToolDefinitions(resolveInventoryTools(options));
	const originalInventoryNames = new Set(
		options.inventoryTools.map(inventoryChatName),
	);
	const extraNames = new Set(
		options.chatTools
			.filter((tool) => !originalInventoryNames.has(tool.function.name))
			.map((tool) => tool.function.name),
	);
	const liveByName = new Map(
		liveDefs.map((def) => [def.function.name, def] as const),
	);
	const merged: ChatCompletionToolDefinition[] = [];
	const usedLive = new Set<string>();

	for (const tool of options.chatTools) {
		const name = tool.function.name;
		if (!originalInventoryNames.has(name)) {
			merged.push(tool);
			continue;
		}

		const liveDef = liveByName.get(name);
		if (liveDef !== undefined) {
			merged.push(liveDef);
			usedLive.add(name);
		}
	}

	for (const def of liveDefs) {
		const name = def.function.name;
		if (!usedLive.has(name) && !extraNames.has(name)) {
			merged.push(def);
		}
	}

	return merged;
};

type LlmLoopPacket<Chunk> =
	| { readonly kind: 'emit'; readonly chunk: Chunk | SharedLlmLoopChunk }
	| { readonly kind: 'transition'; readonly state: LlmLoopState };

const emit = <Chunk>(
	chunk: Chunk | SharedLlmLoopChunk,
): LlmLoopPacket<Chunk> => ({ kind: 'emit', chunk });

const transition = <Chunk>(state: LlmLoopState): LlmLoopPacket<Chunk> => ({
	kind: 'transition',
	state,
});

const failureText = (failure: LlmFailure): string => {
	const status =
		failure.status === undefined ? '' : ` HTTP ${failure.status}`;
	return `Provider failure${status}: ${failure.message}`;
};

const joinsAutokickWait = (
	kind: LlmFailure['kind'],
): kind is 'rate-limit' | 'provider-unavailable' | 'network' =>
	kind === 'rate-limit' ||
	kind === 'provider-unavailable' ||
	kind === 'network';

const retryReasonFromFailure = (
	kind: LlmFailure['kind'],
): LlmRecoveryRetryReason | undefined =>
	joinsAutokickWait(kind) ? kind : undefined;

const isIncompleteToolCallJson = (
	calls: readonly ChatCompletionToolCall[],
): boolean => {
	for (const call of calls) {
		const args = call.arguments.trim();
		if (args.length === 0) {
			return true;
		}

		try {
			JSON.parse(args);
		} catch {
			return true;
		}
	}

	return false;
};

const isOutputTruncation = (fact: {
	readonly finishReason?: string;
	readonly toolCalls?: readonly ChatCompletionToolCall[];
}): boolean => {
	if (fact.finishReason === 'length') {
		return true;
	}

	const calls = fact.toolCalls ?? [];
	return calls.length > 0 && isIncompleteToolCallJson(calls);
};

const canScheduleAutokick = (
	state: LlmLoopState,
	recovery: LlmRecoveryPolicy,
): boolean =>
	recovery.autokickOnIdle &&
	(recovery.maxAutokickAttempts === 0 ||
		state.autokickAttempts < recovery.maxAutokickAttempts);

const autokickPackets = <Chunk>(
	state: LlmLoopState,
	options: LoopOptions<Chunk>,
	args: {
		readonly retryDetail: string;
		readonly suspendedText: string;
		readonly reason: LlmRecoveryRetryReason;
		readonly retryAfterMs?: number;
		readonly kickUserMessage?: string;
	},
): Observable<LlmLoopPacket<Chunk>> => {
	if (!canScheduleAutokick(state, options.recovery)) {
		return concat(
			of(
				emit<Chunk>({
					kind: 'recoveryNotice',
					code: 'suspended',
					text: args.suspendedText,
				}),
			),
			of(transition<Chunk>(state)),
		);
	}
	const attempt = state.autokickAttempts + 1;
	const backoffMs =
		args.reason === 'dead-loop'
			? options.recovery.retryBaseDelayMs
			: Math.max(
					autokickBackoffMs(
						attempt,
						options.recovery.autokickBackoffMs,
						options.recovery.autokickMaxBackoffMs,
					),
					args.retryAfterMs ?? 0,
				);
	const nowMs = Date.now();
	const interrupt$ = (unhandledControl(options, state) ?? NEVER).pipe(
		filter(
			(control) =>
				isSteerControlPause(control.payload) ||
				control.payload.kind === 'steer',
		),
		take(1),
		map((control) => ({ kind: 'interrupt' as const, control })),
	);
	return concat(
		of(
			emit<Chunk>({
				kind: 'recoveryNotice',
				code: 'retry',
				text: `⚠ ${args.retryDetail}. Retrying ${attempt} in ${backoffMs}ms.`,
				attempt,
				reason: args.reason,
				backoffMs,
				nextAttemptAt: nowMs + backoffMs,
				...(state.lastAutokickAt !== undefined
					? { lastAttemptAt: state.lastAutokickAt }
					: {}),
			}),
		),
		race(
			of({ kind: 'elapsed' as const }).pipe(delay(backoffMs)),
			interrupt$,
		).pipe(
			switchMap((event) => {
				if (event.kind === 'interrupt') {
					return isSteerControlPause(event.control.payload)
						? pausePackets(state, event.control, options)
						: steerPackets(state, event.control, options);
				}
				return of(
					transition<Chunk>(
						reduceLlmLoop(state, {
							type: 'autokick.scheduled',
							atMs: Date.now(),
							...(args.kickUserMessage !== undefined
								? { kickUserMessage: args.kickUserMessage }
								: {}),
						}),
					),
				);
			}),
		),
	);
};

const recoveryPackets = <Chunk>(
	state: LlmLoopState,
	failure: LlmFailure,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> => {
	if (!failure.recoverable) {
		return concat(
			of(
				emit<Chunk>({
					kind: 'toolLog',
					text: `⚠ ${failureText(failure)}`,
				}),
			),
			of(
				transition<Chunk>(
					reduceLlmLoop(state, {
						type: 'failure.fatal',
						failure,
					}),
				),
			),
		);
	}

	// Structural history/compaction protocol failures will not heal on retry.
	if (failure.kind === 'protocol') {
		return concat(
			of(
				emit<Chunk>({
					kind: 'recoveryNotice',
					code: 'suspended',
					text: `⚠ ${failureText(failure)}. Paused for Steer or Resume.`,
				}),
			),
			of(
				transition<Chunk>(
					reduceLlmLoop(state, {
						type: 'provider.failed',
						failure,
					}),
				),
			),
		);
	}

	if (state.transientAttempts < options.recovery.maxTransientRetries) {
		const attempt = state.transientAttempts + 1;
		const delayMs =
			failure.retryAfterMs ??
			options.recovery.retryBaseDelayMs * 2 ** (attempt - 1);
		const next = reduceLlmLoop(state, { type: 'retry.scheduled' });
		const reason = retryReasonFromFailure(failure.kind);

		return concat(
			of(
				emit<Chunk>({
					kind: 'recoveryNotice',
					code: 'retry',
					text: `⚠ ${failureText(failure)}. Retrying ${attempt}/${options.recovery.maxTransientRetries} in ${delayMs}ms.`,
					attempt,
					backoffMs: delayMs,
					nextAttemptAt: Date.now() + delayMs,
					...(reason !== undefined ? { reason } : {}),
					...(state.lastAutokickAt !== undefined
						? { lastAttemptAt: state.lastAutokickAt }
						: {}),
				}),
			),
			of(transition<Chunk>(next)).pipe(delay(delayMs)),
		);
	}

	if (
		joinsAutokickWait(failure.kind) &&
		canScheduleAutokick(state, options.recovery)
	) {
		return autokickPackets(state, options, {
			retryDetail: failureText(failure),
			suspendedText: `⚠ ${failureText(failure)}. Retry budget exhausted; paused for Steer or Resume.`,
			reason: failure.kind,
			...(failure.retryAfterMs !== undefined
				? { retryAfterMs: failure.retryAfterMs }
				: {}),
		});
	}

	return concat(
		of(
			emit<Chunk>({
				kind: 'recoveryNotice',
				code: 'suspended',
				text: `⚠ ${failureText(failure)}. Retry budget exhausted; paused for Steer or Resume.`,
			}),
		),
		of(
			transition<Chunk>(
				reduceLlmLoop(state, {
					type: 'provider.failed',
					failure,
				}),
			),
		),
	);
};

const truncationRecoveryPackets = <Chunk>(
	state: LlmLoopState,
	options: LoopOptions<Chunk>,
	detail: string,
): Observable<LlmLoopPacket<Chunk>> => {
	const failure: LlmFailure = {
		kind: 'output-truncated',
		message: detail,
		recoverable: true,
	};
	const notice = emit<Chunk>({
		kind: 'recoveryNotice',
		code: 'retry',
		text: `⚠ ${detail}`,
	});

	if (
		options.compaction.contextSize > 0 &&
		state.transientAttempts < options.recovery.maxTransientRetries
	) {
		const attempt = state.transientAttempts + 1;
		const chatTools = resolveChatTools(options);
		const targetTokens = resolveForceTargetTokens(
			options.compaction,
			estimateRequestTokens(state.roundCheckpoint, chatTools),
		);

		return defer(() =>
			compactMessagesWithSummary({
				factory: options.factory,
				providerId: options.providerId,
				model: options.model,
				messages: state.roundCheckpoint,
				tools: chatTools,
				targetTokens,
			}),
		).pipe(
			catchError((error) =>
				of({
					ok: false as const,
					message: classifyLlmFailure(error).message,
				}),
			),
			mergeMap((compacted) => {
				if (!compacted.ok) {
					const message = `${detail} Compaction failed: ${compacted.message}`;
					// The protected prefix already exceeds the budget. Another
					// generation cannot shrink it, so this is not a transient
					// truncation retry.
					const structural = compacted.message.startsWith(
						'Cannot compact history:',
					);
					const failed: LlmFailure = structural
						? { kind: 'protocol', message, recoverable: true }
						: { ...failure, message };
					const recovered = recoveryPackets(state, failed, options);

					return structural
						? recovered
						: concat(of(notice), recovered);
				}

				const next: LlmLoopState = {
					...state,
					phase: 'prepare',
					committedMessages: [...compacted.messages],
					roundCheckpoint: [...compacted.messages],
					iteration: state.iteration,
					transientAttempts: attempt,
					partial: { reasoning: '', draft: '' },
					pendingToolCalls: [],
					suspendedBy: undefined,
					failure: undefined,
				};

				return concat(
					of(notice),
					from([
						emit<Chunk>({
							kind: 'toolLog',
							text:
								`Compacted history after output truncation ` +
								`(retry ${attempt}/${options.recovery.maxTransientRetries}): ` +
								`~${compacted.beforeTokens} → ~${compacted.afterTokens} approx tokens`,
						}),
						emit<Chunk>({
							kind: 'historySync',
							messages: [...compacted.messages],
						}),
						transition<Chunk>(next),
					]),
				);
			}),
		);
	}

	return recoveryPackets(state, failure, options);
};

type StartedToolCall = { readonly callId: string; readonly name: string };

type ProviderFrame = {
	readonly state: LlmLoopState;
	readonly fact?: ProviderStreamFact;
	/** Calls announced in this attempt; closed when the attempt ends without running them. */
	readonly startedCalls: readonly StartedToolCall[];
};

/** Why an attempt ends without running its announced calls, if it does. */
const notRunReason = (fact: ProviderStreamFact): string | undefined => {
	switch (fact.kind) {
		case 'provider.paused':
			return 'paused';
		case 'provider.idle':
			return 'provider stream idle';
		case 'provider.dead-loop':
			return 'repetition loop';
		case 'provider.failed':
			return 'provider error';
		case 'provider.done':
			return isOutputTruncation(fact) ? 'output truncated' : undefined;
		default:
			return undefined;
	}
};

/** Close each announced call's `generating` line when it will not run. */
const closeStartedCallPackets = <Chunk>(
	frame: ProviderFrame,
): readonly LlmLoopPacket<Chunk>[] => {
	const reason =
		frame.fact === undefined ? undefined : notRunReason(frame.fact);
	return reason === undefined
		? []
		: frame.startedCalls.map((call) =>
				emit<Chunk>({
					kind: 'toolLog',
					callId: call.callId,
					status: 'done',
					text: `⋯ ${call.name} — not run (${reason})`,
					call: { name: call.name, failed: 'not run' },
				}),
			);
};

const providerFactAction = (
	fact: ProviderStreamFact,
): Parameters<typeof reduceLlmLoop>[1] | undefined => {
	switch (fact.kind) {
		case 'provider.reasoning':
			return { type: 'stream.reasoning', text: fact.text };
		case 'provider.draft':
			return { type: 'stream.draft', text: fact.text };
		case 'provider.toolCallStarted':
		case 'provider.toolCallProgress':
			return undefined;
		case 'provider.done':
			if (isOutputTruncation(fact)) {
				return undefined;
			}
			// Policy (`run-tools`) owns the sole assistant+tool_calls commit.
			// Scan must not append here — a double stream.done leaves an orphan
			// incomplete block that breaks later compaction.
			if ((fact.toolCalls?.length ?? 0) > 0) {
				return undefined;
			}
			return {
				type: 'stream.done',
				text: fact.text,
			};
		case 'provider.paused':
			return {
				type: 'stream.paused',
				seq: fact.seq,
				...(fact.by !== undefined ? { by: fact.by } : {}),
			};
		case 'provider.idle':
			return { type: 'stream.idle', idleMs: fact.idleMs };
		case 'provider.dead-loop':
			return {
				type: 'stream.dead-loop',
				channel: fact.channel,
				reason: fact.reason,
			};
		case 'provider.failed':
			return undefined;
	}
};

const providerFactPackets = <Chunk>(
	frame: ProviderFrame,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> =>
	concat(
		from(closeStartedCallPackets<Chunk>(frame)),
		providerFactBodyPackets(frame, options),
	);

const providerFactBodyPackets = <Chunk>(
	frame: ProviderFrame,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> => {
	const fact = frame.fact;
	if (fact === undefined) {
		return EMPTY;
	}

	switch (fact.kind) {
		case 'provider.toolCallStarted':
			return of(
				emit<Chunk>({
					kind: 'toolLog',
					callId: fact.callId,
					status: 'generating',
					text: generatingText(fact.name),
					call: { name: fact.name, chars: 0 },
				}),
			);
		case 'provider.toolCallProgress':
			return of(
				emit<Chunk>({
					kind: 'toolLog',
					callId: fact.callId,
					status: 'generating',
					text: generatingText(fact.name, fact),
					call: { name: fact.name, chars: fact.chars },
				}),
			);
		case 'provider.reasoning':
			return of(
				emit<Chunk>({
					kind: 'reasoning',
					text: fact.text,
				}),
			);
		case 'provider.draft':
			return of(
				emit<Chunk>({
					kind: 'draftResponse',
					text: fact.text,
				}),
			);
		case 'provider.paused':
			return pausedPackets(frame.state, fact.by, options);
		case 'provider.idle': {
			const failure: LlmFailure = {
				kind: 'stream-idle',
				message: `Provider stream emitted no chunks for ${fact.idleMs}ms.`,
				recoverable: true,
			};
			const hasPartial =
				frame.state.partial.reasoning.length > 0 ||
				frame.state.partial.draft.length > 0;
			const suspendedText = hasPartial
				? `⚠ ${failure.message} Paused to avoid repeating partial work.`
				: `⚠ ${failure.message}. Retry budget exhausted; paused for Steer or Resume.`;

			if (options.recovery.autokickOnIdle) {
				return autokickPackets(frame.state, options, {
					retryDetail: failure.message,
					suspendedText,
					reason: 'idle',
					kickUserMessage: options.recovery.autokickUserMessage,
				});
			}

			return hasPartial
				? concat(
						of(
							emit<Chunk>({
								kind: 'recoveryNotice',
								code: 'suspended',
								text: suspendedText,
							}),
						),
						of(transition<Chunk>(frame.state)),
					)
				: recoveryPackets(frame.state, failure, options);
		}
		case 'provider.dead-loop':
			return autokickPackets(frame.state, options, {
				retryDetail: 'Provider output entered a repetition loop',
				suspendedText:
					'⚠ Provider output entered a repetition loop. Paused to avoid repeating partial work.',
				reason: 'dead-loop',
				kickUserMessage: options.recovery.autokickUserMessage,
			});
		case 'provider.failed':
			return recoveryPackets(frame.state, fact.failure, options);
		case 'provider.done':
			// Every completion is billed, including a truncated one.
			return concat(
				of(usagePacket<Chunk>(fact, options)),
				completionPackets(frame, fact, options),
			);
	}
};

const usagePacket = <Chunk>(
	fact: Extract<ProviderStreamFact, { readonly kind: 'provider.done' }>,
	options: LoopOptions<Chunk>,
): LlmLoopPacket<Chunk> =>
	emit<Chunk>({
		kind: 'usage',
		provider: options.providerId,
		model: options.model,
		...(fact.usage ?? UNKNOWN_LLM_USAGE),
	});

const completionPackets = <Chunk>(
	frame: ProviderFrame,
	fact: Extract<ProviderStreamFact, { readonly kind: 'provider.done' }>,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> => {
	if (isOutputTruncation(fact)) {
		const incomplete =
			(fact.toolCalls?.length ?? 0) > 0 &&
			isIncompleteToolCallJson(fact.toolCalls ?? []);
		const reason =
			fact.finishReason === 'length'
				? 'Provider finished with finish_reason=length (output truncated).'
				: 'Provider finished with incomplete tool-call JSON (output truncated).';
		const detail = incomplete
			? `${reason} Incomplete tool arguments will not be executed.`
			: reason;
		return truncationRecoveryPackets(frame.state, options, detail);
	}

	const calls = narrowToHandover(
		fact.toolCalls ?? [],
		handoverAvailable(options),
	);
	const decision = options.policy.decideCompletion({
		state: frame.state,
		text: fact.text.length > 0 ? fact.text : frame.state.partial.draft,
		toolCalls: calls,
	});
	return concat(
		from(unrunCallPackets<Chunk>(frame.startedCalls, decision)),
		decisionPackets(frame.state, decision, options),
	);
};

const toolLogCallId = (chunk: unknown): string | undefined => {
	if (typeof chunk !== 'object' || chunk === null) {
		return undefined;
	}
	const record = chunk as {
		readonly kind?: unknown;
		readonly callId?: unknown;
	};
	return record.kind === 'toolLog' && typeof record.callId === 'string'
		? record.callId
		: undefined;
};

/**
 * Close announced calls the decision will not run: calls the policy dropped
 * or answered itself without a line of its own. A call counts as run when
 * its id or its name is among the calls to run (a provider may send the id
 * after the name).
 */
const unrunCallPackets = <Chunk>(
	startedCalls: readonly StartedToolCall[],
	decision: LlmCompletionDecision<Chunk>,
): readonly LlmLoopPacket<Chunk>[] => {
	const runCalls = decision.kind === 'run-tools' ? decision.calls : [];
	const loggedIds =
		decision.kind === 'complete' || decision.kind === 'continue'
			? decision.chunks.flatMap((chunk) => toolLogCallId(chunk) ?? [])
			: [];
	const settled = (call: StartedToolCall): boolean =>
		loggedIds.includes(call.callId) ||
		runCalls.some(
			(runCall) =>
				runCall.id === call.callId || runCall.name === call.name,
		);

	return startedCalls
		.filter((call) => !settled(call))
		.map((call) =>
			emit<Chunk>({
				kind: 'toolLog',
				callId: call.callId,
				status: 'done',
				text: `⋯ ${call.name} — not run`,
				call: { name: call.name, failed: 'not run' },
			}),
		);
};

const decisionPackets = <Chunk>(
	state: LlmLoopState,
	decision: LlmCompletionDecision<Chunk>,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> => {
	switch (decision.kind) {
		case 'complete': {
			const verdict$ = unhandledControl(options, state);
			if (
				decision.answer !== undefined &&
				options.foreman !== undefined &&
				verdict$ !== undefined
			) {
				return holdAnswerPackets(
					state,
					decision.answer,
					decision.chunks,
					options.foreman,
					verdict$,
					options,
				);
			}

			return concat(
				from(decision.chunks).pipe(map((chunk) => emit<Chunk>(chunk))),
				of(
					transition<Chunk>(
						reduceLlmLoop(state, {
							type: 'round.completed',
						}),
					),
				),
			);
		}
		case 'run-tools':
			return of(
				transition<Chunk>(
					reduceLlmLoop(state, {
						type: 'stream.done',
						text: state.partial.draft,
						toolCalls: decision.calls,
					}),
				),
			);
		case 'continue': {
			const next: LlmLoopState = {
				...state,
				phase: 'prepare',
				committedMessages: [...decision.messages],
				roundCheckpoint: [...decision.messages],
				iteration: state.iteration + 1,
				transientAttempts: 0,
				partial: { reasoning: '', draft: '' },
				pendingToolCalls: [],
			};
			return concat(
				from(decision.chunks).pipe(map((chunk) => emit<Chunk>(chunk))),
				of(transition<Chunk>(next)),
			);
		}
		case 'fail':
			return concat(
				of(
					emit<Chunk>({
						kind: 'toolLog',
						text: `⚠ ${decision.failure.message}`,
					}),
				),
				of(
					transition<Chunk>(
						reduceLlmLoop(state, {
							type: 'failure.fatal',
							failure: decision.failure,
						}),
					),
				),
			);
	}
};

const prepareAndStream = <Chunk>(
	state: LlmLoopState,
	options: LoopOptions<Chunk>,
	cancel$: Observable<void>,
	cancelSignal: AbortSignal,
): Observable<LlmLoopPacket<Chunk>> => {
	if (options.maxIterations > 0 && state.iteration >= options.maxIterations) {
		const ask = options.requestPermission;
		if (ask === undefined) {
			return decisionPackets(
				state,
				options.policy.maxIterationsFailure(options.maxIterations),
				options,
			);
		}

		const waitingText =
			`Tool-loop reached ${options.maxIterations} iterations ` +
			'(maxIterations). Allow to continue for another budget, ' +
			'or Deny to stop.';

		return concat(
			of(emit<Chunk>({ kind: 'toolLog', text: waitingText })),
			from(
				ask({
					toolId: 'agent.maxIterations',
					detail: String(options.maxIterations),
					summary:
						`Tool-loop reached ${options.maxIterations} ` +
						'iterations. Allow to continue?',
				}),
			).pipe(
				switchMap((decision) => {
					if (decision === 'allow') {
						return prepareAndStream(
							{ ...state, iteration: 0 },
							options,
							cancel$,
							cancelSignal,
						);
					}

					return decisionPackets(
						state,
						options.policy.maxIterationsFailure(
							options.maxIterations,
						),
						options,
					);
				}),
			),
		);
	}

	return defer(() => {
		const attempt = new AbortController();
		const handleCancel = (): void => attempt.abort();
		cancelSignal.addEventListener('abort', handleCancel, { once: true });

		const penalties =
			state.autokickKickAttempts > 0
				? autokickPenalties(
						state.autokickKickAttempts,
						options.recovery.autokickPenaltyDelta,
					)
				: undefined;
		// Deferred: a pause already latched wins the race below before the
		// provider is called at all.
		const preparationSource$ = defer(() =>
			prepareChatCompletion({
				factory: options.factory,
				providerId: options.providerId,
				model: options.model,
				messages: state.committedMessages,
				tools: resolveChatTools(options),
				signal: attempt.signal,
				compaction: options.compaction,
				...(penalties === undefined
					? {}
					: {
							frequency_penalty: penalties.frequency,
							presence_penalty: penalties.presence,
						}),
				...(options.reasoningEffort !== undefined
					? { reasoning_effort: options.reasoningEffort }
					: {}),
			}),
		).pipe(
			map((prepared) => ({ kind: 'prepared', prepared }) as const),
			catchError((error: unknown) =>
				of({ kind: 'failed', error } as const),
			),
		);
		const preparation$ =
			options.recovery.streamIdleTimeoutMs > 0
				? preparationSource$.pipe(
						timeout({
							first: options.recovery.streamIdleTimeoutMs,
							with: () => of({ kind: 'idle' } as const),
						}),
					)
				: preparationSource$;
		const pause$ = (unhandledControl(options, state) ?? NEVER).pipe(
			filter((control) => isSteerControlPause(control.payload)),
			take(1),
			tap(() => attempt.abort()),
			map((control) => ({ kind: 'paused', control }) as const),
		);

		return race(pause$, preparation$).pipe(
			tap((outcome) => {
				if (outcome.kind === 'idle') {
					attempt.abort();
				}
			}),
			switchMap((prepared) => {
				if (prepared.kind === 'paused') {
					return pausePackets(state, prepared.control, options);
				}

				if (prepared.kind === 'idle') {
					return recoveryPackets(
						state,
						{
							kind: 'stream-idle',
							message: `Provider stream creation emitted no result for ${options.recovery.streamIdleTimeoutMs}ms.`,
							recoverable: true,
						},
						options,
					);
				}

				if (prepared.kind === 'failed') {
					return recoveryPackets(
						state,
						classifyLlmFailure(prepared.error),
						options,
					);
				}

				const preparedResult = prepared.prepared;
				if (!preparedResult.ok) {
					return recoveryPackets(
						state,
						classifyLlmFailure(preparedResult.error),
						options,
					);
				}

				const preparedState = reduceLlmLoop(state, {
					type: 'round.prepared',
					messages: preparedResult.messages,
				});
				const compactionPackets =
					preparedResult.compaction === undefined
						? EMPTY
						: from([
								emit<Chunk>({
									kind: 'toolLog',
									text: `Compacted history (${preparedResult.compaction.reason}): ~${preparedResult.compaction.beforeTokens} → ~${preparedResult.compaction.afterTokens} approx tokens`,
								}),
								emit<Chunk>({
									kind: 'historySync',
									messages: [...preparedResult.messages],
								}),
							]);
				const pause$ = (unhandledControl(options, state) ?? NEVER).pipe(
					filter((control) => isSteerControlPause(control.payload)),
					map((control) => {
						const by = controlIssuer(control.payload);
						return {
							seq: control.seq,
							...(by !== undefined ? { by } : {}),
						};
					}),
				);
				const streamPackets = observeProviderStream({
					createStream: () => Promise.resolve(preparedResult.stream),
					pause$,
					cancel$,
					idleTimeoutMs: options.recovery.streamIdleTimeoutMs,
					onAbort: () => attempt.abort(),
					deadLoop: options.recovery.deadLoopEnabled
						? options.recovery.deadLoop
						: false,
				}).pipe(
					scan<ProviderStreamFact, ProviderFrame>(
						(frame, fact) => {
							const action = providerFactAction(fact);
							return {
								state:
									action === undefined
										? frame.state
										: reduceLlmLoop(frame.state, action),
								fact,
								startedCalls:
									fact.kind === 'provider.toolCallStarted'
										? [
												...frame.startedCalls,
												{
													callId: fact.callId,
													name: fact.name,
												},
											]
										: frame.startedCalls,
							};
						},
						{ state: preparedState, startedCalls: [] },
					),
					concatMap((frame) => providerFactPackets(frame, options)),
				);

				return concat(compactionPackets, streamPackets);
			}),
			finalize(() => {
				cancelSignal.removeEventListener('abort', handleCancel);
				attempt.abort();
			}),
		);
	});
};

/**
 * Hung-watchdog budget for a single tool call. Returns 0 when no timeout
 * applies (permission.ask, ask_user, sleep, FS builtins, or handles marked
 * `longRunning` such as Sub-Agent and Loop handle). Otherwise an explicit
 * per-tool `handle.timeoutMs` (>= 0) wins over the agent's `toolTimeoutMs`
 * default; `0` disables the watchdog for that tool.
 */
const resolveToolTimeoutMs = (
	name: string,
	handle: ToolHandle | undefined,
	defaultTimeoutMs: number,
): number => {
	if (handle?.longRunning === true) {
		return 0;
	}

	const isSubject = name === 'bash' || !isBuiltinToolId(name);
	if (!isSubject) {
		return 0;
	}

	if (handle?.timeoutMs !== undefined && handle.timeoutMs >= 0) {
		return handle.timeoutMs;
	}

	return defaultTimeoutMs;
};

const abortedToolResult = {
	ok: false as const,
	text: 'Tool aborted.',
};

const catchAbortedInvoke = (
	error: unknown,
	signal: AbortSignal,
): { readonly ok: false; readonly text: string } => {
	if (signal.aborted) {
		return abortedToolResult;
	}

	throw error;
};

const invokeTool = <Chunk>(
	state: LlmLoopState,
	call: ChatCompletionToolCall,
	options: LoopOptions<Chunk>,
	cancelSignal: AbortSignal,
): Observable<LlmLoopPacket<Chunk>> => {
	const callLog = emit<Chunk>({
		kind: 'toolLog',
		callId: call.id,
		status: 'running',
		text: `→ ${call.name}(${call.arguments})`,
		call: { name: call.name, args: call.arguments },
	});

	const toolAbort = new AbortController();
	const abortTool = (): void => {
		toolAbort.abort();
	};
	cancelSignal.addEventListener('abort', abortTool);

	const invokeOptions = {
		...(options.policy.toolNotAllowedText === undefined
			? {}
			: {
					notInAllowlistText: options.policy.toolNotAllowedText,
				}),
		signal: toolAbort.signal,
	};

	const tools = resolveInventoryTools(options);
	const toolTimeoutMs = resolveToolTimeoutMs(
		call.name,
		findToolHandle(tools, call.name),
		options.recovery.toolTimeoutMs,
	);

	const invocation$ = defer(() =>
		prepareInventoryTool(tools, call, options.toolCtx, invokeOptions).catch(
			(error: unknown) => catchAbortedInvoke(error, toolAbort.signal),
		),
	).pipe(
		mergeMap((prepared) => {
			if (!prepared.ok) {
				return of(prepared);
			}

			const body$ = defer(() =>
				invokePreparedInventoryTool(prepared.invoke).catch(
					(error: unknown) =>
						catchAbortedInvoke(error, toolAbort.signal),
				),
			);

			return toolTimeoutMs > 0
				? body$.pipe(timeout({ first: toolTimeoutMs }))
				: body$;
		}),
		finalize(() => {
			cancelSignal.removeEventListener('abort', abortTool);
		}),
	);

	return concat(
		of(callLog),
		invocation$.pipe(
			map(
				(
					result,
				): {
					readonly text: string;
					readonly files?: readonly HitlUploadedFile[];
				} =>
					result.ok
						? {
								text: result.text,
								...(result.files !== undefined
									? { files: result.files }
									: {}),
							}
						: { text: `Error: ${result.text}` },
			),
			catchError(
				(
					error,
				): Observable<{
					readonly text: string;
					readonly files?: readonly HitlUploadedFile[];
				}> => {
					abortTool();
					return of({
						text:
							error instanceof TimeoutError
								? `Error: Tool ${call.name} timed out after ${toolTimeoutMs}ms.`
								: `Error: ${classifyLlmFailure(error).message}`,
					});
				},
			),
			mergeMap((result) =>
				toolResultPackets(
					state,
					call,
					result.text,
					options,
					[],
					result.files,
				),
			),
		),
	);
};

/** Why this call did not succeed, as far as the tool reports it. */
const toolFailure = (toolName: string, result: string): string | undefined => {
	if (result.startsWith('Error:')) {
		return 'error';
	}

	return toolName === 'bash' ? failedBashExit(result) : undefined;
};

const toolResultPackets = <Chunk>(
	state: LlmLoopState,
	call: ChatCompletionToolCall,
	result: string,
	options: LoopOptions<Chunk>,
	prefix: readonly LlmLoopPacket<Chunk>[],
	files?: readonly HitlUploadedFile[],
): Observable<LlmLoopPacket<Chunk>> => {
	const failed = toolFailure(call.name, result);

	const maxChars = options.recovery.maxToolResultChars;
	// Only an over-long result waits for its full text to be saved.
	const normalized$ =
		maxChars <= 0 || result.length <= maxChars
			? of(result)
			: from(
					normalizeToolResult({
						text: result,
						maxChars,
						toolName: call.name,
						...(options.toolCtx !== undefined
							? { projectDir: options.toolCtx.projectDir }
							: {}),
					}),
				);

	return normalized$.pipe(
		mergeMap((normalized) =>
			from([
				...prefix,
				emit<Chunk>({
					kind: 'toolLog',
					callId: call.id,
					status: 'done',
					text: `← ${call.name}: ${normalized}`,
					call: {
						name: call.name,
						...(failed !== undefined ? { failed } : {}),
					},
					...(files !== undefined ? { files } : {}),
				}),
				transition<Chunk>(
					reduceLlmLoop(state, {
						type: 'tool.completed',
						call,
						result: normalized,
						...(files !== undefined ? { files } : {}),
					}),
				),
			]),
		),
	);
};

/** The node supports handover and the tool is in the live inventory. */
const handoverAvailable = <Chunk>(options: LoopOptions<Chunk>): boolean =>
	options.handover !== undefined &&
	findToolHandle(resolveInventoryTools(options), HANDOVER_TOOL_ID) !==
		undefined;

/**
 * Apply a `handover` call: replace the history with system prompt, the first
 * user message and the brief. A failure is an ordinary error tool result and
 * the history stays.
 */
const handoverPackets = <Chunk>(
	state: LlmLoopState,
	call: ChatCompletionToolCall,
	config: LlmHandoverConfig,
	options: LoopOptions<Chunk>,
): Observable<LlmLoopPacket<Chunk>> =>
	concat(
		of(
			emit<Chunk>({
				kind: 'toolLog',
				callId: call.id,
				status: 'running',
				text: `→ ${call.name}(${call.arguments})`,
				call: { name: call.name, args: call.arguments },
			}),
		),
		defer(() =>
			from(
				applyHandover(config, {
					call,
					handovers: state.handovers,
					runMessages: options.messages,
				}),
			),
		).pipe(
			mergeMap((result) =>
				result.ok
					? from([
							emit<Chunk>({
								kind: 'toolLog',
								callId: call.id,
								status: 'done',
								text: 'Context handed over. The previous context is forgotten; the original request and the brief remain.',
								call: { name: call.name },
							}),
							emit<Chunk>({
								kind: 'historySync',
								messages: [...result.messages],
							}),
							transition<Chunk>(
								reduceLlmLoop(state, {
									type: 'handover.applied',
									messages: result.messages,
								}),
							),
						])
					: toolResultPackets(
							state,
							call,
							`Error: ${result.text}`,
							options,
							[],
						),
			),
		),
	);

const awaitSteer = <Chunk>(
	state: LlmLoopState,
	options: LoopOptions<Chunk>,
	cancel$: Observable<void>,
): Observable<LlmLoopPacket<Chunk>> => {
	const control$ = unhandledControl(options, state);
	if (control$ === undefined) {
		const failure =
			state.failure ??
			({
				kind: 'unknown',
				message: 'LLM loop suspended without a steerControl input.',
				recoverable: false,
			} satisfies LlmFailure);
		return of(
			transition<Chunk>(
				reduceLlmLoop(state, {
					type: 'failure.fatal',
					failure,
				}),
			),
		);
	}

	return control$.pipe(
		filter((control) => isSteerControlContinue(control.payload)),
		take(1),
		switchMap((control) => steerPackets(state, control, options)),
		takeUntil(cancel$),
	);
};

const executePhase = <Chunk>(
	state: LlmLoopState,
	options: LoopOptions<Chunk>,
	cancel$: Observable<void>,
	cancelSignal: AbortSignal,
): Observable<LlmLoopPacket<Chunk>> => {
	switch (state.phase) {
		case 'prepare': {
			const decideAfterTools = options.policy.decideAfterTools;
			const next = (): Observable<LlmLoopPacket<Chunk>> =>
				prepareAndStream(state, options, cancel$, cancelSignal);
			return decideAfterTools === undefined ||
				state.committedMessages.at(-1)?.role !== 'tool'
				? next()
				: from(decideAfterTools(state)).pipe(
						switchMap((decision) =>
							decision === undefined
								? next()
								: decisionPackets(state, decision, options),
						),
					);
		}
		case 'streaming':
			return prepareAndStream(state, options, cancel$, cancelSignal);
		case 'tools': {
			const call = state.pendingToolCalls[0];
			if (call === undefined) {
				return of(
					transition<Chunk>({
						...state,
						phase: 'prepare',
						committedMessages: [...state.roundCheckpoint],
						pendingToolCalls: [],
					}),
				);
			}

			return call.name === HANDOVER_TOOL_ID &&
				options.handover !== undefined &&
				handoverAvailable(options)
				? handoverPackets(state, call, options.handover, options)
				: invokeTool(state, call, options, cancelSignal);
		}
		case 'suspended':
			return awaitSteer(state, options, cancel$);
		case 'failed':
			return throwError(
				() =>
					state.failure?.message ??
					'LLM loop failed without failure details.',
			);
		case 'complete':
		case 'cancelled':
			return EMPTY;
	}
};

/**
 * One reactive state machine for provider, tool, retry, and Steer
 * phases. Policy owns only the semantic completion decision.
 */
export const runLlmLoop = <Chunk>(
	options: RunLlmLoopOptions<Chunk>,
): Observable<Chunk | SharedLlmLoopChunk> =>
	defer(() => {
		const cancel = new AbortController();
		const cancel$ = fromEvent(cancel.signal, 'abort').pipe(
			map(() => undefined),
			take(1),
		);
		// Latch commands for the whole run: the loop listens only around a
		// provider call or a wait, and the port stream does not replay. A
		// Pause pressed while a tool runs must still pause the next call.
		const control =
			options.steerControl$ === undefined
				? undefined
				: connectable(
						options.steerControl$.pipe(
							map((payload, index) => ({
								seq: index + 1,
								payload,
							})),
						),
						{
							connector: () =>
								new ReplaySubject<NumberedControl>(),
							resetOnDisconnect: false,
						},
					);
		const connection = control?.connect();
		const loopOptions: LoopOptions<Chunk> =
			control === undefined ? options : { ...options, control$: control };

		return of(
			transition<Chunk>(initialLlmLoopState(options.messages)),
		).pipe(
			expand((packet) =>
				packet.kind === 'emit'
					? EMPTY
					: executePhase(
							packet.state,
							loopOptions,
							cancel$,
							cancel.signal,
						),
			),
			filter(
				(
					packet,
				): packet is Extract<
					LlmLoopPacket<Chunk>,
					{ readonly kind: 'emit' }
				> => packet.kind === 'emit',
			),
			map((packet) => packet.chunk),
			finalize(() => {
				cancel.abort();
				connection?.unsubscribe();
			}),
		);
	});
