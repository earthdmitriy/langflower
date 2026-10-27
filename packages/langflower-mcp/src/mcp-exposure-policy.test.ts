import { langflowerWsConfig } from '@langflower/shared/langflower-bus-config.js';
import { describe, expect, it } from 'vitest';
import { listActionIntents } from './list-action-intents.js';
import {
	ACTION_INTENT_ALLOWLIST,
	OBSERVE_EVENT_KEYS,
} from './mcp-exposure-policy.js';

describe('mcp-exposure-policy', () => {
	it('every OBSERVE_EVENT_KEYS member is a fromServerToClient key', () => {
		const keys = Object.keys(langflowerWsConfig.fromServerToClient);

		for (const event of OBSERVE_EVENT_KEYS) {
			expect(keys).toContain(event);
		}
	});

	it('listActionIntents stays in workflow / session / runner plus the allowlist', () => {
		const intents = listActionIntents();

		expect(intents).toContain('workflowSession.create.requested');
		expect(intents).toContain('editor.arrange.requested');
		expect(
			intents.filter((intent) => intent.startsWith('editor.')),
		).toEqual([...ACTION_INTENT_ALLOWLIST]);
		expect(
			intents.every(
				(intent) =>
					intent.startsWith('workflow.') ||
					intent.startsWith('workflowSession.') ||
					intent.startsWith('runner.') ||
					(ACTION_INTENT_ALLOWLIST as readonly string[]).includes(
						intent,
					),
			),
		).toBe(true);
	});
});
