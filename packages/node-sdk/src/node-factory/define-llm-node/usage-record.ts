/**
 * Provider consumption for one model completion, on the LLM `usage` output.
 * A tool-loop round, a retry and a compaction call are each their own
 * completion. Eval reads the same records from the session file.
 */

export const USAGE_PORT_ID = 'usage' as const;

/** Counts the provider reported. `null` means it reported nothing. */
export type LlmUsageCounts = {
	readonly inputTokens: number | null;
	readonly outputTokens: number | null;
	readonly cachedInputTokens?: number;
	readonly reasoningTokens?: number;
};

export type LlmUsageRecord = LlmUsageCounts & {
	/** Provider id from config, not the vendor name. */
	readonly provider: string;
	/** Model sent on this completion. */
	readonly model: string;
	/**
	 * Completions this record stands for; absent means one. Only
	 * `foldLlmUsage` sets it.
	 */
	readonly completions?: number;
};

/** What a completion carries when the provider reports no usage. */
export const UNKNOWN_LLM_USAGE: LlmUsageCounts = {
	inputTokens: null,
	outputTokens: null,
};

const isCount = (value: unknown): value is number =>
	typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isOptionalCount = (value: unknown): boolean =>
	value === undefined || isCount(value);

export const isLlmUsageRecord = (value: unknown): value is LlmUsageRecord => {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const record = value as Record<string, unknown>;

	return (
		typeof record['provider'] === 'string' &&
		typeof record['model'] === 'string' &&
		(record['inputTokens'] === null || isCount(record['inputTokens'])) &&
		(record['outputTokens'] === null || isCount(record['outputTokens'])) &&
		isOptionalCount(record['cachedInputTokens']) &&
		isOptionalCount(record['reasoningTokens']) &&
		isOptionalCount(record['completions'])
	);
};

/** Port payload: the record fields only, without any chunk `kind`. */
export const toLlmUsagePortValue = (
	record: LlmUsageRecord,
): LlmUsageRecord => ({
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

const addNullable = (a: number | null, b: number | null): number | null =>
	a === null ? b : b === null ? a : a + b;

const addOptional = (
	a: number | undefined,
	b: number | undefined,
): number | undefined => (a === undefined ? b : b === undefined ? a : a + b);

const mergeUsage = (a: LlmUsageRecord, b: LlmUsageRecord): LlmUsageRecord => {
	const cachedInputTokens = addOptional(
		a.cachedInputTokens,
		b.cachedInputTokens,
	);
	const reasoningTokens = addOptional(a.reasoningTokens, b.reasoningTokens);

	return {
		provider: a.provider,
		model: a.model,
		inputTokens: addNullable(a.inputTokens, b.inputTokens),
		outputTokens: addNullable(a.outputTokens, b.outputTokens),
		...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		completions: (a.completions ?? 1) + (b.completions ?? 1),
	};
};

/**
 * Collapse a log into one total per provider + model, in first-seen order.
 * A `null` count adds nothing, so a total is `null` only when every record
 * behind it was `null`. `completions` counts the calls folded in.
 */
export const foldLlmUsage = (
	records: readonly LlmUsageRecord[],
): readonly LlmUsageRecord[] => {
	const totals = new Map<string, LlmUsageRecord>();

	for (const record of records) {
		const key = JSON.stringify([record.provider, record.model]);
		const seen = totals.get(key);
		totals.set(
			key,
			seen === undefined
				? toLlmUsagePortValue({
						...record,
						completions: record.completions ?? 1,
					})
				: mergeUsage(seen, record),
		);
	}

	return [...totals.values()];
};
