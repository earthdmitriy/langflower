import { resolveWorkflowNodeDefinition } from '@langflower/common-nodes';
import { defineToolRegistrations } from '@langflower/node-sdk';
import type { EdgeId, NodeId, RuntimeEdge } from '@langflower/runtime';
import type {
	WorkflowLoadedPayload,
	WorkflowNodePersisted,
} from '@langflower/shared/types/langflower-workflow.js';
import { describe, expect, it } from 'vitest';
import type { ResolveNodeDefinition } from '../workflow-document.js';
import { planWorkflowEdits, type EditTarget } from './plan-workflow-edits.js';
import type { WorkflowEdit } from './workflow-edit.js';

const toolPack = defineToolRegistrations({
	type: 'test-tools',
	displayName: 'Test tools',
	category: 'Tools',
	tools: [
		{
			toolId: 'echo',
			description: 'Echo',
			inputSchema: { type: 'object' },
			handler: async () => 'ok',
		},
	],
});

const resolveDefinition: ResolveNodeDefinition = (node) =>
	node.type === toolPack.type
		? toolPack
		: resolveWorkflowNodeDefinition(node);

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

const wire = (
	edgeId: string,
	from: string,
	fromPort: string,
	to: string,
	toPort: string,
): RuntimeEdge => ({
	edgeId: edgeId as EdgeId,
	fromNodeId: from as NodeId,
	fromPort: [fromPort, 0],
	toNodeId: to as NodeId,
	toPort: [toPort, 0],
});

const documentOf = (
	nodes: readonly WorkflowNodePersisted[],
	edges: readonly RuntimeEdge[] = [],
): WorkflowLoadedPayload => ({
	workflowId: 'wf',
	metadata: {
		name: 'Wf',
		createdAt: '2026-12-01T00:00:00.000Z',
		updatedAt: '2026-12-01T00:00:00.000Z',
	},
	graph: { viewport: { x: 0, y: 0, scale: 1 }, nodes, edges },
});

const base = (): WorkflowLoadedPayload =>
	documentOf(
		[
			node('text', 'common-string', {
				inputs: { value: 'hi' },
				ui: { position: { x: 0, y: 0 }, label: 'Text' },
			}),
			node('show', 'common-preview', {
				ui: { position: { x: 300, y: 0 }, label: 'Show' },
			}),
			node('agent', 'common-fake-llm', {
				ui: { position: { x: 600, y: 0 }, label: 'Agent' },
			}),
			node('mcp', 'common-mcp-stdio', { inputs: { command: '' } }),
			node('cmp', 'common-compare'),
		],
		[wire('e1', 'text', 'value', 'show', 'input')],
	);

const plan = (
	edits: readonly WorkflowEdit[],
	target: EditTarget = 'idle',
	document: WorkflowLoadedPayload = base(),
) => planWorkflowEdits({ document, edits, resolveDefinition, target });

const errorsOf = (result: ReturnType<typeof plan>): readonly string[] =>
	result.ok ? [] : result.errors;

describe('planWorkflowEdits', () => {
	it('adds a node and wires it by its ref in the same batch', () => {
		const result = plan([
			{ op: 'removeWire', from: 'Text.value', to: 'Show.input' },
			{ op: 'addNode', ref: 'more', type: 'common-string' },
			{ op: 'addWire', from: 'more.value', to: 'Show.input' },
		]);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		// The ref is the node id, so later calls can name it the same way.
		const added = result.graph.nodes.find((item) => item.id === 'more');
		expect(added?.type).toBe('common-string');
		expect(added?.ui.position.x).toBeGreaterThan(600);
		expect(result.graph.edges).toEqual([
			expect.objectContaining({
				fromNodeId: added?.id,
				toNodeId: 'show',
			}),
		]);
		expect(result.edits.map((edit) => edit.op)).toEqual([
			'removeWire',
			'addNode',
			'addWire',
		]);
	});

	it('refuses a ref that is taken or does not read as an id', () => {
		expect(
			errorsOf(
				plan([
					{ op: 'addNode', ref: 'text', type: 'common-string' },
					{ op: 'addNode', ref: 'my node.x', type: 'common-string' },
				]),
			),
		).toEqual([
			'edits[0]: ref "text" is already used. Give each new node its own ref.',
			'edits[1]: ref "my node.x" becomes the node id; use letters, digits, "-" and "_" only.',
		]);
	});

	it('says why each edit fails and changes nothing', () => {
		const result = plan([
			{ op: 'addNode', ref: 'x', type: 'no-such-type' },
			{ op: 'removeNode', node: 'Nobody' },
			{ op: 'addWire', from: 'Text.nope', to: 'Show.input' },
			{ op: 'addWire', from: 'Text.value', to: 'Show.input' },
		]);

		expect(errorsOf(result)).toEqual([
			'edits[0]: unknown node type "no-such-type". Call describe_node_types to list the types.',
			expect.stringMatching(
				/^edits\[1\]: no node "Nobody"\. Nodes: Text \(text\), Show \(show\)/,
			),
			expect.stringMatching(
				/^edits\[2\]: Text \(type common-string\) has no output "nope"\. Outputs: value/,
			),
			'edits[3]: input Show.input already has the wire Text.value → Show.input. Remove it first, or wire to another input.',
		]);
	});

	describe('during a run', () => {
		it('adds a tool pack and wires it to an agent', () => {
			const result = plan(
				[
					{ op: 'addNode', ref: 't', type: 'test-tools' },
					{ op: 'addWire', from: 't.tools', to: 'Agent.tools' },
				],
				'running',
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.edits.map((edit) => edit.summary)).toEqual([
				expect.stringContaining('added'),
				expect.stringContaining('(live now)'),
			]);
		});

		it('inserts a node between two wired nodes, live now', () => {
			const result = plan(
				[
					{
						op: 'removeWire',
						from: 'Text.value',
						to: 'Show.input',
					},
					{ op: 'addNode', ref: 'pass', type: 'common-string' },
					{ op: 'addWire', from: 'Text.value', to: 'pass.value' },
					{ op: 'addWire', from: 'pass.value', to: 'Show.input' },
				],
				'running',
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(
				result.edits.every((edit) =>
					edit.summary.endsWith('(live now)'),
				),
			).toBe(true);
		});

		it('removes a node; the run decides when the batch is applied', () => {
			const result = plan(
				[{ op: 'removeNode', node: 'Show' }],
				'running',
			);

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.edits.map((edit) => edit.summary)).toEqual([
				'removed Show and its wires (live now)',
			]);
		});
	});
});
