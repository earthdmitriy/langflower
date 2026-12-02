import { describe, expect, it } from 'vitest';
import { isToolLogEntry } from './default-llm-ports.js';

describe('isToolLogEntry', () => {
	it('accepts a call line with a known status', () => {
		expect(
			isToolLogEntry({ callId: 'c1', status: 'generating', text: '⋯ a' }),
		).toBe(true);
		expect(
			isToolLogEntry({
				callId: 'c1',
				status: 'done',
				text: '← a: ok',
				files: [],
			}),
		).toBe(true);
	});

	it('rejects plain lines, file lines and unknown statuses', () => {
		expect(isToolLogEntry('→ a({})')).toBe(false);
		expect(isToolLogEntry({ text: 'note', files: [] })).toBe(false);
		expect(
			isToolLogEntry({ callId: 'c1', status: 'queued', text: 'x' }),
		).toBe(false);
		expect(isToolLogEntry(null)).toBe(false);
	});
});
