import { resolveWorkflowNodeDefinition } from '@langflower/common-nodes';
import type { WorkflowLoadedPayload } from '@langflower/shared/types/langflower-workflow.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LangflowerSession } from '../../session/langflower-session.js';
import { bindWorkflowToSessionEditor } from '../apply-editor-mutation.js';
import type { ResolveNodeDefinition } from '../workflow-document.js';
import { WorkflowService } from '../workflow.service.js';
import { editWorkflow, type WorkflowToolDeps } from './edit-workflow.js';
import { listWorkflows, readWorkflow } from './read-workflow.js';

const resolveDefinition: ResolveNodeDefinition = resolveWorkflowNodeDefinition;

const documentOf = (
	workflowId: string,
	name: string,
): WorkflowLoadedPayload => ({
	workflowId,
	metadata: {
		name,
		createdAt: '2026-12-01T00:00:00.000Z',
		updatedAt: '2026-12-01T00:00:00.000Z',
	},
	graph: {
		viewport: { x: 0, y: 0, scale: 1 },
		nodes: [
			{
				id: 'text',
				type: 'common-string',
				params: {},
				inputs: { value: 'hi' },
				ui: { position: { x: 0, y: 0 }, label: 'Text' },
			},
		],
		edges: [],
	},
});

describe('editWorkflow', () => {
	let projectDir: string;
	let deps: WorkflowToolDeps;

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-wf-edit-'));
		const workflowService = new WorkflowService(
			projectDir,
			resolveDefinition,
		);
		const session = new LangflowerSession();
		const open = documentOf('open', 'Open one');
		await workflowService.save(open);
		await workflowService.save(documentOf('other', 'Other one'));
		session.activeWorkflow = open;
		session.activeWorkflowId = open.workflowId;
		const bound = bindWorkflowToSessionEditor(
			session.runtime.editor,
			open,
			resolveDefinition,
		);
		expect(bound.ok).toBe(true);
		deps = {
			session,
			workflowService,
			resolveDefinition,
			gateShellWiring: async () => undefined,
		};
	});

	afterEach(async () => {
		await fs.rm(projectDir, { recursive: true, force: true });
	});

	const saved = async (workflowId: string) => {
		const loaded = await deps.workflowService.load({ workflowId });
		return loaded.ok ? loaded.document : undefined;
	};

	it('writes a workflow that is not open and leaves the open one alone', async () => {
		const result = await editWorkflow(deps, {
			workflow: 'other one',
			edits: [{ op: 'addNode', ref: 'show', type: 'common-preview' }],
		});

		expect(result).toMatchObject({ ok: true, fileChanged: true });
		expect(result.text).toContain('Saved "Other one" (other)');
		expect((await saved('other'))?.graph.nodes).toHaveLength(2);
		expect(deps.session.activeWorkflow?.graph.nodes).toHaveLength(1);
	});

	it('refuses a wire into a shell command when the shell wiring gate says no', async () => {
		const gated: unknown[] = [];
		const result = await editWorkflow(
			{
				...deps,
				gateShellWiring: async (types) => {
					gated.push(types);
					return {
						ok: false,
						text: 'Nothing changed. use edit_node',
					};
				},
			},
			{
				edits: [
					{ op: 'addNode', ref: 'sh', type: 'common-cli' },
					{ op: 'addWire', from: 'Text.value', to: 'sh.command' },
				],
			},
		);

		expect(result).toEqual({
			ok: false,
			text: 'Nothing changed. use edit_node',
		});
		expect(gated).toEqual([['common-cli']]);
		expect(deps.session.activeWorkflow?.graph.nodes).toHaveLength(1);
	});

	it('does not gate wires into other inputs', async () => {
		const gated: unknown[] = [];
		const result = await editWorkflow(
			{
				...deps,
				gateShellWiring: async (types) => {
					gated.push(types);
					return undefined;
				},
			},
			{
				edits: [
					{ op: 'addNode', ref: 'show', type: 'common-preview' },
					{ op: 'addWire', from: 'Text.value', to: 'show.input' },
				],
			},
		);

		expect(result.ok).toBe(true);
		expect(gated).toEqual([[]]);
	});

	it('changes the open workflow without saving it', async () => {
		const result = await editWorkflow(deps, {
			edits: [
				{ op: 'addNode', ref: 'show', type: 'common-preview' },
				{ op: 'addWire', from: 'Text.value', to: 'show.input' },
			],
		});

		expect(result).toMatchObject({ ok: true, openChanged: true });
		expect(result.text).toContain('Not saved; the user saves it.');
		expect(result.text).toMatch(/New node ids: show = \S+/);
		expect(deps.session.activeWorkflow?.graph.nodes).toHaveLength(2);
		expect(deps.session.activeWorkflow?.graph.edges).toHaveLength(1);
		expect(deps.session.runtime.editor.getEdges()).toHaveLength(1);
		expect((await saved('open'))?.graph.nodes).toHaveLength(1);
	});

	it('keeps the ids it reports, and the planned wire ids', async () => {
		const result = await editWorkflow(deps, {
			edits: [
				{ op: 'addNode', ref: 'show', type: 'common-preview' },
				{ op: 'addWire', from: 'Text.value', to: 'show.input' },
			],
		});

		const reported = /show = (\S+)/.exec(result.text)?.[1];
		const graph = deps.session.activeWorkflow?.graph;
		expect(graph?.nodes.map((node) => node.id)).toContain(reported);
		expect(graph?.edges.map((edge) => edge.edgeId)).toEqual(
			deps.session.runtime.editor.getEdges().map((edge) => edge.edgeId),
		);
		expect(graph?.edges[0]?.toNodeId).toBe(reported);
	});

	it('replaces a wire into a single input in one batch', async () => {
		await editWorkflow(deps, {
			edits: [
				{ op: 'addNode', ref: 'show', type: 'common-preview' },
				{
					op: 'addNode',
					ref: 'other',
					type: 'common-string',
					label: 'Other',
				},
				{ op: 'addWire', from: 'Text.value', to: 'show.input' },
			],
		});
		const show = deps.session.activeWorkflow?.graph.nodes.find(
			(node) => node.type === 'common-preview',
		);

		const result = await editWorkflow(deps, {
			edits: [
				{
					op: 'removeWire',
					from: 'Text.value',
					to: `${show!.id}.input`,
				},
				{ op: 'addWire', from: 'Other.value', to: `${show!.id}.input` },
			],
		});

		expect(result.ok).toBe(true);
		const edges = deps.session.runtime.editor.getEdges();
		expect(edges).toHaveLength(1);
		expect(edges[0]?.fromNodeId).not.toBe('text');
	});

	it('changes nothing when one edit fails', async () => {
		const result = await editWorkflow(deps, {
			edits: [
				{ op: 'addNode', ref: 'show', type: 'common-preview' },
				{ op: 'addWire', from: 'Text.value', to: 'show.nope' },
			],
		});

		expect(result.ok).toBe(false);
		expect(result.text).toMatch(/^Nothing changed\.\nedits\[1\]: /);
		expect(deps.session.activeWorkflow?.graph.nodes).toHaveLength(1);
		expect(deps.session.runtime.editor.getNodes()).toHaveLength(1);
	});

	it('creates a workflow', async () => {
		const result = await editWorkflow(deps, {
			workflow: { create: 'Fresh flow' },
			edits: [{ op: 'addNode', ref: 'a', type: 'common-string' }],
		});

		expect(result.text).toContain('Created "Fresh flow" (fresh-flow)');
		expect((await saved('fresh-flow'))?.graph.nodes).toHaveLength(1);
	});

	it('reads { create } sent as a JSON string', async () => {
		const result = await editWorkflow(deps, {
			workflow: '{"create": "String flow"}',
			edits: [{ op: 'addNode', ref: 'a', type: 'common-string' }],
		});

		expect(result.text).toContain('Created "String flow" (string-flow)');
	});

	it('lists the workflows when the name is unknown', async () => {
		const result = await editWorkflow(deps, {
			workflow: 'Missing',
			edits: [{ op: 'removeNode', node: 'Text' }],
		});

		expect(result.ok).toBe(false);
		expect(result.text).toContain('No workflow "Missing"');
		expect(result.text).toContain('Other one (other)');
	});
});

describe('read tools', () => {
	it('marks the open workflow and the calling agent', async () => {
		const projectDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'lf-wf-read-'),
		);
		try {
			const workflowService = new WorkflowService(
				projectDir,
				resolveDefinition,
			);
			const session = new LangflowerSession();
			const open = documentOf('open', 'Open one');
			await workflowService.save(open);
			session.activeWorkflow = open;
			session.activeWorkflowId = open.workflowId;
			const deps = { session, workflowService, resolveDefinition };

			expect((await listWorkflows(deps)).text).toBe(
				'- Open one (open) — open',
			);
			const read = await readWorkflow(deps, {}, 'text');
			expect(read.text).toContain(
				'- Text — id text, type common-string (you)',
			);
			expect(read.text).not.toContain('"hi"');
			expect(read.text).toContain(
				'Settings and input values: read_node.',
			);
		} finally {
			await fs.rm(projectDir, { recursive: true, force: true });
		}
	});
});
