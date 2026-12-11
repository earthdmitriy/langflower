import { describe, expect, it } from 'vitest';
import {
	permissionFactText,
	permissionVerdictSuffix,
} from './feed-item-presentation.js';

describe('permission feed text', () => {
	it('names a Foreman ask without dumping the payload', () => {
		expect(
			permissionFactText({
				summary: 'Allow bash: npm test?',
				rule: 'bash',
				pattern: '*',
				answerer: { kind: 'foreman', nodeId: 'foreman-1' },
			}),
		).toBe('bash matched «*». Allow bash: npm test? · Foreman foreman-1');
	});

	it('renders a grant as a sentence, not the reply object', () => {
		expect(
			permissionVerdictSuffix({
				runId: 'run-1',
				askId: 'ask-1',
				decision: 'allow',
			}),
		).toBe('');
		expect(
			permissionVerdictSuffix({
				decision: 'allow',
				toolId: 'bash',
				rule: 'bash',
				pattern: '*',
				answerer: { kind: 'foreman', nodeId: 'foreman-1' },
			}),
		).toBe(': bash «*» · Foreman foreman-1');
	});
});
