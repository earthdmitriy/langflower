import { describe, expect, it } from 'vitest';
import { toShellLine } from './command-events.js';

describe('toShellLine', () => {
	it('chains lines with && and drops blank lines', () => {
		expect(
			toShellLine(
				'npm run format\n\n  npm run typecheck  \r\nnpm test\n',
			),
		).toBe('npm run format && npm run typecheck && npm test');
	});

	it('keeps an operator a line already ends with', () => {
		expect(toShellLine('npm run build &&\nnpm test ||\necho failed')).toBe(
			'npm run build && npm test || echo failed',
		);
		expect(toShellLine('git log --oneline |\nhead -5')).toBe(
			'git log --oneline | head -5',
		);
	});

	it('leaves a one-line chain as it is', () => {
		expect(toShellLine('a && b && c')).toBe('a && b && c');
	});
});
