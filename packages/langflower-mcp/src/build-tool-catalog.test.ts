import { describe, expect, it } from 'vitest';
import {
	assertToolMetaCoverage,
	buildToolCatalog,
} from './build-tool-catalog.js';
import { listActionIntents } from './list-action-intents.js';
import { sanitizeToolName } from './sanitize-tool-name.js';

describe('buildToolCatalog', () => {
	it('covers every allowlisted action intent with codegen meta', () => {
		expect(() => assertToolMetaCoverage()).not.toThrow();
	});

	it('exposes workflow/runner tools and only the allowlisted editor intent', () => {
		const catalog = buildToolCatalog();
		const names = catalog.map((tool) => tool.name);

		expect(names).toContain('list_instances');
		expect(names).toContain('ensure_connected');
		const load = catalog.find(
			(tool) => tool.name === sanitizeToolName('workflow.load.requested'),
		);
		expect(load?.inputSchema['required']).toContain('instanceId');
		expect(names).toContain('wait_event');
		expect(names).not.toContain('wait_session_ready');
		expect(names).toContain(sanitizeToolName('workflow.load.requested'));
		expect(names).toContain(
			sanitizeToolName('workflowSession.create.requested'),
		);
		expect(names).toContain(sanitizeToolName('runner.start.requested'));
		expect(names.filter((name) => name.startsWith('editor_'))).toEqual([
			sanitizeToolName('editor.arrange.requested'),
		]);

		const actions = listActionIntents();
		expect(
			actions.filter((intent) => intent.startsWith('editor.')),
		).toEqual(['editor.arrange.requested']);
		expect(actions).toContain('workflow.load.requested');
		expect(actions).toContain('runner.permission.reply');
		expect(actions).toContain('runner.askUser.reply');
	});
});
