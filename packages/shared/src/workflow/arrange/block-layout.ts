import type { RuntimeEdge } from '@langflower/runtime';
import { GEOMETRY } from './node-geometry.js';
import {
	layoutLayered,
	type LayoutUnit,
	type UnitWire,
} from './layered-layout.js';
import {
	inputAnchorDy,
	outputAnchorDy,
	type NodeGeometry,
} from './node-geometry.js';
import { measureLayout } from './layout-metrics.js';
import { stronglyConnectedComponents } from './strongly-connected.js';

/**
 * Where a return node sits relative to its predecessor in the lane:
 *  - `under`: in the predecessor's column, shifted by one step;
 *  - `beside`: right of the predecessor's right edge (clean forward wire).
 * The caller tries both and keeps the one with fewer modelled crossings.
 */
export type LanePlacement = 'under' | 'beside';

export type BlockContext = {
	readonly geometry: ReadonlyMap<string, NodeGeometry>;
	readonly lanePlacement: LanePlacement;
};

/** A feedback node is shifted right of its predecessor by this much. */
const LANE_SHIFT = 28;
/** Gap between a predecessor's right edge and a `beside` return node. */
const LANE_BESIDE_GAP = 2 * GEOMETRY.protrusion + 8;
/** Corridor between the main row and the feedback lane, for return wires. */
const LANE_GAP = 56;
const LANE_ROW_GAP = 48;
const LANE_COLUMN_GAP = 40;
/** Room left of / below a loop for the return wires that wrap around it. */
const RETURN_MARGIN_BASE = 24;
const RETURN_TRACK = 12;

const byId = (left: string, right: string): number => left.localeCompare(right);

const geometryOf = (ctx: BlockContext, id: string): NodeGeometry => {
	const geometry = ctx.geometry.get(id);
	if (geometry === undefined) {
		throw new Error(`arrange: missing geometry for node "${id}"`);
	}
	return geometry;
};

const nodeUnit = (ctx: BlockContext, id: string): LayoutUnit => {
	const { width, height } = geometryOf(ctx, id);
	return { id, width, height, members: new Map([[id, { x: 0, y: 0 }]]) };
};

const unitWires = (
	units: readonly LayoutUnit[],
	edges: readonly RuntimeEdge[],
	ctx: BlockContext,
): readonly UnitWire[] => {
	const unitOf = new Map(
		units.flatMap((unit) =>
			[...unit.members.keys()].map((id) => [id, unit] as const),
		),
	);

	return edges.flatMap((edge): readonly UnitWire[] => {
		const from = unitOf.get(edge.fromNodeId);
		const to = unitOf.get(edge.toNodeId);
		const fromPlace = from?.members.get(edge.fromNodeId);
		const toPlace = to?.members.get(edge.toNodeId);
		if (
			from === undefined ||
			to === undefined ||
			from === to ||
			fromPlace === undefined ||
			toPlace === undefined
		) {
			return [];
		}
		return [
			{
				from: from.id,
				to: to.id,
				fromDy:
					fromPlace.y +
					outputAnchorDy(
						geometryOf(ctx, edge.fromNodeId),
						edge.fromPort,
					),
				toDy:
					toPlace.y +
					inputAnchorDy(geometryOf(ctx, edge.toNodeId), edge.toPort),
			},
		];
	});
};

const edgesWithin = (
	ids: ReadonlySet<string>,
	edges: readonly RuntimeEdge[],
): readonly RuntimeEdge[] =>
	edges.filter(
		(edge) =>
			edge.fromNodeId !== edge.toNodeId &&
			ids.has(edge.fromNodeId) &&
			ids.has(edge.toNodeId),
	);

/** Entry nodes worth trying, in id order; each is a member fed from outside. */
const MAX_ENTRY_CANDIDATES = 4;

/**
 * Nodes a loop can be entered through: members that receive a wire from
 * outside the loop. A loop nothing feeds falls back to the member with the
 * fewest incoming loop wires.
 */
const entryCandidates = (
	component: readonly string[],
	inside: readonly RuntimeEdge[],
	outside: readonly RuntimeEdge[],
): readonly string[] => {
	const entered = [...new Set(outside.map((edge) => edge.toNodeId))]
		.sort(byId)
		.slice(0, MAX_ENTRY_CANDIDATES);
	if (entered.length > 0) {
		return entered;
	}
	const incoming = (id: string): number =>
		inside.filter((edge) => edge.toNodeId === id).length;
	const [entry] = [...component].sort(
		(a, b) => incoming(a) - incoming(b) || byId(a, b),
	);
	return [entry ?? component[0] ?? ''];
};

type LaneItem = {
	readonly id: string;
	readonly x: number;
	readonly width: number;
	readonly height: number;
};

/** First lane row whose boxes do not collide horizontally with `item`. */
const assignLaneRows = (
	items: readonly LaneItem[],
): readonly (readonly LaneItem[])[] =>
	items.reduce<readonly (readonly LaneItem[])[]>((rows, item) => {
		const fits = (row: readonly LaneItem[]): boolean =>
			row.every(
				(other) =>
					item.x >= other.x + other.width + LANE_COLUMN_GAP ||
					other.x >= item.x + item.width + LANE_COLUMN_GAP,
			);
		const target = rows.findIndex(fits);
		if (target < 0) {
			return [...rows, [item]];
		}
		return rows.map((row, index) =>
			index === target ? [...row, item] : row,
		);
	}, []);

/**
 * A loop is laid out as one block:
 *  1. Wires returning to the entry node are cut. What is left may still hold
 *     nested loops; those are found and laid out recursively.
 *  2. Return nodes (sources of a cut wire that lead nowhere else in the loop)
 *     move to a lane below the main row, under their predecessor.
 *  3. The block reserves left/bottom margins for the return wires.
 */
