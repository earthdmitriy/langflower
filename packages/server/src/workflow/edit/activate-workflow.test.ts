import { resolveWorkflowNodeDefinition } from '@langflower/common-nodes';
import type { WorkflowLoadedPayload } from '@langflower/shared/types/langflower-workflow.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LangflowerSession } from '../../session/langflower-session.js';
import type { ResolveNodeDefinition } from '../workflow-document.js';
import { WorkflowService } from '../workflow.service.js';
import { planWorkflowActivation } from './activate-workflow.js';
import type { WorkflowToolDeps } from './edit-workflow.js';

const resolveDefinition: ResolveNodeDefinition = resolveWorkflowNodeDefinition;

const document = (
	workflowId: string,
	name: string,
	nodes: WorkflowLoadedPayload['graph']['nodes'] = [],
): WorkflowLoadedPayload => ({
	workflowId,
	metadata: {
		name,
		createdAt: '2026-12-01T00:00:00.000Z',
		updatedAt: '2026-12-01T00:00:00.000Z',
	},
	graph: { viewport: { x: 0, y: 0, scale: 1 }, nodes, edges: [] },
});

const stringNode = (id: string) => ({
	id,
	type: 'common-string',
	params: {},
	inputs: { value: id },
	ui: { position: { x: 0, y: 0 } },
});

describe('planWorkflowActivation', () => {
	let projectDir: string | undefined;
	let session: LangflowerSession | undefined;

	afterEach(async () => {
		session?.dispose();
		session = undefined;
		if (projectDir !== undefined) {
			await fs.rm(projectDir, { recursive: true, force: true });
			projectDir = undefined;
		}
	});

	const setup = async (): Promise<WorkflowToolDeps> => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-activate-'));
		const workflowService = new WorkflowService(
			projectDir,
			resolveDefinition,
		);
		session = new LangflowerSession();
		return { session, workflowService, resolveDefinition };
	};

	it('refuses { create } — create with edit_workflow first', async () => {
		const deps = await setup();

		const plan = await planWorkflowActivation(deps, { create: 'New' });

		expect(plan.ok).toBe(false);
		if (!plan.ok) {
			expect(plan.text).toContain('edit_workflow');
		}
	});

	it('refuses non-string workflow arguments', async () => {
		const deps = await setup();

		const plan = await planWorkflowActivation(deps, 42);

		expect(plan.ok).toBe(false);
	});

	it('refuses "current" when nothing is open', async () => {
		const deps = await setup();

		const plan = await planWorkflowActivation(deps, 'current');

		expect(plan.ok).toBe(false);
		if (!plan.ok) {
			expect(plan.text).toContain('No workflow is open');
		}
	});

	it('refuses an unknown workflow and lists what exists', async () => {
		const deps = await setup();
		await deps.workflowService.save(document('alpha', 'Alpha'));

		const plan = await planWorkflowActivation(deps, 'nope');

		expect(plan.ok).toBe(false);
		if (!plan.ok) {
			expect(plan.text).toContain('No workflow "nope"');
			expect(plan.text).toContain('Alpha (alpha)');
		}
	});

	it('resolves a name case-insensitively to the saved file', async () => {
		const deps = await setup();
		await deps.workflowService.save(
			document('target', 'Target', [stringNode('s-1')]),
		);

		const plan = await planWorkflowActivation(deps, '  TARGET ');

		expect(plan).toEqual({
			ok: true,
			workflowId: 'target',
			name: 'Target',
			alreadyOpen: false,
		});
	});

	it('refuses unbound-dirty outgoing edits, naming the workflow', async () => {
		const deps = await setup();
		await deps.workflowService.save(document('outgoing', 'Outgoing'));
		await deps.workflowService.save(document('target', 'Target'));
		deps.session.activeWorkflow = document('outgoing', 'Outgoing');
		deps.session.activeWorkflowId = 'outgoing';
		deps.session.currentStatus = 'dirty';

		const plan = await planWorkflowActivation(deps, 'target');

		expect(plan.ok).toBe(false);
		if (!plan.ok) {
			expect(plan.text).toContain('"Outgoing"');
			expect(plan.text).toContain('Save or discard');
		}
	});

	it('allows dirty bound-session edits (autosaved)', async () => {
		const deps = await setup();
		await deps.workflowService.save(document('outgoing', 'Outgoing'));
		await deps.workflowService.save(document('target', 'Target'));
		deps.session.activeWorkflow = document('outgoing', 'Outgoing');
		deps.session.activeWorkflowId = 'outgoing';
		deps.session.binding = { kind: 'workflowSession', sessionId: 's-1' };
		deps.session.currentStatus = 'dirty';

		const plan = await planWorkflowActivation(deps, 'target');

		expect(plan.ok).toBe(true);
	});

	it('refuses a target that needs repair, listing dropped ids', async () => {
		const deps = await setup();
		await deps.workflowService.save(
			document('broken', 'Broken', [stringNode('keep')]),
		);
		// Raw write bypasses save validation: an unknown node type the
		// loader must drop (list still parses metadata).
		await fs.writeFile(
			path.join(projectDir!, '.langflower', 'workflows', 'broken.json'),
			JSON.stringify({
				metadata: document('broken', 'Broken').metadata,
				graph: {
					viewport: { x: 0, y: 0, scale: 1 },
					nodes: [
						stringNode('keep'),
						{
							id: 'ghost',
							type: 'no-such-type',
							params: {},
							inputs: {},
							ui: { position: { x: 0, y: 0 } },
						},
					],
					edges: [],
				},
			}),
			'utf8',
		);

		const plan = await planWorkflowActivation(deps, 'broken');

		expect(plan.ok).toBe(false);
		if (!plan.ok) {
			expect(plan.text).toContain('needs repair');
			expect(plan.text).toContain('nodes: ghost');
			expect(plan.text).toContain('edit_workflow');
		}
	});

	it('allows the already-open workflow (fresh session restart)', async () => {
		const deps = await setup();
		await deps.workflowService.save(
			document('open-one', 'Open One', [stringNode('s-1')]),
		);
		deps.session.activeWorkflow = document('open-one', 'Open One', [
			stringNode('s-1'),
		]);
		deps.session.activeWorkflowId = 'open-one';

		const plan = await planWorkflowActivation(deps, 'current');

		expect(plan).toEqual({
			ok: true,
			workflowId: 'open-one',
			name: 'Open One',
			alreadyOpen: true,
		});
	});

	it('refuses when the target file cannot load', async () => {
		const deps = await setup();
		await deps.workflowService.save(document('target', 'Target'));
		// Corrupt the graph after save so list still finds it but load fails.
		await fs.writeFile(
			path.join(projectDir!, '.langflower', 'workflows', 'target.json'),
			JSON.stringify({
				metadata: document('target', 'Target').metadata,
				graph: {
					viewport: { x: 0, y: 0, scale: 1 },
					nodes: 'not-an-array',
					edges: [],
				},
			}),
			'utf8',
		);

		const plan = await planWorkflowActivation(deps, 'target');

		expect(plan.ok).toBe(false);
		if (!plan.ok) {
			expect(plan.text).toContain('Nothing changed');
			expect(plan.text).toMatch(/graph|load/i);
		}
	});
});
