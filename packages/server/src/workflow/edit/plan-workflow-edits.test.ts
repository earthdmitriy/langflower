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
			{
				op: 'addNode',
				ref: 'more',
				type: 'common-string',
				inputs: { value: 'x' },
			},
			{ op: 'addWire', from: 'more.value', to: 'Show.input' },
		]);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const added = result.graph.nodes.find(
			(item) => item.type === 'common-string' && item.id !== 'text',
		);
		expect(added?.inputs).toEqual({ value: 'x' });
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

	it('sets the command of an MCP server', () => {
		const result = plan([
			{
				op: 'updateNode',
				node: 'mcp',
				inputs: { command: 'npx my-mcp' },
			},
		]);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(
			result.graph.nodes.find((item) => item.id === 'mcp')?.inputs,
		).toEqual({ command: 'npx my-mcp' });
	});

	it('says why each edit fails and changes nothing', () => {
		const result = plan([
			{ op: 'addNode', ref: 'x', type: 'no-such-type' },
			{ op: 'updateNode', node: 'Nobody', label: 'x' },
			{ op: 'addWire', from: 'Text.nope', to: 'Show.input' },
			{ op: 'addWire', from: 'Text.value', to: 'Show.input' },
			{ op: 'updateNode', node: 'Show', inputs: { input: 1 } },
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
			expect.stringMatching(
				/^edits\[4\]: common-preview has no input "input" that takes a value\./,
			),
		]);
	});

	it('checks settings against the node type', () => {
		expect(
			errorsOf(
				plan([
					{ op: 'updateNode', node: 'cmp', settings: { op: 'nope' } },
					{ op: 'updateNode', node: 'cmp', settings: { size: 1 } },
				]),
			),
		).toEqual([
			expect.stringMatching(
				/^edits\[0\]: setting "op" must be one of "eq"/,
			),
			'edits[1]: common-compare has no setting "size". Settings: op.',
		]);
		expect(
			plan([{ op: 'updateNode', node: 'cmp', settings: { op: 'eq' } }])
				.ok,
		).toBe(true);
	});

	it('refuses a value for a wired input', () => {
		const document = documentOf(
			[
				node('a', 'common-string', { inputs: { value: 'a' } }),
				node('b', 'common-string', { inputs: { value: 'b' } }),
			],
			[wire('e', 'a', 'value', 'b', 'value')],
		);

		expect(
			errorsOf(
				plan(
					[{ op: 'updateNode', node: 'b', inputs: { value: 'new' } }],
					'idle',
					document,
				),
			),
		).toEqual([
			'edits[0]: input "value" gets its value from the wire a.value → b.value. Remove the wire first.',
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

		it('takes settings for the next start', () => {
			const result = plan(
				[{ op: 'updateNode', node: 'cmp', settings: { op: 'eq' } }],
				'running',
			);

			expect(result.ok && result.edits[0]?.summary).toContain(
				'settings apply at the next start',
			);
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

		it('refuses other edits and says what is possible', () => {
			const errors = errorsOf(
				plan(
					[
						{ op: 'removeNode', node: 'Show' },
						{ op: 'updateNode', node: 'Text', label: 'Renamed' },
						{
							op: 'updateNode',
							node: 'Text',
							inputs: { value: 'x' },
						},
					],
					'running',
				),
			);

			expect(errors).toEqual([
				'edits[0]: removing a node is not possible while the workflow runs.',
				'edits[1]: renaming a node is not possible while the workflow runs.',
				'edits[2]: changing input values is not possible while the workflow runs.',
				expect.stringMatching(
					/^During a run you can add nodes and wires/,
				),
			]);
		});
	});
});
