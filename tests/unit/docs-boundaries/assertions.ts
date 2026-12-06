/**
 * Repo-level assertions for docs-boundaries.
 * A failure must name the actual failing docs and lines: the quiet runner
 * (build/lib/format-error.mjs) keeps only the first AssertionError line,
 * so the custom expect message is a single line of rule + trigger.
 * The compared value stays the full formatted reminders for --details.
 */

import { expect } from 'vitest';
import { formatReminder, type Finding } from './reminder.js';

const MAX_SUMMARY = 10;

const findingSummary = (findings: readonly Finding[]): string => {
	const parts = findings
		.slice(0, MAX_SUMMARY)
		.map((finding) => `[${finding.ruleId}] ${finding.trigger}`);
	const rest = findings.length - parts.length;
	if (rest > 0) {
		parts.push(
			`(+${rest} more — node build/test.mjs --docs-boundaries --details)`,
		);
	}
	return parts.join(' | ');
};

export const expectNoFindings = (findings: readonly Finding[]): void => {
	expect(findings.map(formatReminder), findingSummary(findings)).toEqual([]);
};
