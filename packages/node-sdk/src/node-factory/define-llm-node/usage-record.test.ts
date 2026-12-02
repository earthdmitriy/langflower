import { describe, expect, it } from 'vitest';
import {
	foldLlmUsage,
	isLlmUsageRecord,
	toLlmUsagePortValue,
	UNKNOWN_LLM_USAGE,
} from './usage-record.js';

const base = {
	provider: 'p',
	model: 'm',
	inputTokens: 1,
	outputTokens: 2,
};

describe('isLlmUsageRecord', () => {
	it('accepts counts, nulls and the optional fields', () => {
		expect(isLlmUsageRecord(base)).toBe(true);
		expect(
			isLlmUsageRecord({
				...base,
				inputTokens: null,
				outputTokens: null,
			}),
		).toBe(true);
		expect(
			isLlmUsageRecord({
				...base,
				cachedInputTokens: 1,
				reasoningTokens: 0,
			}),
		).toBe(true);
	});

	it('rejects a missing id, a bad count and a non-object', () => {
		expect(isLlmUsageRecord({ ...base, provider: undefined })).toBe(false);
		expect(isLlmUsageRecord({ ...base, inputTokens: -1 })).toBe(false);
		expect(isLlmUsageRecord({ ...base, outputTokens: 1.5 })).toBe(false);
		expect(isLlmUsageRecord({ ...base, inputTokens: undefined })).toBe(
			false,
		);
		expect(isLlmUsageRecord({ ...base, cachedInputTokens: 'x' })).toBe(
			false,
		);
		expect(isLlmUsageRecord(null)).toBe(false);
		expect(isLlmUsageRecord('usage')).toBe(false);
	});
});

describe('toLlmUsagePortValue', () => {
	it('drops the chunk kind and omits absent optional fields', () => {
		expect(
			toLlmUsagePortValue({ kind: 'usage', ...base } as typeof base),
		).toEqual(base);
	});
});

describe('foldLlmUsage', () => {
	it('returns an empty log unchanged', () => {
		expect(foldLlmUsage([])).toEqual([]);
	});

	it('totals per provider and model, in first-seen order', () => {
		expect(
			foldLlmUsage([
				{ ...base, cachedInputTokens: 1 },
				{ ...base, model: 'other', inputTokens: 5, outputTokens: 5 },
				{ ...base, inputTokens: 10, reasoningTokens: 3 },
			]),
		).toEqual([
			{
				...base,
				inputTokens: 11,
				outputTokens: 4,
				cachedInputTokens: 1,
				reasoningTokens: 3,
				completions: 2,
			},
			{
				...base,
				model: 'other',
				inputTokens: 5,
				outputTokens: 5,
				completions: 1,
			},
		]);
	});

	it('adds nothing for a null count and stays null only when all are null', () => {
		const nulls = { ...base, inputTokens: null, outputTokens: null };

		expect(foldLlmUsage([nulls, nulls])).toEqual([
			{ ...nulls, completions: 2 },
		]);
		expect(foldLlmUsage([nulls, base])).toEqual([
			{ ...base, completions: 2 },
		]);
	});

	it('folds an already folded log without losing the completions count', () => {
		const once = foldLlmUsage([base, base]);

		expect(foldLlmUsage([...once, base])).toEqual([
			{ ...base, inputTokens: 3, outputTokens: 6, completions: 3 },
		]);
	});

	it('produces records the guard accepts', () => {
		expect(foldLlmUsage([base, base]).every(isLlmUsageRecord)).toBe(true);
	});
});

describe('UNKNOWN_LLM_USAGE', () => {
	it('is null counts', () => {
		expect(UNKNOWN_LLM_USAGE).toEqual({
			inputTokens: null,
			outputTokens: null,
		});
	});
});
