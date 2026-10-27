import { GEOMETRY } from './node-geometry.js';
import type { Placement } from './layout-metrics.js';

/** A rigid box of laid-out nodes: one node, or a whole loop block. */
export type LayoutUnit = {
	readonly id: string;
	readonly width: number;
	readonly height: number;
	/** Top-left of every real node, relative to the unit's top-left. */
	readonly members: ReadonlyMap<string, Placement>;
};

/** Wire between two units; `*Dy` are anchor offsets from the unit top. */
export type UnitWire = {
	readonly from: string;
	readonly to: string;
	readonly fromDy: number;
	readonly toDy: number;
};

type Vertex = {
	readonly id: string;
	readonly layer: number;
	readonly height: number;
	readonly width: number;
	readonly dummy: boolean;
};

type Segment = {
	readonly from: string;
	readonly to: string;
	readonly fromDy: number;
	readonly toDy: number;
};

const DUMMY_SIZE = 10;
const VERTICAL_GAP = 48;
const DUMMY_GAP = 16;
const LAYER_GAP_BASE = 2 * GEOMETRY.protrusion + 40;
const TRACK_WIDTH = 6;
const MAX_TRACKS = 12;
const MAX_SWEEPS = 24;
const STALE_SWEEP_LIMIT = 4;
const MAX_SWAP_PASSES = 8;
const COORDINATE_PASSES = 12;

const byId = (left: string, right: string): number => left.localeCompare(right);

const mean = (values: readonly number[], fallback: number): number =>
	values.length === 0
		? fallback
		: values.reduce((sum, value) => sum + value, 0) / values.length;

const topologicalOrder = (
	ids: readonly string[],
	wires: readonly UnitWire[],
): readonly string[] => {
	const indegree = new Map(ids.map((id) => [id, 0]));
	for (const wire of wires) {
		indegree.set(wire.to, (indegree.get(wire.to) ?? 0) + 1);
	}
	const ready = ids.filter((id) => indegree.get(id) === 0).sort(byId);
	const order: string[] = [];
	while (ready.length > 0) {
		const id = ready.shift();
		if (id === undefined) {
			break;
		}
		order.push(id);
		for (const wire of wires.filter((candidate) => candidate.from === id)) {
			const left = (indegree.get(wire.to) ?? 0) - 1;
			indegree.set(wire.to, left);
			if (left === 0) {
				ready.push(wire.to);
				ready.sort(byId);
			}
		}
	}
	// Units form a DAG by construction; anything left would be a caller bug,
	// so keep it visible instead of dropping the unit.
	return [...order, ...ids.filter((id) => !order.includes(id)).sort(byId)];
};

/**
 * Longest-path layering. Sources are then pulled next to their closest
 * consumer so providers and handles sit beside what they feed.
 */
const assignLayers = (
	ids: readonly string[],
	wires: readonly UnitWire[],
): ReadonlyMap<string, number> => {
	const layer = new Map<string, number>();
	for (const id of topologicalOrder(ids, wires)) {
		layer.set(
			id,
			wires
				.filter((wire) => wire.to === id)
				.reduce(
					(max, wire) =>
						Math.max(max, (layer.get(wire.from) ?? 0) + 1),
					0,
				),
		);
	}

	for (const id of ids) {
		const outgoing = wires.filter((wire) => wire.from === id);
		if (outgoing.length > 0 && !wires.some((wire) => wire.to === id)) {
			layer.set(
				id,
				Math.min(...outgoing.map((wire) => layer.get(wire.to) ?? 0)) -
					1,
			);
		}
	}

	const lowest = Math.min(0, ...layer.values());
	return new Map([...layer].map(([id, value]) => [id, value - lowest]));
};

type Graph = {
	readonly vertices: ReadonlyMap<string, Vertex>;
	readonly segments: readonly Segment[];
	readonly layerCount: number;
};

