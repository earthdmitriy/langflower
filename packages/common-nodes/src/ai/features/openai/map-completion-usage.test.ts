import { describe, expect, it } from 'vitest';
import {
	isStreamOptionsRejection,
	mapCompletionUsage,
} from './map-completion-usage.js';

describe('mapCompletionUsage', () => {
	it('maps prompt and completion tokens', () => {
		expect(
			mapCompletionUsage({ prompt_tokens: 12, completion_tokens: 5 }),
		).toEqual({ inputTokens: 12, outputTokens: 5 });
	});

	it('maps cached and reasoning tokens when reported', () => {
		expect(
			mapCompletionUsage({
				prompt_tokens: 12,
				completion_tokens: 5,
				prompt_tokens_details: { cached_tokens: 8 },
				completion_tokens_details: { reasoning_tokens: 3 },
			}),
		).toEqual({
			inputTokens: 12,
			outputTokens: 5,
			cachedInputTokens: 8,
			reasoningTokens: 3,
		});
	});

	it('keeps null for a figure the provider did not give', () => {
		expect(mapCompletionUsage({ prompt_tokens: 12 })).toEqual({
			inputTokens: 12,
			outputTokens: null,
		});
		expect(mapCompletionUsage({ prompt_tokens: -1 })).toEqual({
			inputTokens: null,
			outputTokens: null,
		});
	});

	it('reports unknown when there is no usage object', () => {
		expect(mapCompletionUsage(undefined)).toEqual({
			inputTokens: null,
			outputTokens: null,
		});
		expect(mapCompletionUsage(null)).toEqual({
			inputTokens: null,
			outputTokens: null,
		});
	});
});

describe('isStreamOptionsRejection', () => {
	it('recognises a 400 that names stream_options', () => {
		expect(
			isStreamOptionsRejection({
				status: 400,
				message: "Unknown parameter: 'stream_options'",
			}),
		).toBe(true);
	});

	it('does not swallow other failures', () => {
		expect(
			isStreamOptionsRejection({
				status: 401,
				message: 'stream_options',
			}),
		).toBe(false);
		expect(
			isStreamOptionsRejection({ status: 400, message: 'bad model' }),
		).toBe(false);
		expect(isStreamOptionsRejection(new Error('boom'))).toBe(false);
		expect(isStreamOptionsRejection(undefined)).toBe(false);
	});
});
