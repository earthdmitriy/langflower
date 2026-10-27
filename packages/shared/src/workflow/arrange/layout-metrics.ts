import type { RuntimeEdge } from '@langflower/runtime';
import type { ArrangeQuality } from './arrange-types.js';
import {
	GEOMETRY,
	inputAnchorDy,
	outputAnchorDy,
	type NodeGeometry,
} from './node-geometry.js';

export type Placement = { readonly x: number; readonly y: number };

type Point = { readonly x: number; readonly y: number };

type Segment = {
	readonly edgeId: string;
	readonly from: Point;
	readonly to: Point;
};

/** Clearance below the lowest box for a wire that returns right → left. */
const BACK_WIRE_CLEARANCE = 24;
const BACK_WIRE_STUB = GEOMETRY.protrusion + 8;

const boxesOverlap = (
	left: { readonly p: Placement; readonly g: NodeGeometry },
	right: { readonly p: Placement; readonly g: NodeGeometry },
): boolean =>
	left.p.x < right.p.x + right.g.width &&
	right.p.x < left.p.x + left.g.width &&
	left.p.y < right.p.y + right.g.height &&
	right.p.y < left.p.y + left.g.height;

const toSegments = (edgeId: string, points: readonly Point[]): Segment[] =>
	points.slice(1).flatMap((to, index): Segment[] => {
		const from = points[index];
		return from === undefined ? [] : [{ edgeId, from, to }];
	});

/**
 * Rectilinear model of the wire the canvas draws (ngDiagram orthogonal
 * routing). Forward wires: stub, one vertical run midway, stub. Wires that go
 * right → left take a U-route below both boxes. A proxy used for crossing
 * counts only; the real elbow placement belongs to ngDiagram.
 */
const wirePoints = (
	edge: RuntimeEdge,
	placements: ReadonlyMap<string, Placement>,
	geometry: ReadonlyMap<string, NodeGeometry>,
): readonly Point[] | undefined => {
	const fromPlace = placements.get(edge.fromNodeId);
	const toPlace = placements.get(edge.toNodeId);
	const fromGeometry = geometry.get(edge.fromNodeId);
	const toGeometry = geometry.get(edge.toNodeId);
	if (
		fromPlace === undefined ||
		toPlace === undefined ||
		fromGeometry === undefined ||
		toGeometry === undefined
	) {
		return undefined;
	}

	const x1 = fromPlace.x + fromGeometry.width;
	const y1 = fromPlace.y + outputAnchorDy(fromGeometry, edge.fromPort);
	const x2 = toPlace.x;
	const y2 = toPlace.y + inputAnchorDy(toGeometry, edge.toPort);

	if (x2 >= x1 + 2 * GEOMETRY.protrusion) {
		const vx = (x1 + x2) / 2;
		return [
			{ x: x1, y: y1 },
			{ x: vx, y: y1 },
			{ x: vx, y: y2 },
			{ x: x2, y: y2 },
		];
	}

	const bottom =
		Math.max(
			fromPlace.y + fromGeometry.height,
			toPlace.y + toGeometry.height,
		) + BACK_WIRE_CLEARANCE;
	return [
		{ x: x1, y: y1 },
		{ x: x1 + BACK_WIRE_STUB, y: y1 },
		{ x: x1 + BACK_WIRE_STUB, y: bottom },
		{ x: x2 - BACK_WIRE_STUB, y: bottom },
		{ x: x2 - BACK_WIRE_STUB, y: y2 },
		{ x: x2, y: y2 },
	];
};

const isHorizontal = (segment: Segment): boolean =>
	segment.from.y === segment.to.y && segment.from.x !== segment.to.x;

const isVertical = (segment: Segment): boolean =>
	segment.from.x === segment.to.x && segment.from.y !== segment.to.y;

const strictlyBetween = (value: number, a: number, b: number): boolean =>
	value > Math.min(a, b) && value < Math.max(a, b);

const crosses = (horizontal: Segment, vertical: Segment): boolean =>
	strictlyBetween(vertical.from.x, horizontal.from.x, horizontal.to.x) &&
	strictlyBetween(horizontal.from.y, vertical.from.y, vertical.to.y);

/** Overlap and wire-crossing counts for a set of placed nodes. */
export const measureLayout = (
	placements: ReadonlyMap<string, Placement>,
	geometry: ReadonlyMap<string, NodeGeometry>,
	edges: readonly RuntimeEdge[],
): ArrangeQuality => {
	const boxes = [...placements.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.flatMap(([id, p]) => {
			const g = geometry.get(id);
			return g === undefined ? [] : [{ p, g }];
		});

	const overlaps = boxes.reduce(
		(count, box, index) =>
			count +
			boxes.slice(index + 1).filter((other) => boxesOverlap(box, other))
				.length,
		0,
	);

	const segments = edges.flatMap((edge) => {
		const points = wirePoints(edge, placements, geometry);
		return points === undefined ? [] : toSegments(edge.edgeId, points);
	});
	const horizontals = segments.filter(isHorizontal);
	const verticals = segments.filter(isVertical);

	const crossings = horizontals.reduce(
		(count, horizontal) =>
			count +
			verticals.filter(
				(vertical) =>
					vertical.edgeId !== horizontal.edgeId &&
					crosses(horizontal, vertical),
			).length,
		0,
	);

	return { overlaps, crossings };
};
