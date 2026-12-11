import { resolveWorkflowNodeDefinition } from '@langflower/common-nodes';
import type { LangflowerConfig } from '@langflower/shared/types/langflower-config.js';
import type {
	WorkflowLoadedPayload,
	WorkflowNodePersisted,
} from '@langflower/shared/types/langflower-workflow.js';
import type { EdgeId, NodeId } from '@langflower/runtime';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LangflowerSession } from '../../session/langflower-session.js';
import { bindWorkflowToSessionEditor } from '../apply-editor-mutation.js';
import { WorkflowService } from '../workflow.service.js';
import { editNode, readNode, type EditNodeDeps } from './edit-node.js';

const config: LangflowerConfig = {};

const node = (
	id: string,
	type: string,
	extra: Partial<WorkflowNodePersisted> = {},
): WorkflowNodePersisted => ({
	id,
	type,
	params: {},
	inputs: {},
	ui: { position: { x: 0, y: 0 } },
	...extra,
});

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
			node('text', 'common-string', {
				inputs: { value: 'hi' },
				ui: { position: { x: 0, y: 0 }, label: 'Text' },
			}),
			node('copy', 'common-string', {
				inputs: { value: 'copy' },
				ui: { position: { x: 0, y: 200 }, label: 'Copy' },
			}),
			node('cmp', 'common-compare', {
				ui: { position: { x: 300, y: 0 } },
			}),
			node('crawl', 'common-crawl-tools'),
			node('shell', 'common-cli'),
			node('agent', 'common-fake-llm', {
				ui: { position: { x: 600, y: 0 }, label: 'Agent' },
			}),
		],
		edges: [
			{
				edgeId: 'e1' as EdgeId,
				fromNodeId: 'text' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'copy' as NodeId,
				toPort: ['value', 0],
			},
			{
				edgeId: 'e2' as EdgeId,
				fromNodeId: 'crawl' as NodeId,
				fromPort: ['tools', 0],
				toNodeId: 'agent' as NodeId,
				toPort: ['tools', 0],
			},
		],
	},
});

