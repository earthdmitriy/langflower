import { describe, expect, it } from 'vitest';
import { parseRunOptions, RUN_EXIT_CODES } from './run-command.js';

describe('langflower run flags', () => {
	it('turns --input into a task with the default timeout', () => {
		expect(parseRunOptions({ input: 'fix it' })).toEqual({
			ok: true,
			timeoutMs: 1_800_000,
			input: { kind: 'task', text: 'fix it' },
		});
	});

	it('turns --session and --reply into a reply', () => {
		expect(
			parseRunOptions({
				session: 's-1',
				reply: 'review.requestChanges',
				text: 'shorter',
				timeout: '30',
			}),
		).toEqual({
			ok: true,
			timeoutMs: 30_000,
			input: {
				kind: 'reply',
				sessionId: 's-1',
				nodeId: 'review',
				portId: 'requestChanges',
				text: 'shorter',
			},
		});
	});

	it('refuses flags that do not make one call', () => {
		expect(parseRunOptions({}).ok).toBe(false);
		expect(parseRunOptions({ session: 's-1' }).ok).toBe(false);
		expect(parseRunOptions({ session: 's-1', reply: 'review' }).ok).toBe(
			false,
		);
		expect(
			parseRunOptions({ input: 'x', session: 's-1', reply: 'a.b' }).ok,
		).toBe(false);
		expect(parseRunOptions({ input: 'x', timeout: '0' }).ok).toBe(false);
		// --no-session is `session: false`, not a session id.
		expect(parseRunOptions({ input: 'x', session: false }).ok).toBe(true);
	});

	it('maps each outcome to its exit code', () => {
		expect(RUN_EXIT_CODES).toEqual({
			finished: 0,
			failed: 1,
			'needs-input': 2,
			timeout: 3,
			stalled: 1,
			refused: 4,
			stopped: 130,
		});
	});
});
