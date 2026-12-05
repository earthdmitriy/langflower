import { isBypassPort } from './bypass-ports.js';
import { describeEdge } from './graph-transaction.js';
import type {
	EdgeId,
	LiveNodeAddition,
	NodeId,
	RuntimeEdge,
	RuntimeEditorApi,
	RuntimeGraphChange,
	RuntimeGraphEditResult,
	RuntimeLiveEdit,
} from './types.js';

/**
 * What the active run can take. The runner answers from its wiring; the
 * checks here do not see the run itself.
 */
export type LiveRunView = {
	/** The node was part of the run before this edit. */
	readonly inRun: (nodeId: NodeId) => boolean;
	/** An earlier edit added the node during this run; it may be outside it. */
	readonly addedInRun: (nodeId: NodeId) => boolean;
	/** The run reads this output slot (it is wired or watched). */
	readonly readsOutput: (
		nodeId: NodeId,
		port: RuntimeEdge['fromPort'],
	) => boolean;
	/** The user feeds this input during the run. */
	readonly userFeeds: (nodeId: NodeId, portId: string) => boolean;
};

/** Why a new node's seeds do not fit it, or `undefined`. */
const seedProblem = (addition: LiveNodeAddition): string | undefined => {
	const bad = (addition.seeds ?? []).find((seed) => {
		const meta = addition.node.inputs[seed.portId]?.meta;
		return (
			meta === undefined ||
			meta.portId !== seed.portId ||
			(meta.mode === 'single' && seed.slotIndex !== 0)
		);
	});

	return bad === undefined
		? undefined
		: `Node ${addition.node.nodeId} has no input slot ${String(bad.portId)}[${bad.slotIndex}] to seed.`;
};

type Wire = Omit<RuntimeEdge, 'edgeId'>;

/**
 * Nodes added during the run that a wire now connects to it, directly or
 * through other such nodes. Nodes the run did not start with or add stay out.
 */
export const joiningNodes = (
	edges: readonly Wire[],
	run: LiveRunView,
	newNodeIds: ReadonlySet<NodeId>,
): ReadonlySet<NodeId> => {
	const joined = new Set<NodeId>();
	const member = (nodeId: NodeId): boolean =>
		run.inRun(nodeId) || joined.has(nodeId);
	const canJoin = (nodeId: NodeId): boolean =>
		!member(nodeId) && (newNodeIds.has(nodeId) || run.addedInRun(nodeId));

	let grew = true;
	while (grew) {
		grew = false;
		for (const edge of edges) {
			const [from, to] = [edge.fromNodeId, edge.toNodeId];
			const next =
				member(from) && canJoin(to)
					? to
					: member(to) && canJoin(from)
						? from
						: undefined;
			if (next !== undefined) {
				joined.add(next);
				grew = true;
			}
		}
	}

	return joined;
};

/** Why `edge` cannot change during this run, or `undefined` when it can. */
const edgeProblem = (
	editor: RuntimeEditorApi,
	run: LiveRunView,
	edge: Wire,
	joined: ReadonlySet<NodeId>,
): string | undefined => {
	const fromNode = editor.getNode(edge.fromNodeId);
	const toNode = editor.getNode(edge.toNodeId);
	const [fromPortId] = edge.fromPort;
	const [toPortId] = edge.toPort;

	if (
		(fromNode !== false && isBypassPort(fromNode, fromPortId)) ||
		(toNode !== false && isBypassPort(toNode, toPortId))
	) {
		return `${describeEdge(edge)} uses a router lane; lanes cannot change during a run.`;
	}

	if (
		fromNode !== false &&
		!joined.has(edge.fromNodeId) &&
		!run.readsOutput(edge.fromNodeId, edge.fromPort)
	) {
		return `${edge.fromNodeId}.${fromPortId} gives no values in this run.`;
	}

	if (toNode === false) {
		return undefined;
	}

	const input = toNode.inputs[toPortId];

	if (input === undefined) {
		return `${edge.toNodeId} has no input ${toPortId}.`;
	}

	const mode = input.meta.mode;

	if (mode !== 'single' && mode !== 'merge') {
		return `Input ${edge.toNodeId}.${toPortId} pairs its wires (${String(mode)}); it cannot change during a run.`;
	}

	if (run.userFeeds(edge.toNodeId, toPortId)) {
		return `Input ${edge.toNodeId}.${toPortId} is fed by the user; it cannot take a wire during this run.`;
	}

	return undefined;
};

