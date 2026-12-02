import type { HitlUploadedFile } from '@langflower/node-sdk';
import type {
	ChatCompletionMessage,
	ChatCompletionToolCall,
} from '../chat-completion-stream.js';

type LlmFailureKind =
	| 'authentication'
	| 'configuration'
	| 'context-overflow'
	| 'output-truncated'
	| 'rate-limit'
	| 'provider-unavailable'
	| 'stream-idle'
	| 'network'
	| 'tool-timeout'
	| 'subagent-timeout'
	| 'protocol'
	| 'unknown';

export type LlmFailure = {
	readonly kind: LlmFailureKind;
	readonly message: string;
	readonly recoverable: boolean;
	readonly status?: number;
	readonly retryAfterMs?: number;
	readonly rawContentType?: string;
};

type LlmSuspendReason =
	| { readonly kind: 'user-pause' }
	| { readonly kind: 'foreman-pause'; readonly foremanNodeId: string }
	| { readonly kind: 'stream-idle'; readonly idleMs: number }
	| {
			readonly kind: 'dead-loop';
			readonly channel: 'reasoning' | 'draft';
			readonly reason: 'consecutive' | 'cyclic';
	  }
	| { readonly kind: 'provider-failure'; readonly failure: LlmFailure };

type LlmLoopPhase =
	| 'prepare'
	| 'streaming'
	| 'tools'
	| 'suspended'
	| 'complete'
	| 'failed'
	| 'cancelled';

export type LlmLoopState = {
	readonly phase: LlmLoopPhase;
	readonly committedMessages: readonly ChatCompletionMessage[];
	readonly roundCheckpoint: readonly ChatCompletionMessage[];
	readonly iteration: number;
	readonly transientAttempts: number;
	readonly partial: {
		readonly reasoning: string;
		readonly draft: string;
		readonly toolCalls?: readonly ChatCompletionToolCall[];
	};
	readonly pendingToolCalls: readonly ChatCompletionToolCall[];
	/**
	 * Uploads staged by tool calls in the open round. Flushed into one
	 * following user message when the round's tool results are all in.
	 */
	readonly stagedToolFiles: readonly HitlUploadedFile[];
	/** Handovers applied in this turn (the loop runs once per turn). */
	readonly handovers: number;
	readonly autokickAttempts: number;
	/** Kick-mode autokicks only; HTTP join does not bump penalties. */
	readonly autokickKickAttempts: number;
	readonly lastAutokickAt?: number | undefined;
	readonly suspendedBy?: LlmSuspendReason | undefined;
	readonly failure?: LlmFailure | undefined;
	/**
	 * Number of the last operator / Foreman command this loop acted on.
	 * Commands are latched for the whole loop run; a wait takes only newer
	 * ones, so a command that arrived while nobody listened is not lost and
	 * a handled one is not replayed.
	 */
	readonly controlSeq: number;
};

export type LlmLoopAction =
	| {
			readonly type: 'round.prepared';
			readonly messages: readonly ChatCompletionMessage[];
	  }
	| { readonly type: 'stream.reasoning'; readonly text: string }
	| { readonly type: 'stream.draft'; readonly text: string }
	| {
			readonly type: 'stream.done';
			readonly text: string;
			readonly toolCalls?: readonly ChatCompletionToolCall[];
	  }
	/** `by` is the Foreman node id; absent for the operator. */
	| {
			readonly type: 'stream.paused';
			readonly by?: string;
			/** The command that paused; absent for a pause not caused by one. */
			readonly seq?: number;
	  }
	| { readonly type: 'stream.idle'; readonly idleMs: number }
	| {
			readonly type: 'stream.dead-loop';
			readonly channel: 'reasoning' | 'draft';
			readonly reason: 'consecutive' | 'cyclic';
	  }
	| { readonly type: 'provider.failed'; readonly failure: LlmFailure }
	| {
			readonly type: 'tool.completed';
			readonly call: ChatCompletionToolCall;
			readonly result: string;
			/** Staged by this call. Omitted when the tool returned text only. */
			readonly files?: readonly HitlUploadedFile[];
	  }
	| {
			readonly type: 'handover.applied';
			/** The whole new history: system prompt, original task, brief. */
			readonly messages: readonly ChatCompletionMessage[];
	  }
	| { readonly type: 'retry.scheduled' }
	| {
			readonly type: 'autokick.scheduled';
			/** Omit for HTTP replay-only (no kick user turn). */
			readonly kickUserMessage?: string;
			readonly atMs: number;
	  }
	| {
			readonly type: 'steer.received';
			readonly text?: string;
			/** Omitted or empty keeps a text user turn. */
			readonly files?: readonly HitlUploadedFile[];
			/** The command that continued the loop. */
			readonly seq?: number;
	  }
	/**
	 * A held final answer was rejected: it stays in the loop as the
	 * assistant message, the instructions follow as a user message, and the
	 * same turn continues.
	 */
	| {
			readonly type: 'answer.rejected';
			readonly answer: string;
			readonly text: string;
			readonly files?: readonly HitlUploadedFile[];
			readonly seq: number;
	  }
	| { readonly type: 'round.completed' }
	| { readonly type: 'failure.fatal'; readonly failure: LlmFailure }
	| { readonly type: 'cancel.requested' };

