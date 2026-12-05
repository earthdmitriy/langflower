import type {
	EdgeId,
	NodeId,
	RuntimeEdge,
	RuntimeGraphChange,
	RuntimeGraphEdit,
	RuntimeGraphEditResult,
	RuntimeNode,
} from './types.js';

/** Nodes and edges at one moment, for putting the graph back. */
type GraphSnapshot = {
	readonly nodes: ReadonlyMap<NodeId, RuntimeNode>;
	readonly edges: ReadonlyMap<EdgeId, RuntimeEdge>;
};

/**
 * The raw graph steps a transaction runs. Steps do not clean up: wires whose
 * types no longer match are dropped once, by `settle`, after the last step.
 * `RuntimeEditor` is the only implementation.
 */
export type GraphSteps = {
	readonly snapshot: () => GraphSnapshot;
	readonly restore: (snapshot: GraphSnapshot) => void;
	readonly addNode: (
		node: NonNullable<RuntimeGraphEdit['addNodes']>[number],
	) => RuntimeNode | false;
	readonly swapNode: (
		nodeId: NodeId,
		next: Omit<RuntimeNode, 'nodeId'>,
	) => boolean;
	/** Also adds the splices across the removed node. */
	readonly removeNode: (nodeId: NodeId) => boolean;
	readonly removeEdge: (edgeId: EdgeId) => boolean;
	readonly addEdge: (
		edge: NonNullable<RuntimeGraphEdit['addEdges']>[number],
	) => RuntimeEdge | false;
	/** Drop wires whose types no longer match, then refresh derived state. */
	readonly settle: () => void;
	readonly getNode: (nodeId: NodeId) => RuntimeNode | false;
};

export const describeEdge = (edge: Omit<RuntimeEdge, 'edgeId'>): string =>
	`${edge.fromNodeId}.${edge.fromPort[0]} → ${edge.toNodeId}.${edge.toPort[0]}`;

/** The requested steps, in order; the first one that fails ends it. */
const applySteps = (
	steps: GraphSteps,
	edit: RuntimeGraphEdit,
): string | undefined => {
	for (const node of edit.addNodes ?? []) {
		if (steps.addNode(node) === false) {
			return `Node ${node.nodeId ?? '(new)'} could not be added: its id is taken.`;
		}
	}

	for (const { nodeId, next } of edit.swapNodes ?? []) {
		if (!steps.swapNode(nodeId, next)) {
			return `There is no node ${nodeId} to swap.`;
		}
	}

	// Edges first: a node whose wires were all removed leaves no splice.
	for (const edgeId of edit.removeEdges ?? []) {
		if (!steps.removeEdge(edgeId)) {
			return `There is no edge ${edgeId}.`;
		}
	}

	for (const nodeId of edit.removeNodes ?? []) {
		if (!steps.removeNode(nodeId)) {
			return `There is no node ${nodeId}.`;
		}
	}

	for (const ends of edit.addEdges ?? []) {
		const missing = [ends.fromNodeId, ends.toNodeId].find(
			(nodeId) => steps.getNode(nodeId) === false,
		);
		if (missing !== undefined) {
			return `${describeEdge(ends)}: there is no node ${missing}.`;
		}
		if (steps.addEdge(ends) === false) {
			return `${describeEdge(ends)} cannot be wired: a port is missing, the wire types do not match, or the input already has a wire.`;
		}
	}

	return undefined;
};

/** What changed from `before` to `after`, the editor's own changes included. */
const graphChange = (
	before: GraphSnapshot,
	after: GraphSnapshot,
	edit: RuntimeGraphEdit,
): RuntimeGraphChange => {
	const swapped = new Set(edit.swapNodes?.map((swap) => swap.nodeId));
	const onlyIn = <K, V>(
		from: ReadonlyMap<K, V>,
		other: ReadonlyMap<K, V>,
	): V[] =>
		[...from].flatMap(([key, value]) => (other.has(key) ? [] : [value]));

	return {
		addedNodes: onlyIn(after.nodes, before.nodes),
		swappedNodes: [...swapped].flatMap((nodeId) => {
			const node = after.nodes.get(nodeId);
			return node === undefined ? [] : [node];
		}),
		removedNodes: onlyIn(before.nodes, after.nodes),
		addedEdges: onlyIn(after.edges, before.edges),
		removedEdges: onlyIn(before.edges, after.edges),
	};
};

/**
 * Composer: snapshot → apply the steps → settle (drop wires whose types no
 * longer match) → compare with the snapshot → the caller's check → keep it, or
 * put the snapshot back (same nodes, same edge ids). All or nothing.
 */
export const applyGraphTransaction = (
	steps: GraphSteps,
	edit: RuntimeGraphEdit,
	check?: (change: RuntimeGraphChange) => string | undefined,
): RuntimeGraphEditResult => {
	const before = steps.snapshot();
	const failed = applySteps(steps, edit);

	if (failed !== undefined) {
		steps.restore(before);
		return { ok: false, reason: failed };
	}

	steps.settle();
	const change = graphChange(before, steps.snapshot(), edit);
	const problem = check?.(change);

	if (problem !== undefined) {
		steps.restore(before);
		return { ok: false, reason: problem };
	}

	return { ok: true, ...change };
};
