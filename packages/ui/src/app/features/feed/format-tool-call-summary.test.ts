import { describe, expect, it } from 'vitest';
import {
	formatToolCallBody,
	formatToolCallSummary,
} from './format-tool-call-summary';

describe('formatToolCallSummary', () => {
	it('shows name and a one-line args preview', () => {
		expect(
			formatToolCallSummary({ name: 'read', args: '{"path":"a"}' }),
		).toBe('read({"path":"a"})');
	});

	it('shows the progress label while arguments are generating', () => {
		const call = {
			name: 'write',
			args: '',
			callId: 'c1',
			generating: 'generating arguments (14.2 KB, 55 s)',
		};
		expect(formatToolCallSummary(call)).toBe(
			'write — generating arguments (14.2 KB, 55 s)',
		);
		expect(formatToolCallBody(call)).toBe(
			'generating arguments (14.2 KB, 55 s)',
		);
	});
});