/**
 * Removed nodes must be ones the run added; every changed wire that the run
 * wires must be rewirable. Wires the target reads live, and wires between
 * nodes outside the run, change the graph only.
 */
const runProblem = (
	editor: RuntimeEditorApi,
	run: LiveRunView,
	edit: RuntimeLiveEdit,
	change: RuntimeGraphChange,
): string | undefined => {
	const newNodeIds = new Set(change.addedNodes.map((node) => node.nodeId));
	const kept = change.removedNodes.find(
		(node) => !run.addedInRun(node.nodeId) && !newNodeIds.has(node.nodeId),
	);

	if (kept !== undefined) {
		return `Node ${kept.nodeId} was in the run from its start; remove it after the run stops.`;
	}

	const readsLive = edit.readsLive ?? (() => false);
	const joined = joiningNodes(editor.getEdges(), run, newNodeIds);
	const inRunAfter = (nodeId: NodeId): boolean =>
		run.inRun(nodeId) || joined.has(nodeId);
	const requestedRemovals = new Set<EdgeId>(edit.removeEdges ?? []);
	const removedNodeIds = new Set(
		change.removedNodes.map((node) => node.nodeId),
	);

	for (const edge of change.removedEdges) {
		if (
			readsLive(edge) ||
			(!run.inRun(edge.fromNodeId) && !run.inRun(edge.toNodeId))
		) {
			continue;
		}
		const problem = edgeProblem(editor, run, edge, joined);
		if (problem === undefined) {
			continue;
		}
		const cascaded =
			!requestedRemovals.has(edge.edgeId) &&
			!removedNodeIds.has(edge.fromNodeId) &&
			!removedNodeIds.has(edge.toNodeId);
		return cascaded
			? `This edit also removes ${describeEdge(edge)}, because its wire types no longer match. ${problem}`
			: problem;
	}

	for (const edge of change.addedEdges) {
		if (readsLive(edge)) {
			continue;
		}
		const outside = [edge.fromNodeId, edge.toNodeId].filter(
			(nodeId) => !inRunAfter(nodeId),
		);
		if (outside.length === 2) {
			continue;
		}
		if (outside[0] !== undefined) {
			return `Node ${outside[0]} is not part of this run.`;
		}
		const problem = edgeProblem(editor, run, edge, joined);
		if (problem !== undefined) {
			return problem;
		}
	}

	return undefined;
};

/**
 * Composer: check the new nodes' seeds → one transaction on the locked
 * editor (`apply`), with the run's check of removed nodes and every changed
 * wire. The run's wiring is not touched here.
 */
export const applyLiveGraphEdit = (
	editor: RuntimeEditorApi,
	run: LiveRunView,
	edit: RuntimeLiveEdit,
): RuntimeGraphEditResult => {
	const additions = edit.addNodes ?? [];
	const badSeeds = additions
		.map(seedProblem)
		.find((item) => item !== undefined);

	if (badSeeds !== undefined) {
		return { ok: false, reason: badSeeds };
	}

	return editor.apply(
		{
			addNodes: additions.map((addition) => addition.node),
			removeEdges: edit.removeEdges ?? [],
			removeNodes: edit.removeNodes ?? [],
			addEdges: edit.addEdges ?? [],
		},
		{
			whileLocked: true,
			check: (change) => runProblem(editor, run, edit, change),
		},
	);
};
