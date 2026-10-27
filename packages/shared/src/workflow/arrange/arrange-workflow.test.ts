import type { EdgeId, NodeId } from '@langflower/runtime';
import { describe, expect, it } from 'vitest';
import type {
	WorkflowNodePersisted,
	WorkflowPersistedGraph,
} from '../../types/langflower-workflow.js';
import type { ArrangeCatalog, ArrangeNodeInfo } from './arrange-types.js';
import { arrangeWorkflow } from './arrange-workflow.js';
import { buildNodeGeometry } from './node-geometry.js';
import { measureLayout } from './layout-metrics.js';

const node = (
	id: string,
	x = 0,
	y = 0,
	size?: { readonly width: number; readonly height: number },
): WorkflowNodePersisted => ({
	id,
	type: 'test-node',
	params: {},
	inputs: {},
	ui: { position: { x, y, ...(size ?? {}) } },
});

const edge = (
	from: string,
	to: string,
	fromPort = 'out',
	toPort = 'in',
	toSlot = 0,
): WorkflowPersistedGraph['edges'][number] => ({
	edgeId: `${from}.${fromPort}->${to}.${toPort}#${toSlot}` as EdgeId,
	fromNodeId: from as NodeId,
	fromPort: [fromPort, 0],
	toNodeId: to as NodeId,
	toPort: [toPort, toSlot],
});

const graphOf = (
	nodes: readonly WorkflowNodePersisted[],
	edges: WorkflowPersistedGraph['edges'],
): WorkflowPersistedGraph => ({
	viewport: { x: 0, y: 0, scale: 1 },
	nodes,
	edges,
});

const arranged = (
	graph: WorkflowPersistedGraph,
	catalog?: ArrangeCatalog,
): WorkflowPersistedGraph => {
	const result = arrangeWorkflow(graph, catalog);
	if (!result.ok) {
		throw new Error(result.message);
	}
	return result.graph;
};

const positions = (
	graph: WorkflowPersistedGraph,
): ReadonlyMap<string, { readonly x: number; readonly y: number }> =>
	new Map(
		graph.nodes.map((n) => [
			n.id,
			{ x: n.ui.position.x, y: n.ui.position.y },
		]),
	);

const at = (
	graph: WorkflowPersistedGraph,
	id: string,
): { readonly x: number; readonly y: number } => {
	const place = positions(graph).get(id);
	if (place === undefined) {
		throw new Error(`no node ${id}`);
	}
	return place;
};

const overlaps = (
	graph: WorkflowPersistedGraph,
	catalog?: ArrangeCatalog,
): number => {
	const geometry = new Map(
		graph.nodes.map((n) => [
			n.id,
			buildNodeGeometry(n, catalog?.get(n.type), graph.edges),
		]),
	);
	return measureLayout(positions(graph), geometry, graph.edges).overlaps;
};

const reversed = (graph: WorkflowPersistedGraph): WorkflowPersistedGraph => ({
	...graph,
	nodes: [...graph.nodes].reverse(),
	edges: [...graph.edges].reverse(),
});

/** Invariants every arrangement must satisfy. */
const expectSound = (
	graph: WorkflowPersistedGraph,
	catalog?: ArrangeCatalog,
): WorkflowPersistedGraph => {
	const once = arranged(graph, catalog);
	expect(overlaps(once, catalog)).toBe(0);
	expect(arranged(once, catalog)).toEqual(once);
	expect(positions(arranged(reversed(graph), catalog))).toEqual(
		positions(once),
	);
	return once;
};

const info = (
	inputs: readonly {
		readonly id: string;
		readonly multi?: 'merge';
		readonly inline?: 'text' | 'text-multiline';
	}[],
	outputs: readonly string[],
): ArrangeNodeInfo => ({
	inputsConfigs: inputs.map((input) => ({
		dir: 'in',
		portId: input.id,
		wireType: 'any',
		mode: input.multi ?? 'single',
		...(input.multi === undefined ? {} : { multi: input.multi }),
		...(input.inline === undefined ? {} : { inline: input.inline }),
	})),
	outputsConfigs: outputs.map((id) => ({
		dir: 'out',
		portId: id,
		wireType: 'any',
	})),
	bypassPorts: {},
});

