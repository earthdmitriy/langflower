import {
	isChatCompletionUserTurn,
	type ChatCompletionMessage,
	type ChatCompletionUserTurn,
} from '../chat-completion-stream.js';
import type { PermissionAskRequest } from '@langflower/tools/permission';
import {
	EMPTY,
	concat,
	from,
	of,
	scan,
	switchMap,
	throwError,
	type Observable,
} from 'rxjs';
import { promptText } from '../prompt/prompt-text.js';

export type LlmSessionPreparation<Session> = {
	readonly history: readonly ChatCompletionMessage[];
	readonly trackAssistantHistory: boolean;
	readonly appendUserFeedbackToHistory: boolean;
	readonly session: Session;
};

type LlmSessionContext = {
	readonly maxFeedbackTurns: number;
	readonly requestPermission?: (
		request: PermissionAskRequest,
	) => Promise<'allow' | 'deny'>;
};

export type LlmSessionState<Session, Chunk> = {
	readonly history: readonly ChatCompletionMessage[];
	readonly turn0Done: boolean;
	readonly feedbackTurns: number;
	readonly preparation: LlmSessionPreparation<Session>;
	readonly emitted?: Chunk | undefined;
};

export const isBlankTurn = (raw: unknown): boolean => {
	if (raw === null || raw === undefined) {
		return true;
	}

	if (typeof raw === 'string') {
		return raw.trim().length === 0;
	}

	// A file without a question is still blank.
	if (isChatCompletionUserTurn(raw)) {
		return raw.text.trim().length === 0;
	}

	return false;
};

const feedbackContent = (raw: unknown): string | ChatCompletionUserTurn =>
	isChatCompletionUserTurn(raw) ? raw : promptText(raw);

const readHistorySync = (chunk: {
	readonly kind: string;
}): readonly ChatCompletionMessage[] | undefined => {
	if (
		chunk.kind !== 'historySync' ||
		!('messages' in chunk) ||
		!Array.isArray(chunk.messages)
	) {
		return undefined;
	}

	return chunk.messages as readonly ChatCompletionMessage[];
};

const readAssistantResponse = (chunk: {
	readonly kind: string;
}): string | undefined =>
	chunk.kind === 'response' &&
	'text' in chunk &&
	typeof chunk.text === 'string'
		? chunk.text
		: undefined;

const reduceChunk = <Session, Chunk extends { readonly kind: string }>(
	state: LlmSessionState<Session, Chunk>,
	chunk: Chunk,
): LlmSessionState<Session, Chunk> => {
	const syncedHistory = readHistorySync(chunk);
	if (syncedHistory !== undefined) {
		return {
			...state,
			history: [...syncedHistory],
			emitted: chunk,
		};
	}

	const assistantResponse = readAssistantResponse(chunk);
	if (
		assistantResponse !== undefined &&
		state.preparation.trackAssistantHistory
	) {
		return {
			...state,
			history: [
				...state.history,
				{ role: 'assistant', content: assistantResponse },
			],
			emitted: chunk,
		};
	}

	return { ...state, emitted: chunk };
};

const acceptFeedbackTurn = <
	Context extends LlmSessionContext,
	Session,
	Chunk extends { readonly kind: string },
>(
	context: Context,
	state: LlmSessionState<Session, Chunk>,
	raw: unknown,
	runTurn: (
		context: Context,
		turnPayload: unknown,
		history: readonly ChatCompletionMessage[],
		session: Session,
	) => Observable<Chunk>,
	feedbackTurns: number,
): Observable<LlmSessionState<Session, Chunk>> => {
	const history = state.preparation.appendUserFeedbackToHistory
		? [
				...state.history,
				{ role: 'user' as const, content: feedbackContent(raw) },
			]
		: state.history;
	const next: LlmSessionState<Session, Chunk> = {
		...state,
		history,
		feedbackTurns,
		emitted: undefined,
	};

	return runTurn(context, raw, next.history, next.preparation.session).pipe(
		scan((accumulator, chunk) => reduceChunk(accumulator, chunk), next),
	);
};

const denyMaxFeedbackTurns = <Session, Chunk extends { readonly kind: string }>(
	state: LlmSessionState<Session, Chunk>,
	maxFeedbackTurns: number,
): Observable<LlmSessionState<Session, Chunk>> => {
	const message =
		`Stopped: maxFeedbackTurns ` + `(${maxFeedbackTurns}) reached`;
	return concat(
		of({
			...state,
			emitted: {
				kind: 'toolLog',
				text: `⚠ ${message}`,
			} as unknown as Chunk,
		}),
		throwError(() => message),
	);
};

export const runTurnFromState = <
	Context extends LlmSessionContext,
	Session,
	Chunk extends { readonly kind: string },
>(
	context: Context,
	state: LlmSessionState<Session, Chunk>,
	raw: unknown,
	primeTurn0: boolean,
	runTurn: (
		context: Context,
		turnPayload: unknown,
		history: readonly ChatCompletionMessage[],
		session: Session,
	) => Observable<Chunk>,
): Observable<LlmSessionState<Session, Chunk>> => {
	if (!state.turn0Done) {
		if (!primeTurn0 && isBlankTurn(raw)) {
			return EMPTY;
		}

		const next = { ...state, turn0Done: true };
		return runTurn(
			context,
			primeTurn0 ? undefined : raw,
			next.history,
			next.preparation.session,
		).pipe(
			scan((accumulator, chunk) => reduceChunk(accumulator, chunk), next),
		);
	}

	if (isBlankTurn(raw)) {
		return EMPTY;
	}

	// Continue on an interrupted session: another model turn from the
	// saved history, with no new user message.
	if (
		typeof raw === 'object' &&
		raw !== null &&
		!Array.isArray(raw) &&
		(raw as { readonly kind?: unknown }).kind === 'resume'
	) {
		const next: LlmSessionState<Session, Chunk> = {
			...state,
			emitted: undefined,
		};
		return runTurn(
			context,
			undefined,
			next.history,
			next.preparation.session,
		).pipe(
			scan((accumulator, chunk) => reduceChunk(accumulator, chunk), next),
		);
	}

	if (
		context.maxFeedbackTurns > 0 &&
		state.feedbackTurns >= context.maxFeedbackTurns
	) {
		const ask = context.requestPermission;
		if (ask === undefined) {
			return denyMaxFeedbackTurns(state, context.maxFeedbackTurns);
		}

		const waitingText =
			`⚠ Max feedback turns (${context.maxFeedbackTurns}) reached. ` +
			'Allow to continue for another budget, or Deny to stop.';

		return concat(
			of({
				...state,
				emitted: {
					kind: 'toolLog',
					text: waitingText,
				} as unknown as Chunk,
			}),
			from(
				ask({
					toolId: 'agent.maxFeedbackTurns',
					detail: String(context.maxFeedbackTurns),
					summary:
						`Max feedback turns (${context.maxFeedbackTurns}) ` +
						'reached. Allow to continue?',
				}),
			).pipe(
				switchMap((decision) => {
					if (decision !== 'allow') {
						return denyMaxFeedbackTurns(
							state,
							context.maxFeedbackTurns,
						);
					}

					return acceptFeedbackTurn(context, state, raw, runTurn, 1);
				}),
			),
		);
	}

	return acceptFeedbackTurn(
		context,
		state,
		raw,
		runTurn,
		state.feedbackTurns + 1,
	);
};
