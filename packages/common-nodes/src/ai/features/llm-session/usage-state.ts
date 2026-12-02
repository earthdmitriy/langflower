import type { NodeStateJson } from '@langflower/node-sdk';
import {
	isLlmUsageRecord,
	toLlmUsagePortValue,
	type LlmUsageRecord,
} from '@langflower/node-sdk/llm';

type JsonObject = { readonly [key: string]: NodeStateJson };

const usageRecordToJson = (record: LlmUsageRecord): JsonObject => ({
	provider: record.provider,
	model: record.model,
	inputTokens: record.inputTokens,
	outputTokens: record.outputTokens,
	...(record.cachedInputTokens !== undefined
		? { cachedInputTokens: record.cachedInputTokens }
		: {}),
	...(record.reasoningTokens !== undefined
		? { reasoningTokens: record.reasoningTokens }
		: {}),
	...(record.completions !== undefined
		? { completions: record.completions }
		: {}),
});

/** The usage log as node-state JSON. */
export const usageLogToJson = (
	records: readonly LlmUsageRecord[],
): readonly JsonObject[] => records.map(usageRecordToJson);

const isJsonObject = (value: NodeStateJson): value is JsonObject =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A node whose whole state is the usage log: `{ usage }`. Any other shape is
 * refused (`undefined`).
 */
export const readUsageOnlyState = (
	value: NodeStateJson,
): readonly LlmUsageRecord[] | undefined =>
	isJsonObject(value) && Object.keys(value).every((key) => key === 'usage')
		? readUsageLog(value['usage'])
		: undefined;

/**
 * Read a stored usage log. One malformed entry drops the whole log: a partial
 * cost is worse than an honest "unknown", and the history must still restore.
 */
export const readUsageLog = (
	value: NodeStateJson | undefined,
): readonly LlmUsageRecord[] =>
	Array.isArray(value) && value.every(isLlmUsageRecord)
		? value.map(toLlmUsagePortValue)
		: [];