describe('arrangeWorkflow', () => {
	it('lays a chain out left to right without overlaps', () => {
		const graph = graphOf(
			[node('a'), node('b'), node('c')],
			[edge('a', 'b'), edge('b', 'c')],
		);
		const result = expectSound(graph);
		expect(at(result, 'a').x).toBeLessThan(at(result, 'b').x);
		expect(at(result, 'b').x).toBeLessThan(at(result, 'c').x);
	});

	it('keeps independent chains apart', () => {
		const result = expectSound(
			graphOf(
				[node('a'), node('b'), node('x'), node('y')],
				[edge('a', 'b'), edge('x', 'y')],
			),
		);
		expect(overlaps(result)).toBe(0);
	});

	it('does not touch sizes, params, edges or viewport', () => {
		const sized = node('a', 50, 50, { width: 400, height: 300 });
		const graph = graphOf([sized, node('b', 50, 50)], [edge('a', 'b')]);
		const result = arranged(graph);
		expect(result.edges).toEqual(graph.edges);
		expect(result.viewport).toEqual(graph.viewport);
		const arrangedA = result.nodes.find((n) => n.id === 'a');
		expect(arrangedA?.ui.position.width).toBe(400);
		expect(arrangedA?.ui.position.height).toBe(300);
	});

	it('keeps the bounding-box corner of the input', () => {
		const result = arranged(
			graphOf(
				[node('a', 500, 700), node('b', 900, 900)],
				[edge('a', 'b')],
			),
		);
		const xs = result.nodes.map((n) => n.ui.position.x);
		const ys = result.nodes.map((n) => n.ui.position.y);
		expect(Math.min(...xs)).toBe(500);
		expect(Math.min(...ys)).toBe(700);
	});

	it('is idempotent when the input corner is not a whole pixel', () => {
		const graph = graphOf(
			[node('a', 40.5, 10.25), node('b', 400.7, 99.9)],
			[edge('a', 'b')],
		);
		expectSound(graph);
	});

	it('places the return node of a loop below the main flow', () => {
		const catalog: ArrangeCatalog = new Map([
			[
				'test-node',
				info(
					[{ id: 'in', multi: 'merge' }, { id: 'feedback' }],
					['out'],
				),
			],
		]);
		const graph = graphOf(
			[node('start'), node('agent'), node('review')],
			[
				edge('start', 'agent'),
				edge('agent', 'review'),
				edge('review', 'agent', 'out', 'feedback'),
			],
		);
		const result = expectSound(graph, catalog);
		expect(at(result, 'review').y).toBeGreaterThan(at(result, 'agent').y);
		expect(at(result, 'start').x).toBeLessThan(at(result, 'agent').x);
		expect(at(result, 'review').x).toBeGreaterThanOrEqual(
			at(result, 'agent').x,
		);
	});

	it('keeps a nested loop inside its parent loop and lanes below both', () => {
		// outer: plan -> coder -> gate -> plan; inner: coder <-> check
		const graph = graphOf(
			[
				node('goal'),
				node('plan'),
				node('coder'),
				node('check'),
				node('gate'),
				node('done'),
			],
			[
				edge('goal', 'plan'),
				edge('plan', 'coder'),
				edge('coder', 'check'),
				edge('check', 'coder', 'out', 'fix'),
				edge('coder', 'gate'),
				edge('gate', 'plan', 'out', 'feedback'),
				edge('gate', 'done', 'accepted', 'in'),
			],
		);
		const result = expectSound(graph);
		expect(at(result, 'goal').x).toBeLessThan(at(result, 'plan').x);
		expect(at(result, 'gate').y).toBeGreaterThan(at(result, 'plan').y);
		expect(at(result, 'check').y).toBeGreaterThan(at(result, 'coder').y);
		expect(at(result, 'done').x).toBeGreaterThan(at(result, 'plan').x);
	});

	it('handles a three-node cycle and a self-loop', () => {
		const result = expectSound(
			graphOf(
				[node('a'), node('b'), node('c')],
				[
					edge('a', 'b'),
					edge('b', 'c'),
					edge('c', 'a', 'out', 'back'),
					edge('b', 'b', 'out', 'self'),
				],
			),
		);
		expect(result.nodes).toHaveLength(3);
	});

	it('spreads a fan-in hub next to its consumers', () => {
		const result = expectSound(
			graphOf(
				[node('hub'), node('c1'), node('c2'), node('c3')],
				[edge('hub', 'c1'), edge('hub', 'c2'), edge('hub', 'c3')],
			),
		);
		const hub = at(result, 'hub');
		for (const id of ['c1', 'c2', 'c3']) {
			expect(at(result, id).x).toBeGreaterThan(hub.x);
		}
		expect(
			new Set(['c1', 'c2', 'c3'].map((id) => at(result, id).y)).size,
		).toBe(3);
	});

	it('orders targets by the source port row to avoid a crossing', () => {
		const catalog: ArrangeCatalog = new Map([
			['test-node', info([{ id: 'in' }], ['first', 'second'])],
		]);
		const graph = graphOf(
			[node('src'), node('low'), node('high')],
			[edge('src', 'low', 'second'), edge('src', 'high', 'first')],
		);
		const result = expectSound(graph, catalog);
		expect(at(result, 'high').y).toBeLessThan(at(result, 'low').y);
	});

	it('grows a node by its modelled rows so neighbours do not overlap it', () => {
		const catalog: ArrangeCatalog = new Map([
			[
				'test-node',
				info(
					[
						{ id: 'in', inline: 'text-multiline' },
						{ id: 'tools', multi: 'merge' },
					],
					['out'],
				),
			],
		]);
		const tall = buildNodeGeometry(node('t'), catalog.get('test-node'), []);
		const plain = buildNodeGeometry(node('t'), undefined, []);
		expect(tall.height).toBeGreaterThan(plain.height);
		expectSound(
			graphOf(
				[node('s'), node('t'), node('u')],
				[
					edge('s', 't'),
					edge('s', 'u'),
					edge('t', 'u', 'out', 'tools'),
				],
			),
			catalog,
		);
	});

	it('arranges even a tidy, crossing-free layout', () => {
		const tidy = graphOf(
			[node('a', 0, 0), node('b', 700, 0)],
			[edge('a', 'b')],
		);
		const result = arrangeWorkflow(tidy);

		expect(result.ok && result.report.before.crossings).toBe(0);
		expect(result.ok && result.report.movedNodeIds).toEqual(['b']);
	});

	it('returns an empty graph unchanged', () => {
		const graph = graphOf([], []);
		expect(arranged(graph)).toEqual(graph);
	});

	it('rejects duplicate node ids and dangling edges', () => {
		const duplicate = arrangeWorkflow(graphOf([node('a'), node('a')], []));
		expect(duplicate.ok).toBe(false);
		const dangling = arrangeWorkflow(
			graphOf([node('a')], [edge('a', 'z')]),
		);
		expect(dangling.ok).toBe(false);
	});
});