/** Split wires into one-layer segments with dummy vertices on long spans. */
const buildGraph = (
	units: readonly LayoutUnit[],
	wires: readonly UnitWire[],
	layers: ReadonlyMap<string, number>,
): Graph => {
	const vertices = new Map<string, Vertex>(
		units.map((unit) => [
			unit.id,
			{
				id: unit.id,
				layer: layers.get(unit.id) ?? 0,
				height: unit.height,
				width: unit.width,
				dummy: false,
			},
		]),
	);
	const segments: Segment[] = [];

	wires.forEach((wire, wireIndex) => {
		const fromLayer = layers.get(wire.from) ?? 0;
		const toLayer = layers.get(wire.to) ?? 0;
		const chain = [wire.from];
		for (let layer = fromLayer + 1; layer < toLayer; layer += 1) {
			const id = `~${wireIndex}:${layer}`;
			vertices.set(id, {
				id,
				layer,
				height: DUMMY_SIZE,
				width: 0,
				dummy: true,
			});
			chain.push(id);
		}
		chain.push(wire.to);

		chain.slice(1).forEach((to, index) => {
			const from = chain[index];
			if (from === undefined) {
				return;
			}
			segments.push({
				from,
				to,
				fromDy: from === wire.from ? wire.fromDy : DUMMY_SIZE / 2,
				toDy: to === wire.to ? wire.toDy : DUMMY_SIZE / 2,
			});
		});
	});

	const layerCount =
		Math.max(-1, ...[...vertices.values()].map((v) => v.layer)) + 1;
	return { vertices, segments, layerCount };
};

type Order = readonly (readonly string[])[];

const positionsOf = (order: Order): ReadonlyMap<string, number> =>
	new Map(
		order.flatMap((layer) =>
			layer.map((id, index) => [id, index] as const),
		),
	);

/** Slot of a segment end: vertex index plus the anchor's fraction of height. */
const endSlot = (
	index: number,
	dy: number,
	vertex: Vertex | undefined,
): number =>
	index + Math.min(0.9, Math.max(0, dy / Math.max(1, vertex?.height ?? 1)));

const countCrossings = (graph: Graph, order: Order): number => {
	const index = positionsOf(order);
	const slots = graph.segments.map((segment) => ({
		layer: graph.vertices.get(segment.from)?.layer ?? 0,
		source: endSlot(
			index.get(segment.from) ?? 0,
			segment.fromDy,
			graph.vertices.get(segment.from),
		),
		target: endSlot(
			index.get(segment.to) ?? 0,
			segment.toDy,
			graph.vertices.get(segment.to),
		),
	}));

	return slots.reduce(
		(count, left, position) =>
			count +
			slots
				.slice(position + 1)
				.filter(
					(right) =>
						right.layer === left.layer &&
						(left.source - right.source) *
							(left.target - right.target) <
							0,
				).length,
		0,
	);
};

const initialOrder = (graph: Graph): Order => {
	const byLayer = Array.from({ length: graph.layerCount }, (_, layer) =>
		[...graph.vertices.values()]
			.filter((vertex) => vertex.layer === layer)
			.map((vertex) => vertex.id)
			.sort(byId),
	);

	return byLayer.reduce<readonly (readonly string[])[]>((acc, ids, layer) => {
		if (layer === 0) {
			return [ids];
		}
		const previous = positionsOf(acc);
		const score = (id: string): number =>
			mean(
				graph.segments
					.filter((segment) => segment.to === id)
					.map((segment) =>
						endSlot(
							previous.get(segment.from) ?? 0,
							segment.fromDy,
							graph.vertices.get(segment.from),
						),
					),
				Number.MAX_SAFE_INTEGER,
			);
		return [
			...acc,
			[...ids].sort((a, b) => score(a) - score(b) || byId(a, b)),
		];
	}, []);
};