const layoutLoopFrom = (
	component: readonly string[],
	entry: string,
	inside: readonly RuntimeEdge[],
	ctx: BlockContext,
): LayoutUnit => {
	const returning = inside.filter((edge) => edge.toNodeId === entry);
	const forward = inside.filter((edge) => edge.toNodeId !== entry);
	const returnNodes = [
		...new Set(returning.map((edge): string => edge.fromNodeId)),
	]
		.filter((id) => !forward.some((edge) => edge.fromNodeId === id))
		.sort(byId);
	const lane = new Set(returnNodes);
	const mainIds = component.filter((id) => !lane.has(id));

	const main = layoutBlock(
		mainIds,
		forward.filter((edge) => !lane.has(edge.toNodeId)),
		ctx,
	);

	const margin =
		returning.length > 0
			? RETURN_MARGIN_BASE + returning.length * RETURN_TRACK
			: 0;

	const laneItems = returnNodes
		.map((id): LaneItem & { readonly anchorX: number } => {
			const predecessorAnchor = forward
				.filter(
					(edge) =>
						edge.toNodeId === id &&
						main.members.has(edge.fromNodeId),
				)
				.map(
					(edge) =>
						(main.members.get(edge.fromNodeId)?.x ?? 0) +
						(ctx.lanePlacement === 'beside'
							? geometryOf(ctx, edge.fromNodeId).width
							: 0),
				);
			const anchorX = Math.max(0, ...predecessorAnchor);
			const { width, height } = geometryOf(ctx, id);
			return {
				id,
				x:
					anchorX +
					(ctx.lanePlacement === 'beside'
						? LANE_BESIDE_GAP
						: LANE_SHIFT),
				width,
				height,
				anchorX,
			};
		})
		.sort((a, b) => a.anchorX - b.anchorX || byId(a.id, b.id));

	const rows = assignLaneRows(laneItems);
	const rowHeights = rows.map((row) =>
		Math.max(0, ...row.map((item) => item.height)),
	);
	const rowTops = rowHeights.reduce<readonly number[]>(
		(tops, height, index) => [
			...tops,
			index === 0
				? main.height + LANE_GAP
				: (tops[index - 1] ?? 0) +
					(rowHeights[index - 1] ?? 0) +
					LANE_ROW_GAP,
		],
		[],
	);

	const members = new Map<string, { x: number; y: number }>([
		...[...main.members].map(
			([id, place]) => [id, { x: place.x + margin, y: place.y }] as const,
		),
		...rows.flatMap((row, rowIndex) =>
			row.map(
				(item) =>
					[
						item.id,
						{ x: item.x + margin, y: rowTops[rowIndex] ?? 0 },
					] as const,
			),
		),
	]);

	const laneBottom =
		rows.length === 0
			? main.height
			: (rowTops[rows.length - 1] ?? 0) +
				(rowHeights[rows.length - 1] ?? 0);

	return {
		id: component[0] ?? entry,
		width:
			margin +
			Math.max(
				main.width,
				...laneItems.map((item) => item.x + item.width),
			),
		height: laneBottom + margin,
		members,
	};
};

/**
 * Lay out a loop through each plausible entry node and keep the best: fewest
 * cut wires into single-input ports, then overlaps, then inner crossings
 * (ties: smallest entry id).
 */
const layoutLoop = (
	component: readonly string[],
	parentEdges: readonly RuntimeEdge[],
	ctx: BlockContext,
): LayoutUnit => {
	const ids = new Set(component);
	const inside = edgesWithin(ids, parentEdges);
	const outside = parentEdges.filter(
		(edge) => ids.has(edge.toNodeId) && !ids.has(edge.fromNodeId),
	);

	// Cutting a wire that lands on a single-input port tears the main data
	// flow; wires into multi-input ports (feedback) are the natural returns.
	const cutsMainFlow = (entry: string): number =>
		inside.filter(
			(edge) =>
				edge.toNodeId === entry &&
				ctx.geometry.get(entry)?.multiInputs.has(edge.toPort[0]) !==
					true,
		).length;

	const scored = entryCandidates(component, inside, outside).map((entry) => {
		const unit = layoutLoopFrom(component, entry, inside, ctx);
		return {
			unit,
			cuts: cutsMainFlow(entry),
			quality: measureLayout(unit.members, ctx.geometry, inside),
		};
	});

	return scored.reduce((winner, candidate) => {
		if (candidate.cuts !== winner.cuts) {
			return candidate.cuts < winner.cuts ? candidate : winner;
		}
		if (candidate.quality.overlaps !== winner.quality.overlaps) {
			return candidate.quality.overlaps < winner.quality.overlaps
				? candidate
				: winner;
		}
		return candidate.quality.crossings < winner.quality.crossings
			? candidate
			: winner;
	}).unit;
};

/**
 * Lay out a set of nodes and the wires between them. Loops become rigid blocks
 * (recursively, so nested loops stay inside their parent); the remaining DAG of
 * units is laid out in layers.
 */
export const layoutBlock = (
	nodeIds: readonly string[],
	edges: readonly RuntimeEdge[],
	ctx: BlockContext,
): LayoutUnit => {
	const set = new Set(nodeIds);
	const inside = edgesWithin(set, edges);
	const components = stronglyConnectedComponents(
		nodeIds,
		inside.map((edge) => ({ from: edge.fromNodeId, to: edge.toNodeId })),
	);

	const units = components.map((component) =>
		component.length === 1 && component[0] !== undefined
			? nodeUnit(ctx, component[0])
			: layoutLoop(component, inside, ctx),
	);

	const [only] = units;
	if (units.length === 1 && only !== undefined) {
		return only;
	}
	return layoutLayered(units, unitWires(units, inside, ctx));
};
