import type {
	WorkflowNodePersisted,
	WorkflowPersistedGraph,
} from '../../types/langflower-workflow.js';
import type { ArrangeCatalog, ArrangeResult } from './arrange-types.js';
import { layoutBlock, type LanePlacement } from './block-layout.js';
import { measureLayout, type Placement } from './layout-metrics.js';
import { buildNodeGeometry } from './node-geometry.js';
import { weaklyConnectedComponents } from './strongly-connected.js';

const LANE_PLACEMENTS: readonly LanePlacement[] = ['under', 'beside'];

/** Vertical space between independent chains of the same workflow. */
const COMPONENT_GAP = 96;

const positionOf = (node: WorkflowNodePersisted): Placement => ({
	x: node.ui.position.x,
	y: node.ui.position.y,
});

const withPosition = (
	node: WorkflowNodePersisted,
	placement: Placement,
): WorkflowNodePersisted => ({
	...node,
	ui: {
		...node.ui,
		position: { ...node.ui.position, x: placement.x, y: placement.y },
	},
});

/**
 * Arrange every node of a workflow: no overlaps, loops kept together with
 * return nodes in a lane below, wires reading left to right.
 *
 * Pure and deterministic: the same graph (node/edge order irrelevant) gives
 * the same positions. Sizes and port anchors are modelled from persisted data
 * and `catalog`, never measured. Only `ui.position.x/y` change; sizes, params,
 * inputs, edges and viewport are returned as given. The top-left corner of the
 * existing node bounding box stays put, so the result is idempotent.
 *
 * Always arranges: there is no quality gate, so a hand layout that scores
 * better on the modelled crossings is still replaced. `report.before` /
 * `report.after` let callers see how the two compare.
 */
export const arrangeWorkflow = (
	graph: WorkflowPersistedGraph,
	catalog: ArrangeCatalog = new Map(),
): ArrangeResult => {
	const ids = new Set<string>();
	for (const node of graph.nodes) {
		if (ids.has(node.id)) {
			return {
				ok: false,
				code: 'DUPLICATE_NODE_ID',
				message: `Duplicate node id "${node.id}"`,
			};
		}
		ids.add(node.id);
	}
	const dangling = graph.edges.find(
		(edge) => !ids.has(edge.fromNodeId) || !ids.has(edge.toNodeId),
	);
	if (dangling !== undefined) {
		return {
			ok: false,
			code: 'UNKNOWN_EDGE_ENDPOINT',
			message: `Edge "${dangling.edgeId}" references a missing node`,
		};
	}

	const geometry = new Map(
		graph.nodes.map((node) => [
			node.id,
			buildNodeGeometry(node, catalog.get(node.type), graph.edges),
		]),
	);
	const before = new Map(
		graph.nodes.map((node) => [node.id, positionOf(node)]),
	);
	const beforeQuality = measureLayout(before, geometry, graph.edges);

	// Whole pixels, so a second run starts from the corner the first one wrote.
	const anchor =
		before.size === 0
			? { x: 0, y: 0 }
			: {
					x: Math.round(
						Math.min(
							...[...before.values()].map((place) => place.x),
						),
					),
					y: Math.round(
						Math.min(
							...[...before.values()].map((place) => place.y),
						),
					),
				};

	const components = weaklyConnectedComponents(
		[...ids],
		graph.edges.map((edge) => ({
			from: edge.fromNodeId,
			to: edge.toNodeId,
		})),
	);

	const layoutAll = (
		lanePlacement: LanePlacement,
	): Map<string, Placement> => {
		const laidOut = new Map<string, Placement>();
		let cursorY = 0;
		for (const component of components) {
			const members = new Set(component);
			const block = layoutBlock(
				component,
				graph.edges.filter(
					(edge) =>
						members.has(edge.fromNodeId) &&
						members.has(edge.toNodeId),
				),
				{ geometry, lanePlacement },
			);
			for (const [id, place] of block.members) {
				laidOut.set(id, { x: place.x, y: cursorY + place.y });
			}
			cursorY += block.height + COMPONENT_GAP;
		}

		// Blocks reserve empty margins for return wires, so the laid-out nodes
		// do not start at 0. Pin their bounding box to the input's corner.
		const corner = {
			x: Math.min(...[...laidOut.values()].map((place) => place.x)),
			y: Math.min(...[...laidOut.values()].map((place) => place.y)),
		};
		return new Map(
			[...laidOut].map(([id, place]) => [
				id,
				{
					x: Math.round(anchor.x + place.x - corner.x),
					y: Math.round(anchor.y + place.y - corner.y),
				},
			]),
		);
	};

	const candidates = LANE_PLACEMENTS.map((lanePlacement) => {
		const placements = layoutAll(lanePlacement);
		return {
			placements,
			quality: measureLayout(placements, geometry, graph.edges),
		};
	});
	// Fewest overlaps, then fewest crossings; ties keep the earlier candidate.
	const best = candidates.reduce((winner, candidate) =>
		candidate.quality.overlaps < winner.quality.overlaps ||
		(candidate.quality.overlaps === winner.quality.overlaps &&
			candidate.quality.crossings < winner.quality.crossings)
			? candidate
			: winner,
	);
	const after = best.placements;
	const afterQuality = best.quality;

	const movedNodeIds = graph.nodes
		.filter((node) => {
			const next = after.get(node.id);
			return (
				next !== undefined &&
				(next.x !== node.ui.position.x || next.y !== node.ui.position.y)
			);
		})
		.map((node) => node.id)
		.sort();

	return {
		ok: true,
		graph: {
			...graph,
			nodes: graph.nodes.map((node) => {
				const next = after.get(node.id);
				return next === undefined ? node : withPosition(node, next);
			}),
		},
		report: {
			geometry: 'modelled',
			before: beforeQuality,
			after: afterQuality,
			movedNodeIds,
		},
	};
};