/** One barycenter pass; `direction` picks which neighbour layer is fixed. */
const sweep = (graph: Graph, order: Order, direction: 'down' | 'up'): Order => {
	const layerIndexes =
		direction === 'down'
			? order.map((_, layer) => layer).slice(1)
			: order
					.map((_, layer) => layer)
					.reverse()
					.slice(1);

	return layerIndexes.reduce<Order>((current, layer) => {
		const fixed = positionsOf(current);
		const ids = current[layer] ?? [];
		const score = (id: string, own: number): number =>
			mean(
				graph.segments
					.filter((segment) =>
						direction === 'down'
							? segment.to === id
							: segment.from === id,
					)
					.map((segment) => {
						const neighbour =
							direction === 'down' ? segment.from : segment.to;
						return endSlot(
							fixed.get(neighbour) ?? 0,
							direction === 'down'
								? segment.fromDy
								: segment.toDy,
							graph.vertices.get(neighbour),
						);
					}),
				own,
			);
		const sorted = [...ids]
			.map((id, own) => ({ id, own, score: score(id, own) }))
			.sort((a, b) => a.score - b.score || a.own - b.own)
			.map((entry) => entry.id);
		return current.map((existing, index) =>
			index === layer ? sorted : existing,
		);
	}, order);
};

const reduceCrossings = (graph: Graph, start: Order): Order => {
	let best = start;
	let bestCount = countCrossings(graph, best);
	let current = start;
	let stale = 0;

	for (
		let pass = 0;
		pass < MAX_SWEEPS && stale < STALE_SWEEP_LIMIT && bestCount > 0;
		pass += 1
	) {
		current = sweep(graph, current, pass % 2 === 0 ? 'down' : 'up');
		const count = countCrossings(graph, current);
		if (count < bestCount) {
			best = current;
			bestCount = count;
			stale = 0;
		} else {
			stale += 1;
		}
	}

	return best;
};

const swapAdjacent = (order: Order, layer: number, index: number): Order =>
	order.map((ids, position) => {
		if (position !== layer) {
			return ids;
		}
		const copy = [...ids];
		const left = copy[index];
		const right = copy[index + 1];
		if (left === undefined || right === undefined) {
			return ids;
		}
		copy[index] = right;
		copy[index + 1] = left;
		return copy;
	});

const refineBySwaps = (graph: Graph, start: Order): Order => {
	let order = start;
	let count = countCrossings(graph, order);

	for (let pass = 0; pass < MAX_SWAP_PASSES && count > 0; pass += 1) {
		let improved = false;
		order.forEach((ids, layer) => {
			for (let index = 0; index < ids.length - 1; index += 1) {
				const candidate = swapAdjacent(order, layer, index);
				const candidateCount = countCrossings(graph, candidate);
				if (candidateCount < count) {
					order = candidate;
					count = candidateCount;
					improved = true;
				}
			}
		});
		if (!improved) {
			break;
		}
	}

	return order;
};

/** Gap between two neighbours in a layer. */
const separation = (above: Vertex | undefined, below: Vertex | undefined) =>
	above?.dummy === true || below?.dummy === true ? DUMMY_GAP : VERTICAL_GAP;

/**
 * Resolve desired tops into a feasible stack. Averaging the push-down and
 * push-up solutions keeps every separation constraint (they are linear) and
 * avoids drifting the layer in one direction.
 */
const resolveLayer = (
	ids: readonly string[],
	desired: ReadonlyMap<string, number>,
	vertices: ReadonlyMap<string, Vertex>,
): ReadonlyMap<string, number> => {
	const items = ids.flatMap((id) => {
		const vertex = vertices.get(id);
		return vertex === undefined
			? []
			: [{ id, vertex, want: desired.get(id) ?? 0 }];
	});

	const down: number[] = [];
	items.forEach((item, index) => {
		const previous = items[index - 1];
		const floor =
			previous === undefined
				? Number.NEGATIVE_INFINITY
				: (down[index - 1] ?? 0) +
					previous.vertex.height +
					separation(previous.vertex, item.vertex);
		down.push(Math.max(item.want, floor));
	});

	const up: number[] = items.map(() => 0);
	for (let index = items.length - 1; index >= 0; index -= 1) {
		const item = items[index];
		if (item === undefined) {
			continue;
		}
		const next = items[index + 1];
		const ceiling =
			next === undefined
				? Number.POSITIVE_INFINITY
				: (up[index + 1] ?? 0) -
					separation(item.vertex, next.vertex) -
					item.vertex.height;
		up[index] = Math.min(item.want, ceiling);
	}

	return new Map(
		items.map((item, index) => [
			item.id,
			((down[index] ?? 0) + (up[index] ?? 0)) / 2,
		]),
	);
};

