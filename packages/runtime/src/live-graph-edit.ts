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

/** Why `edge` cannot change during this run, or `undefined` when it can. */
const edgeProblem = (
	editor: RuntimeEditorApi,
	run: LiveRunView,
	edge: Omit<RuntimeEdge, 'edgeId'>,
	newNodeIds: ReadonlySet<NodeId>,
): string | undefined => {
	const outside = [edge.fromNodeId, edge.toNodeId].find(
		(nodeId) => !run.inRun(nodeId) && !newNodeIds.has(nodeId),
	);

	if (outside !== undefined) {
		return `Node ${outside} is not part of this run.`;
	}

	const fromNode = editor.getNode(edge.fromNodeId);
	const toNode = editor.getNode(edge.toNodeId);

	if (fromNode === false || toNode === false) {
		return `${describeEdge(edge)} names a node that does not exist.`;
	}

	const [fromPortId] = edge.fromPort;
	const [toPortId] = edge.toPort;

	if (isBypassPort(fromNode, fromPortId) || isBypassPort(toNode, toPortId)) {
		return `${describeEdge(edge)} uses a router lane; lanes cannot change during a run.`;
	}

	if (
		!newNodeIds.has(edge.fromNodeId) &&
		!run.readsOutput(edge.fromNodeId, edge.fromPort)
	) {
		return `${edge.fromNodeId}.${fromPortId} gives no values in this run.`;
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

/** Every changed wire, the editor's own removals included, must be rewirable. */
const runProblem = (
	editor: RuntimeEditorApi,
	run: LiveRunView,
	requestedRemovals: ReadonlySet<EdgeId>,
	change: RuntimeGraphChange,
): string | undefined => {
	const newNodeIds = new Set(change.addedNodes.map((node) => node.nodeId));

	for (const edge of [...change.removedEdges, ...change.addedEdges]) {
		const problem = edgeProblem(editor, run, edge, newNodeIds);
		if (problem === undefined) {
			continue;
		}
		const cascaded =
			change.removedEdges.includes(edge) &&
			!requestedRemovals.has(edge.edgeId);
		return cascaded
			? `This edit also removes ${describeEdge(edge)}, because its wire types no longer match. ${problem}`
			: problem;
	}

	return undefined;
};

/**
 * Composer: check the new nodes' seeds → one transaction on the locked
 * editor (`apply`), with the run's check of every changed wire. The run's wiring is not
 * touched here.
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

	const requestedRemovals = new Set<EdgeId>(edit.removeEdges ?? []);

	return editor.apply(
		{
			addNodes: additions.map((addition) => addition.node),
			removeEdges: edit.removeEdges ?? [],
			addEdges: edit.addEdges ?? [],
		},
		{
			whileLocked: true,
			check: (change) =>
				runProblem(editor, run, requestedRemovals, change),
		},
	);
};