type LlmDeadLoopPolicy = {
	readonly maxWindowTokens: number;
	readonly consecutiveThreshold: number;
	readonly minRepetitions: number;
	readonly minPatternTokens: number;
	/** Identical punctuation/digit/1-char run before consecutive abort. */
	readonly structuralRunCap: number;
};

export type LlmRecoveryPolicy = {
	readonly streamIdleTimeoutMs: number;
	/**
	 * Hung-watchdog for bash and non-harness inventory only (`0` disables).
	 * Never wraps `permission.ask`, `ask_user`, `sleep`, FS builtins, or
	 * Sub-Agent tools.
	 */
	readonly toolTimeoutMs: number;
	/** Wall-clock on `invoke`. `0` (default) disables; stuck specialists use LLM recovery. */
	readonly subagentTimeoutMs: number;
	readonly maxTransientRetries: number;
	readonly retryBaseDelayMs: number;
	readonly maxToolResultChars: number;
	readonly autokickOnIdle: boolean;
	readonly deadLoopEnabled: boolean;
	readonly maxAutokickAttempts: number;
	readonly autokickBackoffMs: number;
	readonly autokickMaxBackoffMs: number;
	readonly autokickUserMessage: string;
	readonly autokickPenaltyDelta: {
		readonly frequency: number;
		readonly presence: number;
	};
	readonly deadLoop: LlmDeadLoopPolicy;
};

export const DEFAULT_AUTOKICK_USER_MESSAGE =
	'I notice you are repeating yourself. Please stop and provide a concise answer.';

export const DEFAULT_LLM_RECOVERY_POLICY: LlmRecoveryPolicy = {
	streamIdleTimeoutMs: 90_000,
	toolTimeoutMs: 60_000,
	subagentTimeoutMs: 0,
	maxTransientRetries: 2,
	retryBaseDelayMs: 1_000,
	maxToolResultChars: 40_000,
	autokickOnIdle: true,
	deadLoopEnabled: true,
	maxAutokickAttempts: 0,
	autokickBackoffMs: 60_000,
	autokickMaxBackoffMs: 960_000,
	autokickUserMessage: DEFAULT_AUTOKICK_USER_MESSAGE,
	autokickPenaltyDelta: {
		frequency: 0.3,
		presence: 0.3,
	},
	deadLoop: {
		maxWindowTokens: 1_000,
		consecutiveThreshold: 5,
		minRepetitions: 3,
		minPatternTokens: 2,
		structuralRunCap: 128,
	},
};

export const initialLlmLoopState = (
	messages: readonly ChatCompletionMessage[],
): LlmLoopState => ({
	phase: 'prepare',
	committedMessages: [...messages],
	roundCheckpoint: [...messages],
	iteration: 0,
	transientAttempts: 0,
	partial: {
		reasoning: '',
		draft: '',
	},
	pendingToolCalls: [],
	stagedToolFiles: [],
	handovers: 0,
	autokickAttempts: 0,
	autokickKickAttempts: 0,
	controlSeq: 0,
});
