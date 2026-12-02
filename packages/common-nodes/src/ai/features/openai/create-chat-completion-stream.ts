import type {
	ChatCompletionFinishReason,
	ChatCompletionStreamChunk,
	ChatCompletionToolCall,
	CreateChatCompletionStream,
} from '../chat-completion-stream.js';
import OpenAI from 'openai';
import {
	classifyContextLengthError,
	ContextLengthExceededError,
} from './context-length-error.js';
import {
	isStreamOptionsRejection,
	mapCompletionUsage,
} from './map-completion-usage.js';
import type { OpenAiProviderCredentials } from './openai-credentials.js';
import {
	toOpenAiMessages,
	type ReadSessionUpload,
} from './expand-chat-messages.js';

export type {
	ChatCompletionAbortSignal,
	ChatCompletionFinishReason,
	ChatCompletionMessage,
	ChatCompletionStreamChunk,
	ChatCompletionToolCall,
	ChatCompletionToolDefinition,
	CreateChatCompletionStream,
	CreateChatCompletionStreamArgs,
} from '../chat-completion-stream.js';

export type { OpenAiProviderCredentials } from './openai-credentials.js';
export type {
	ExpandChatMessagesOptions,
	ReadSessionUpload,
	ReadSessionUploadResult,
} from './expand-chat-messages.js';
export { ContextLengthExceededError, classifyContextLengthError };
export { isContextLengthExceededError } from './context-length-error.js';

const requireNonEmpty = (value: string, label: string): string => {
	const trimmed = value.trim();

	if (trimmed.length === 0) {
		throw new Error(`${label} is required for OpenAI-compatible chat`);
	}

	return trimmed;
};

export const mapFinishReason = (
	value: string | null | undefined,
): ChatCompletionFinishReason => {
	switch (value) {
		case 'stop':
		case 'length':
		case 'tool_calls':
		case 'content_filter':
			return value;
		default:
			return 'unknown';
	}
};

export type ToolCallAccumulator = {
	id: string;
	name: string;
	arguments: string;
};

const mergeToolCallDelta = (
	acc: Map<number, ToolCallAccumulator>,
	index: number,
	delta: {
		readonly id?: string;
		readonly function?: {
			readonly name?: string;
			readonly arguments?: string;
		};
	},
): void => {
	const current = acc.get(index) ?? { id: '', name: '', arguments: '' };
	acc.set(index, {
		id:
			delta.id !== undefined && delta.id.length > 0
				? delta.id
				: current.id,
		name:
			delta.function?.name !== undefined && delta.function.name.length > 0
				? `${current.name}${delta.function.name}`
				: current.name,
		arguments:
			delta.function?.arguments !== undefined
				? `${current.arguments}${delta.function.arguments}`
				: current.arguments,
	});
};

/** Same id rule as the final call, so started / progress match it. */
const toolCallIdOf = (call: ToolCallAccumulator): string =>
	call.id.length > 0 ? call.id : `call_${call.name}`;

/** Minimum gap between two `toolCallProgress` chunks for one call. */
const TOOL_CALL_PROGRESS_INTERVAL_MS = 2000;

export type ToolCallTrack = {
	readonly callId: string;
	readonly name: string;
	readonly startedAt: number;
	readonly lastProgressAt: number;
};

/**
 * Started / throttled progress chunks for the calls one delta touched.
 * A call is announced the first time it has a name.
 */
export const toolCallActivity = (
	acc: ReadonlyMap<number, ToolCallAccumulator>,
	tracks: ReadonlyMap<number, ToolCallTrack>,
	indices: readonly number[],
	now: number,
): {
	readonly chunks: readonly ChatCompletionStreamChunk[];
	readonly tracks: ReadonlyMap<number, ToolCallTrack>;
} => {
	const next = new Map(tracks);
	const chunks = [...new Set(indices)].flatMap(
		(index): ChatCompletionStreamChunk[] => {
			const call = acc.get(index);
			if (call === undefined || call.name.length === 0) {
				return [];
			}

			const track = next.get(index);
			if (track === undefined) {
				const callId = toolCallIdOf(call);
				next.set(index, {
					callId,
					name: call.name,
					startedAt: now,
					lastProgressAt: now,
				});
				return [{ kind: 'toolCallStarted', callId, name: call.name }];
			}

			if (now - track.lastProgressAt < TOOL_CALL_PROGRESS_INTERVAL_MS) {
				return [];
			}

			next.set(index, { ...track, lastProgressAt: now });
			return [
				{
					kind: 'toolCallProgress',
					callId: track.callId,
					name: track.name,
					chars: call.arguments.length,
					elapsedMs: now - track.startedAt,
				},
			];
		},
	);

	return { chunks, tracks: next };
};

const finalizeToolCalls = (
	acc: Map<number, ToolCallAccumulator>,
): readonly ChatCompletionToolCall[] =>
	[...acc.entries()]
		.sort(([a], [b]) => a - b)
		.map(([, call]) => ({
			id: toolCallIdOf(call),
			name: call.name,
			arguments: call.arguments,
		}))
		.filter((call) => call.name.length > 0);

/** LM Studio / DeepSeek-style CoT fields on OpenAI-compatible deltas. */
export const reasoningTextFromDelta = (delta: unknown): string => {
	if (delta === null || typeof delta !== 'object') {
		return '';
	}

	const record = delta as Record<string, unknown>;
	const reasoning = record['reasoning'];
	const reasoningContent = record['reasoning_content'];

	if (typeof reasoning === 'string' && reasoning.length > 0) {
		return reasoning;
	}

	if (typeof reasoningContent === 'string' && reasoningContent.length > 0) {
		return reasoningContent;
	}

	return '';
};