const assignVerticalPositions = (
	graph: Graph,
	order: Order,
): ReadonlyMap<string, number> => {
	const stacked = order.flatMap(
		(ids) =>
			ids.reduce<{
				readonly top: number;
				readonly tops: [string, number][];
			}>(
				(acc, id, index) => {
					const vertex = graph.vertices.get(id);
					const previous = graph.vertices.get(ids[index - 1] ?? '');
					const top =
						index === 0
							? 0
							: acc.top + separation(previous, vertex);
					return {
						top: top + (vertex?.height ?? 0),
						tops: [...acc.tops, [id, top]],
					};
				},
				{ top: 0, tops: [] },
			).tops,
	);

	let tops: ReadonlyMap<string, number> = new Map(stacked);

	for (let pass = 0; pass < COORDINATE_PASSES; pass += 1) {
		const towardRight = pass % 2 === 1;
		const layers = order.map((_, layer) => layer);
		const sequence = (towardRight ? layers.reverse() : layers).slice(1);
		for (const layer of sequence) {
			const ids = order[layer] ?? [];
			const desired = new Map(
				ids.map((id) => {
					const pulls = graph.segments.flatMap((segment) => {
						if (towardRight && segment.from === id) {
							return [
								(tops.get(segment.to) ?? 0) +
									segment.toDy -
									segment.fromDy,
							];
						}
						if (!towardRight && segment.to === id) {
							return [
								(tops.get(segment.from) ?? 0) +
									segment.fromDy -
									segment.toDy,
							];
						}
						return [];
					});
					return [id, mean(pulls, tops.get(id) ?? 0)] as const;
				}),
			);
			const resolved = resolveLayer(ids, desired, graph.vertices);
			tops = new Map([...tops, ...resolved]);
		}
	}

	const lowest = Math.min(...tops.values());
	return new Map([...tops].map(([id, top]) => [id, top - lowest]));
};

const assignHorizontalPositions = (
	graph: Graph,
	order: Order,
): { readonly lefts: readonly number[]; readonly right: number } => {
	const widths = order.map((ids) =>
		Math.max(0, ...ids.map((id) => graph.vertices.get(id)?.width ?? 0)),
	);
	const lefts: number[] = [];
	let cursor = 0;
	widths.forEach((width, layer) => {
		lefts.push(cursor);
		const tracks = Math.min(
			MAX_TRACKS,
			graph.segments.filter(
				(segment) =>
					(graph.vertices.get(segment.from)?.layer ?? -1) === layer,
			).length,
		);
		cursor += width + LAYER_GAP_BASE + tracks * TRACK_WIDTH;
	});
	const last = widths.length - 1;
	return { lefts, right: (lefts[last] ?? 0) + (widths[last] ?? 0) };
};

/**
 * Layered layout of rigid units connected by a DAG of wires: layering, dummy
 * vertices for long wires, barycenter ordering with port-aware slots,
 * adjacent-swap refinement, then anchor-aligning coordinates. Deterministic:
 * every tie breaks by unit id.
 */
export const layoutLayered = (
	units: readonly LayoutUnit[],
	wires: readonly UnitWire[],
): LayoutUnit => {
	const sorted = [...units].sort((a, b) => byId(a.id, b.id));
	const layers = assignLayers(
		sorted.map((unit) => unit.id),
		wires,
	);
	const graph = buildGraph(sorted, wires, layers);
	const order = refineBySwaps(
		graph,
		reduceCrossings(graph, initialOrder(graph)),
	);
	const tops = assignVerticalPositions(graph, order);
	const { lefts, right } = assignHorizontalPositions(graph, order);

	const members = new Map<string, Placement>();
	let bottom = 0;
	for (const unit of sorted) {
		const vertex = graph.vertices.get(unit.id);
		const x = lefts[vertex?.layer ?? 0] ?? 0;
		const y = tops.get(unit.id) ?? 0;
		bottom = Math.max(bottom, y + unit.height);
		for (const [id, placement] of unit.members) {
			members.set(id, { x: x + placement.x, y: y + placement.y });
		}
	}

	return {
		id: sorted[0]?.id ?? '',
		width: right,
		height: bottom,
		members,
	};
};
