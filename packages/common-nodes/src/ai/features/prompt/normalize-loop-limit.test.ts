import { describe, expect, it } from 'vitest';
import { normalizeLoopLimit } from './normalize-loop-limit.js';

describe('normalizeLoopLimit', () => {
	it('is unlimited for 0, unset and invalid values', () => {
		expect(
			[0, undefined, -1, Number.NaN, 'x'].map(normalizeLoopLimit),
		).toEqual([0, 0, 0, 0, 0]);
	});

	it('keeps a positive limit, floored', () => {
		expect([3.9, 10_000, '7'].map(normalizeLoopLimit)).toEqual([
			3, 10_000, 7,
		]);
	});
});