describe('read_node and edit_node', () => {
	let projectDir: string;
	let deps: EditNodeDeps;

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-node-edit-'));
		const workflowService = new WorkflowService(
			projectDir,
			resolveWorkflowNodeDefinition,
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
			resolveWorkflowNodeDefinition,
		);
		expect(bound.ok).toBe(true);
		deps = {
			session,
			workflowService,
			resolveDefinition: resolveWorkflowNodeDefinition,
			config,
		};
	});

	afterEach(async () => {
		await fs.rm(projectDir, { recursive: true, force: true });
	});

	const openNode = (id: string) =>
		deps.session.activeWorkflow?.graph.nodes.find((item) => item.id === id);

	it('stores a CLI command without consulting bash', async () => {
		const stored = await editNode(deps, {
			node: 'shell',
			inputs: { command: 'rm -rf x' },
		});

		expect(stored.ok).toBe(true);
		expect(openNode('shell')?.inputs['command']).toBe('rm -rf x');
	});

	it('names toolPermissions when the no-text gate refuses that edit', async () => {
		const refused = await editNode(
			{
				...deps,
				gateNoText: async () => ({
					ok: false,
					text: 'generic no-text refusal',
				}),
			},
			{
				node: 'agent',
				settings: { toolPermissions: { bash: 'allow' } },
			},
		);

		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.text).toContain('Nothing changed or run.');
			expect(refused.text).toContain(
				'settings.toolPermissions is a permission-table edit: a launch with no command text to check.',
			);
			expect(refused.text).toContain(
				'Your bash permission is not allow for every command',
			);
			expect(refused.text).not.toContain('Left unchanged:');
			expect(refused.text).not.toContain('generic no-text refusal');
		}
		expect(openNode('agent')?.params).toEqual({});
	});

	it('names rolePreset and the inputs the refused call left unchanged', async () => {
		const refused = await editNode(
			{
				...deps,
				gateNoText: async () => ({ ok: false, text: 'refused' }),
			},
			{
				node: 'agent',
				settings: { rolePreset: 'coder' },
				inputs: { systemPrompt: 'Be brief.' },
			},
		);

		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.text).toContain(
				'settings.rolePreset is a permission-table edit',
			);
			expect(refused.text).toContain(
				'Left unchanged: inputs.systemPrompt.',
			);
			expect(refused.text).not.toContain(
				'settings.rolePreset and settings.toolPermissions',
			);
		}
		expect(openNode('agent')?.params).toEqual({});
		expect(openNode('agent')?.inputs).toEqual({});
	});

	it('names both permission settings and the other fields left unchanged', async () => {
		const refused = await editNode(
			{
				...deps,
				gateNoText: async () => ({ ok: false, text: 'refused' }),
			},
			{
				node: 'agent',
				label: 'Reviewer',
				settings: {
					rolePreset: 'coder',
					toolPermissions: { bash: 'ask' },
					maxIterations: 4,
				},
			},
		);

		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.text).toContain(
				'settings.rolePreset and settings.toolPermissions are a permission-table edit',
			);
			expect(refused.text).toContain(
				'Left unchanged: label and settings.maxIterations.',
			);
		}
		expect(openNode('agent')?.ui.label).toBe('Agent');
		expect(openNode('agent')?.params).toEqual({});
	});

	it('applies a role preset when the no-text gate allows it', async () => {
		const result = await editNode(
			{ ...deps, gateNoText: async () => undefined },
			{ node: 'agent', settings: { rolePreset: 'plan' } },
		);

		expect(result.ok).toBe(true);
		expect(openNode('agent')?.params['rolePreset']).toBe('plan');
	});

	it('reads settings, the permission table and input values', async () => {
		const agent = await readNode(deps, { node: 'Agent' });

		expect(agent.ok).toBe(true);
		expect(agent.text).toContain('Agent — id agent, type common-fake-llm');
		expect(agent.text).toMatch(/- rolePreset .*: "custom" \(default\)/);
		expect(agent.text).toMatch(/- toolPermissions .*a decision per tool/);
		expect(agent.text).toMatch(/ {2}- crawl_fetch: \w+ \(may be /);

		const copy = await readNode(deps, { node: 'copy' });
		expect(copy.text).toContain(
			'- value — text: "copy"; wired from Text.value, so this value is not used',
		);
	});

	it('names the nodes when one is missing', async () => {
		const result = await readNode(deps, { node: 'Nobody' });

		expect(result.ok).toBe(false);
		expect(result.text).toMatch(/^No node "Nobody"\. Nodes: Text \(text\)/);
	});

	it('changes label, settings and permissions of the open workflow', async () => {
		const result = await editNode(deps, {
			node: 'Agent',
			label: 'Reviewer',
			settings: {
				maxIterations: 5,
				toolPermissions: { crawl_fetch: 'deny' },
			},
		});

		expect(result).toMatchObject({ ok: true, openChanged: true });
		expect(result.text).toContain(
			'label, settings.maxIterations, settings.toolPermissions. Not saved; the user saves it.',
		);
		const agent = openNode('agent');
		expect(agent?.ui.label).toBe('Reviewer');
		expect(agent?.params['maxIterations']).toBe(5);
		expect(agent?.params['toolPermissions']).toMatchObject({
			crawl_fetch: 'deny',
		});
		expect(deps.session.currentStatus).toBe('dirty');
	});

	it('applies a role preset before the other settings', async () => {
		const result = await editNode(deps, {
			node: 'agent',
			settings: { rolePreset: 'custom', maxIterations: 3 },
		});

		expect(result.ok).toBe(true);
		expect(openNode('agent')?.params).toMatchObject({
			rolePreset: 'custom',
			maxIterations: 3,
		});
	});

	it('sets an input value on the node as it is', async () => {
		const editor = deps.session.runtime.editor;
		const text = editor.getNode('text' as NodeId);

		const result = await editNode(deps, {
			node: 'Text',
			inputs: { value: 'new' },
		});

		expect(result.ok).toBe(true);
		expect(openNode('text')?.inputs).toEqual({ value: 'new' });
		expect(editor.getNode('text' as NodeId)).toBe(text);
	});

	it('says why each value does not fit and changes nothing', async () => {
		const result = await editNode(deps, {
			node: 'agent',
			settings: {
				size: 1,
				toolPermissions: { nope: 'allow', crawl_fetch: 'maybe' },
			},
		});
		const wired = await editNode(deps, {
			node: 'copy',
			inputs: { value: 'x', other: 1 },
		});
		const cmp = await editNode(deps, {
			node: 'cmp',
			settings: { op: 'nope' },
		});

		expect(result.ok).toBe(false);
		expect(result.text).toContain('common-fake-llm has no setting "size"');
		expect(result.text).toContain(
			'settings.toolPermissions: no tool "nope"',
		);
		expect(result.text).toContain(
			'settings.toolPermissions: crawl_fetch may be',
		);
		expect(wired.text).toContain(
			'inputs.value: a wire feeds this input. Remove the wire with edit_workflow first.',
		);
		expect(wired.text).toContain(
			'inputs.other: common-string has no input "other" that takes a value.',
		);
		expect(cmp.text).toMatch(/setting "op" must be one of "eq"/);
		expect(openNode('agent')?.params).toEqual({});
	});

	it('writes a workflow that is not open and leaves the open one alone', async () => {
		const result = await editNode(deps, {
			workflow: 'Other one',
			node: 'Text',
			inputs: { value: 'new' },
		});

		expect(result).toMatchObject({ ok: true, fileChanged: true });
		const loaded = await deps.workflowService.load({ workflowId: 'other' });
		expect(
			loaded.ok &&
				loaded.document.graph.nodes.find((item) => item.id === 'text')
					?.inputs,
		).toEqual({ value: 'new' });
		expect(openNode('text')?.inputs).toEqual({ value: 'hi' });
	});

	describe('during a run', () => {
		beforeEach(() => {
			deps.session.runnerStatus = 'running';
		});

		it('takes settings from the next step', async () => {
			const result = await editNode(deps, {
				node: 'Agent',
				settings: { maxIterations: 4 },
			});

			expect(result.ok).toBe(true);
			expect(result.text).toContain(
				'The node takes the new settings from its next step',
			);
			expect(openNode('agent')?.params['maxIterations']).toBe(4);
		});

		it('gives input values to the running node, without rebuilding it', async () => {
			const editor = deps.session.runtime.editor;
			const text = editor.getNode('text' as NodeId);
			const seen: unknown[] = [];
			const sub =
				text === false
					? undefined
					: text.inputs['value']?.value$.subscribe((value) =>
							seen.push(value),
						);

			const result = await editNode(deps, {
				node: 'Text',
				label: 'Words',
				inputs: { value: 'x' },
			});
			sub?.unsubscribe();

			expect(result.ok).toBe(true);
			expect(result.text).toContain(
				'The node gets the new input values now.',
			);
			expect(openNode('text')?.inputs).toEqual({ value: 'x' });
			expect(openNode('text')?.ui.label).toBe('Words');
			expect(editor.getNode('text' as NodeId)).toBe(text);
			expect(seen).toEqual(['hi', 'x']);
		});
	});
});
