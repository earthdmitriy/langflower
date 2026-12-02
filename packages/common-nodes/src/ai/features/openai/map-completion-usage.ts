import {
	UNKNOWN_LLM_USAGE,
	type LlmUsageCounts,
} from '@langflower/node-sdk/llm';

type ProviderUsage = {
	readonly prompt_tokens?: number | null;
	readonly completion_tokens?: number | null;
	readonly prompt_tokens_details?: {
		readonly cached_tokens?: number | null;
	} | null;
	readonly completion_tokens_details?: {
		readonly reasoning_tokens?: number | null;
	} | null;
};

const asCount = (value: number | null | undefined): number | undefined =>
	typeof value === 'number' && Number.isInteger(value) && value >= 0
		? value
		: undefined;

/**
 * Chat Completions `usage` → recorded counts. A figure the provider did not
 * give stays `null`; it is never estimated from text length.
 */
export const mapCompletionUsage = (
	usage: ProviderUsage | null | undefined,
): LlmUsageCounts => {
	if (usage === null || usage === undefined) {
		return UNKNOWN_LLM_USAGE;
	}

	const cachedInputTokens = asCount(
		usage.prompt_tokens_details?.cached_tokens,
	);
	const reasoningTokens = asCount(
		usage.completion_tokens_details?.reasoning_tokens,
	);

	return {
		inputTokens: asCount(usage.prompt_tokens) ?? null,
		outputTokens: asCount(usage.completion_tokens) ?? null,
		...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
	};
};

/**
 * A server that does not know `stream_options` answers 400/422 naming the
 * field. Any other failure is not ours to swallow.
 */
export const isStreamOptionsRejection = (error: unknown): boolean => {
	if (typeof error !== 'object' || error === null) {
		return false;
	}

	const record = error as { status?: unknown; message?: unknown };
	const status = record.status;
	const message = typeof record.message === 'string' ? record.message : '';

	return (
		(status === 400 || status === 422) &&
		/stream_options|include_usage/i.test(message)
	);
};