describe('arrangeWorkflow: agents dialog shape', () => {
	const catalog: ArrangeCatalog = new Map([
		['chat', info([], ['message', 'text'])],
		[
			'agent',
			info(
				[{ id: 'userPrompt' }, { id: 'feedback', multi: 'merge' }],
				['response'],
			),
		],
		[
			'critique',
			info(
				[{ id: 'assignment' }, { id: 'packet' }],
				['feedback', 'response'],
			),
		],
		['gate', info([{ id: 'result' }], ['feedback', 'response'])],
		['done', info([{ id: 'value' }], [])],
	]);
	const typed = (id: string, type: string): WorkflowNodePersisted => ({
		...node(id),
		type,
	});

	const graph = graphOf(
		[
			typed('chat', 'chat'),
			typed('proposer', 'agent'),
			typed('critique', 'critique'),
			typed('review', 'gate'),
			typed('done', 'done'),
		],
		[
			edge('chat', 'proposer', 'message', 'userPrompt'),
			edge('proposer', 'critique', 'response', 'packet'),
			edge('chat', 'critique', 'text', 'assignment'),
			edge('critique', 'proposer', 'feedback', 'feedback', 0),
			edge('critique', 'review', 'response', 'result'),
			edge('review', 'proposer', 'feedback', 'feedback', 1),
			edge('review', 'done', 'response', 'value'),
		],
	);

	it('enters the loop through the agent and returns through its feedback port', () => {
		const result = expectSound(graph, catalog);
		expect(at(result, 'chat').x).toBeLessThan(at(result, 'proposer').x);
		expect(at(result, 'proposer').x).toBeLessThan(at(result, 'critique').x);
		expect(at(result, 'review').y).toBeGreaterThan(
			at(result, 'critique').y,
		);
		expect(at(result, 'done').x).toBeGreaterThan(at(result, 'proposer').x);
	});
});