const HOST_BOUND_CHAT = Symbol.for('langflower.hostBoundChat');

export const isHostBoundChatFactory = (
	factory: CreateChatCompletionStream,
): boolean => HOST_BOUND_CHAT in factory;

/**
 * Unbound OpenAI-compatible chat stream factory.
 * Caller supplies credential resolve (server injects secrets).
 */
export const createChatCompletionStream = (deps: {
	readonly resolveProvider: (
		providerId: string,
	) => Promise<OpenAiProviderCredentials>;
	readonly readSessionUpload?: ReadSessionUpload;
	/** Defaults to the 50 MB upload ceiling. Tests may pass a smaller ceiling. */
	readonly maxUploadBytes?: number;
}): CreateChatCompletionStream => {
	const factory: CreateChatCompletionStream = async (args) => {
		const providerId = requireNonEmpty(args.providerId, 'Provider');
		const model = requireNonEmpty(args.model, 'Model');
		const credentials = await deps.resolveProvider(providerId);
		const messages = await toOpenAiMessages(args.messages, {
			...(deps.readSessionUpload !== undefined
				? { readSessionUpload: deps.readSessionUpload }
				: {}),
			...(deps.maxUploadBytes !== undefined
				? { maxUploadBytes: deps.maxUploadBytes }
				: {}),
		});

		const client = new OpenAI({
			apiKey: credentials.apiKey ?? 'local-no-key',
			...(credentials.baseURL !== undefined
				? { baseURL: credentials.baseURL }
				: {}),
		});

		const tools: OpenAI.Chat.Completions.ChatCompletionTool[] | undefined =
			args.tools !== undefined && args.tools.length > 0
				? args.tools.map((tool) => ({
						type: 'function' as const,
						function: {
							name: tool.function.name,
							...(tool.function.description !== undefined
								? { description: tool.function.description }
								: {}),
							...(tool.function.parameters !== undefined
								? {
										parameters: tool.function
											.parameters as OpenAI.FunctionParameters,
									}
								: {}),
						},
					}))
				: undefined;

		let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;

		const openStream = async (
			includeUsage: boolean,
		): Promise<
			AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
		> =>
			(await client.chat.completions.create(
				{
					model,
					messages,
					stream: true,
					...(includeUsage
						? { stream_options: { include_usage: true } }
						: {}),
					...(tools !== undefined ? { tools } : {}),
					...(args.frequency_penalty !== undefined
						? { frequency_penalty: args.frequency_penalty }
						: {}),
					...(args.presence_penalty !== undefined
						? { presence_penalty: args.presence_penalty }
						: {}),
					...(args.reasoning_effort !== undefined
						? { reasoning_effort: args.reasoning_effort }
						: {}),
				},
				{
					signal: args.signal as AbortSignal | undefined,
				},
			)) as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;

		try {
			try {
				stream = await openStream(true);
			} catch (error) {
				// Some local servers reject `stream_options`. Ask once more
				// without it; the completion then reports no usage.
				if (!isStreamOptionsRejection(error)) {
					throw error;
				}

				stream = await openStream(false);
			}
		} catch (error) {
			const contextError = classifyContextLengthError(error);

			if (contextError !== undefined) {
				throw contextError;
			}

			throw error;
		}

		async function* iterate(): AsyncGenerator<ChatCompletionStreamChunk> {
			let fullText = '';
			let lastFinishReason: ChatCompletionFinishReason | undefined;
			let providerUsage: OpenAI.CompletionUsage | null | undefined;
			const toolAcc = new Map<number, ToolCallAccumulator>();
			let toolTracks: ReadonlyMap<number, ToolCallTrack> = new Map();

			for await (const chunk of stream) {
				// The usage chunk arrives last, with an empty `choices`.
				if (chunk.usage !== null && chunk.usage !== undefined) {
					providerUsage = chunk.usage;
				}

				const choice = chunk.choices[0];
				if (choice?.finish_reason !== undefined) {
					lastFinishReason = mapFinishReason(choice.finish_reason);
				}
				const delta = choice?.delta;
				const reasoningText = reasoningTextFromDelta(delta);

				if (reasoningText.length > 0) {
					yield { kind: 'reasoning', text: reasoningText };
				}

				const content = delta?.content;

				if (
					content !== undefined &&
					content !== null &&
					content.length > 0
				) {
					fullText += content;
					yield { kind: 'draft', text: content };
				}

				const toolDeltas = delta?.tool_calls;

				if (toolDeltas !== undefined) {
					for (const toolDelta of toolDeltas) {
						mergeToolCallDelta(
							toolAcc,
							toolDelta.index ?? 0,
							toolDelta,
						);
					}

					const activity = toolCallActivity(
						toolAcc,
						toolTracks,
						toolDeltas.map((toolDelta) => toolDelta.index ?? 0),
						Date.now(),
					);
					toolTracks = activity.tracks;
					yield* activity.chunks;
				}
			}

			const tool_calls = finalizeToolCalls(toolAcc);
			yield {
				kind: 'done',
				text: fullText,
				finishReason: lastFinishReason ?? 'unknown',
				usage: mapCompletionUsage(providerUsage),
				...(tool_calls.length > 0 ? { tool_calls } : {}),
			};
		}

		return iterate();
	};
	Object.defineProperty(factory, HOST_BOUND_CHAT, { value: true });
	return factory;
};
