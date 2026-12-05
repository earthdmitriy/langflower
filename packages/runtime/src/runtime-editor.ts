import {
	getBypassConnection,
	isBypassPort,
	materializeBypassNodeOnAdd,
	materializeBypassSlot,
} from './bypass-ports.js';
import { applyGraphTransaction, type GraphSteps } from './graph-transaction.js';
import { edgeKey, SlotKey, slotKey } from './port-meta.js';
import { wireTypesCompatible, type WireTypeSpec } from './wire-type.js';
import {
	GraphCluster,
	detectGraphClusters,
	resolveClusterForNode,
} from './runtime-helpers.js';
import {
	LiveEditOptions,
	RuntimeEdge,
	RuntimeEditorApi,
	RuntimeGraphEdit,
	RuntimeGraphEditOptions,
	RuntimeGraphEditResult,
	RuntimeNode,
	type EdgeId,
	type NodeId,
	type SwapNodeResult,
} from './types.js';

export class RuntimeEditor implements RuntimeEditorApi {
	/** Node ID -> node definition. */
	private readonly nodes = new Map<NodeId, RuntimeNode>();
	/** Edge ID -> edge definition. */
	private readonly edges = new Map<EdgeId, RuntimeEdge>();

	private nodeIdCounter = 0;
	private disposed = false;
	private locked = false;

	allClusters: readonly GraphCluster[] = [];

	/**
	 * Composer: refuse what the lock forbids → the transaction over this
	 * editor's raw steps. Every mutation below is a one-step edit through here.
	 */
	apply(
		edit: RuntimeGraphEdit,
		options?: RuntimeGraphEditOptions,
	): RuntimeGraphEditResult {
		if (this.disposed) {
			return { ok: false, reason: 'The editor is disposed.' };
		}

		if (this.locked && options?.whileLocked !== true) {
			return { ok: false, reason: 'The graph is locked during a run.' };
		}

		if (this.locked && (edit.removeNodes?.length ?? 0) > 0) {
			return {
				ok: false,
				reason: 'Nodes cannot be removed while the graph is locked.',
			};
		}

		return applyGraphTransaction(this.steps, edit, options?.check);
	}

	addNode(
		node: Omit<RuntimeNode, 'nodeId'> &
			Partial<Pick<RuntimeNode, 'nodeId'>>,
		options?: LiveEditOptions,
	): RuntimeNode | false {
		const result = this.apply({ addNodes: [node] }, options);
		return (result.ok && result.addedNodes[0]) || false;
	}

	addEdge(
		edgeInput: Omit<RuntimeEdge, 'edgeId'>,
		options?: LiveEditOptions & { readonly edgeId?: EdgeId },
	): RuntimeEdge | false {
		const edge =
			options?.edgeId === undefined
				? edgeInput
				: { ...edgeInput, edgeId: options.edgeId };
		const result = this.apply({ addEdges: [edge] }, options);
		return (result.ok && result.addedEdges[0]) || false;
	}

	/**
	 * Swap the wire on the target input for `edgeInput`. Refused if the swap
	 * would drop any other wire. Returns the replaced edge.
	 */
	replaceEdge(edgeInput: Omit<RuntimeEdge, 'edgeId'>): RuntimeEdge | false {
		const [toPortId, toSlotIndex] = edgeInput.toPort;
		const occupying = this.findEdgeOnTargetPort(
			edgeInput.toNodeId,
			toPortId,
			toSlotIndex,
		);

		if (
			occupying === undefined ||
			edgeKey(occupying) === edgeKey(edgeInput)
		) {
			return false;
		}

		const result = this.apply(
			{ removeEdges: [occupying.edgeId], addEdges: [edgeInput] },
			{
				check: (change) =>
					change.removedEdges.length === 1
						? undefined
						: 'The swap would drop other wires.',
			},
		);
		return result.ok ? occupying : false;
	}

	/**
	 * Replace the live instance at `nodeId` with `next`. Allowed while locked.
	 */
	swapNode(
		nodeId: NodeId,
		next: Omit<RuntimeNode, 'nodeId'>,
	): SwapNodeResult | false {
		const result = this.apply(
			{ swapNodes: [{ nodeId, next }] },
			{ whileLocked: true },
		);
		const node = result.ok ? result.swappedNodes[0] : undefined;
		return result.ok && node !== undefined
			? { node, droppedEdges: result.removedEdges }
			: false;
	}

	removeNode(nodeId: NodeId): RuntimeNode | false {
		const result = this.apply({ removeNodes: [nodeId] });
		return (result.ok && result.removedNodes[0]) || false;
	}

	/** Returns the nodes at both ends of every removed wire. */
	removeEdge(edgeId: EdgeId, options?: LiveEditOptions): RuntimeNode[] {
		const result = this.apply({ removeEdges: [edgeId] }, options);

		if (!result.ok) {
			return [];
		}

		const nodeIds = new Set(
			result.removedEdges.flatMap((edge) => [
				edge.fromNodeId,
				edge.toNodeId,
			]),
		);
		return [...nodeIds]
			.map((nodeId) => this.nodes.get(nodeId))
			.filter((node): node is RuntimeNode => node !== undefined);
	}

	getNode(nodeId: NodeId): RuntimeNode | false {
		return this.nodes.get(nodeId) ?? false;
	}

	getEdge(edgeId: EdgeId): RuntimeEdge | false {
		return this.edges.get(edgeId) ?? false;
	}

	getNodes(): RuntimeNode[] {
		return [...this.nodes.values()];
	}

	getEdges(): RuntimeEdge[] {
		return [...this.edges.values()];
	}

	getAll(): { nodes: RuntimeNode[]; edges: RuntimeEdge[] } {
		return {
			nodes: [...this.nodes.values()],
			edges: [...this.edges.values()],
		};
	}

	getClusterByNodeId(nodeId: NodeId): GraphCluster | false {
		if (!this.nodes.has(nodeId)) {
			return false;
		}

		return resolveClusterForNode(this.allClusters, nodeId);
	}

	setLocked(locked: boolean): void {
		this.locked = locked;
	}

	dispose(): void {
		this.disposed = true;
	}

	/** Raw steps for {@link apply}; no lock checks, no cleanup. */
	private readonly steps: GraphSteps = {
		snapshot: () => ({
			nodes: new Map(this.nodes),
			edges: new Map(this.edges),
		}),
		restore: (snapshot) => {
			this.nodes.clear();
			snapshot.nodes.forEach((node, nodeId) =>
				this.nodes.set(nodeId, node),
			);
			this.edges.clear();
			snapshot.edges.forEach((edge, edgeId) =>
				this.edges.set(edgeId, edge),
			);
			this.refreshClusters();
		},
		addNode: (node) => this.stepAddNode(node),
		swapNode: (nodeId, next) => {
			if (!this.nodes.has(nodeId)) {
				return false;
			}
			this.nodes.set(
				nodeId,
				materializeBypassNodeOnAdd({ ...next, nodeId }),
			);
			return true;
		},
		removeNode: (nodeId) => this.stepRemoveNode(nodeId),
		removeEdge: (edgeId) => this.edges.delete(edgeId),
		addEdge: (edge) => this.stepAddEdge(edge),
		settle: () => {
			this.cleanupInvalidEdges();
			this.refreshClusters();
		},
		getNode: (nodeId) => this.getNode(nodeId),
	};

	private stepAddNode(
		node: Omit<RuntimeNode, 'nodeId'> &
			Partial<Pick<RuntimeNode, 'nodeId'>>,
	): RuntimeNode | false {
		if (node.nodeId !== undefined && this.nodes.has(node.nodeId)) {
			return false;
		}

		let nodeId = node.nodeId;

		// Nodes from a workflow file keep their id; new ones get the next free one.
		while (nodeId === undefined || this.nodes.has(nodeId)) {
			this.nodeIdCounter += 1;
			nodeId = `node-${this.nodeIdCounter}` as NodeId;
		}

		const runtimeNode = materializeBypassNodeOnAdd({
			...node,
			nodeId,
		});
		this.nodes.set(nodeId, runtimeNode);

		return runtimeNode;
	}

	/**
	 * Free input slot → valid ports and types (may materialize router lanes) →
	 * commit. An occupied slot also covers a duplicate wire.
	 */
	private stepAddEdge(
		edgeInput: Omit<RuntimeEdge, 'edgeId'> & { readonly edgeId?: EdgeId },
	): RuntimeEdge | false {
		const { edgeId = crypto.randomUUID() as EdgeId, ...ends } = edgeInput;
		const [toPortId, toSlotIndex] = ends.toPort;

		if (
			this.edges.has(edgeId) ||
			this.findEdgeOnTargetPort(ends.toNodeId, toPortId, toSlotIndex) !==
				undefined ||
			!this.prepareEdgeInsert(ends)
		) {
			return false;
		}

		const edge: RuntimeEdge = { edgeId, ...ends };
		this.edges.set(edgeId, edge);

		return edge;
	}

	/** Drop the node and its wires, then splice across it. */
	private stepRemoveNode(nodeId: NodeId): boolean {
		if (!this.nodes.has(nodeId)) {
			return false;
		}

		// Plan while incident edges still exist. Insert splices before
		// cleanup so a downstream passthrough keeps a type pin.
		const splices = this.planRemovalSplices(nodeId);

		this.nodes.delete(nodeId);

		for (const [edgeId, edge] of this.edges.entries()) {
			if (edge.fromNodeId === nodeId || edge.toNodeId === nodeId) {
				this.edges.delete(edgeId);
			}
		}

		for (const splice of splices) {
			this.stepAddEdge(splice);
		}

		return true;
	}

	private refreshClusters(): void {
		this.allClusters = detectGraphClusters(this.nodes.keys(), [
			...this.edges.values(),
		]);
	}

	private findEdgeOnTargetPort(
		toNodeId: NodeId,
		toPortId: string,
		toSlotIndex: number,
	): RuntimeEdge | undefined {
		for (const existing of this.edges.values()) {
			if (
				existing.toNodeId === toNodeId &&
				existing.toPort[0] === toPortId &&
				existing.toPort[1] === toSlotIndex
			) {
				return existing;
			}
		}

		return undefined;
	}

	/**
	 * Materialize router lanes the wire needs, then check its ports and types.
	 * On failure the lanes are taken back and the graph is as it was.
	 */
	private prepareEdgeInsert(edgeInput: Omit<RuntimeEdge, 'edgeId'>): boolean {
		const originalFromNode = this.nodes.get(edgeInput.fromNodeId);
		const originalToNode = this.nodes.get(edgeInput.toNodeId);

		if (originalFromNode === undefined || originalToNode === undefined) {
			return false;
		}

		const [fromPortId, fromSlotIndex] = edgeInput.fromPort;
		const [toPortId, toSlotIndex] = edgeInput.toPort;
		const fromNode = isBypassPort(originalFromNode, fromPortId)
			? materializeBypassSlot(originalFromNode, fromPortId, fromSlotIndex)
			: originalFromNode;
		const toNode = isBypassPort(originalToNode, toPortId)
			? materializeBypassSlot(originalToNode, toPortId, toSlotIndex)
			: originalToNode;

		this.nodes.set(fromNode.nodeId, fromNode);
		this.nodes.set(toNode.nodeId, toNode);

		const input = isBypassPort(toNode, toPortId)
			? getBypassConnection(toNode, toPortId, toSlotIndex)
			: toNode.inputs[toPortId];
		const outputExists = isBypassPort(fromNode, fromPortId)
			? getBypassConnection(fromNode, fromPortId, fromSlotIndex) !==
				undefined
			: fromNode.outputs[fromPortId] !== undefined;
		const inputFits =
			input !== undefined &&
			(isBypassPort(toNode, toPortId) ||
				(input.meta.portId === toPortId &&
					!(input.meta.mode === 'single' && toSlotIndex !== 0)));

		if (outputExists && inputFits && this.isEdgeWireCompatible(edgeInput)) {
			return true;
		}

		this.nodes.set(originalFromNode.nodeId, originalFromNode);
		this.nodes.set(originalToNode.nodeId, originalToNode);
		return false;
	}

	private isEdgeWireCompatible(edge: Omit<RuntimeEdge, 'edgeId'>): boolean {
		const [fromPortId, fromSlotIndex] = edge.fromPort;
		const [toPortId, toSlotIndex] = edge.toPort;
		const fromNode = this.nodes.get(edge.fromNodeId);
		const toNode = this.nodes.get(edge.toNodeId);

		if (fromNode === undefined || toNode === undefined) {
			return false;
		}

		const output = isBypassPort(fromNode, fromPortId)
			? getBypassConnection(fromNode, fromPortId, fromSlotIndex)
			: fromNode.outputs[fromPortId];

		const input = isBypassPort(toNode, toPortId)
			? getBypassConnection(toNode, toPortId, toSlotIndex)
			: toNode.inputs[toPortId];

		if (output === undefined || input === undefined) {
			return false;
		}

		const outputMeta = output.meta;
		const inputMeta = input.meta;

		if (outputMeta.portId !== fromPortId || inputMeta.portId !== toPortId) {
			return false;
		}

		const sourceWireType = this.resolveOutputEffectiveWireType(
			edge.fromNodeId,
			fromPortId,
			fromSlotIndex,
			new Set(),
		);

		if (sourceWireType === undefined) {
			return false;
		}

		if (sourceWireType === 'any' || inputMeta.wireType === 'any') {
			return true;
		}

		if (
			typeof sourceWireType === 'symbol' ||
			typeof inputMeta.wireType === 'symbol'
		) {
			return sourceWireType === inputMeta.wireType;
		}

		if (inputMeta.wireType !== 'dynamic') {
			return wireTypesCompatible(sourceWireType, inputMeta.wireType);
		}

		const pinnedWireType = this.resolveInputPinnedWireType(
			edge.toNodeId,
			toPortId,
			new Set(),
			isBypassPort(toNode, toPortId) ? toSlotIndex : undefined,
		);

		return (
			pinnedWireType === undefined ||
			typeof pinnedWireType === 'symbol' ||
			wireTypesCompatible(sourceWireType, pinnedWireType)
		);
	}

	private resolveOutputEffectiveWireType(
		nodeId: NodeId,
		portId: string | symbol,
		slotIndex: number,
		visitedOutputKeys: Set<SlotKey>,
	): WireTypeSpec | symbol | undefined {
		const outKey = slotKey(nodeId, portId, slotIndex);

		if (visitedOutputKeys.has(outKey)) {
			return undefined;
		}

		const node = this.nodes.get(nodeId);

		if (node === undefined) {
			return undefined;
		}

		// Bypass outputs: resolve from the edge feeding into this slot
		if (typeof portId === 'string' && isBypassPort(node, portId)) {
			const connection = getBypassConnection(node, portId, slotIndex);

			if (connection === undefined) {
				return undefined;
			}

			visitedOutputKeys.add(outKey);

			try {
				// Find edge feeding into this bypass slot
				for (const edge of this.edges.values()) {
					if (
						edge.toNodeId !== nodeId ||
						edge.toPort[0] !== portId ||
						edge.toPort[1] !== slotIndex
					) {
						continue;
					}

					const wireType = this.resolveOutputEffectiveWireType(
						edge.fromNodeId,
						edge.fromPort[0],
						edge.fromPort[1],
						visitedOutputKeys,
					);

					if (wireType !== undefined) {
						return wireType;
					}
				}

				// No upstream edge — fall back to the static wire type
				return connection.meta.wireType !== 'dynamic'
					? connection.meta.wireType
					: undefined;
			} finally {
				visitedOutputKeys.delete(outKey);
			}
		}

		const output = node.outputs[portId as string];

		if (output === undefined) {
			return undefined;
		}

		visitedOutputKeys.add(outKey);

		try {
			const outputMeta = output.meta;

			if (outputMeta.portId !== portId) {
				return undefined;
			}

			if (outputMeta.wireType !== 'dynamic') {
				return outputMeta.wireType;
			}

			if (outputMeta.fromInput === undefined) {
				return undefined;
			}

			return this.resolveInputPinnedWireType(
				nodeId,
				outputMeta.fromInput,
				visitedOutputKeys,
			);
		} finally {
			visitedOutputKeys.delete(outKey);
		}
	}

	private resolveInputPinnedWireType(
		nodeId: NodeId,
		portId: string | symbol,
		visitedOutputKeys: Set<SlotKey>,
		slotIndex?: number,
	): WireTypeSpec | symbol | undefined {
		const input = this.nodes.get(nodeId)?.inputs[portId];

		if (input === undefined) {
			return undefined;
		}

		const inputMeta = input.meta;

		if (inputMeta.portId !== portId) {
			return undefined;
		}

		for (const edge of this.edges.values()) {
			if (edge.toNodeId !== nodeId || edge.toPort[0] !== portId) {
				continue;
			}

			if (slotIndex !== undefined && edge.toPort[1] !== slotIndex) {
				continue;
			}

			const wireType = this.resolveOutputEffectiveWireType(
				edge.fromNodeId,
				edge.fromPort[0],
				edge.fromPort[1],
				visitedOutputKeys,
			);

			if (wireType !== undefined) {
				return wireType;
			}
		}

		// Static input ports declare their wire type without an upstream edge —
		// needed when binding persisted graphs where outbound passthrough edges
		// appear before inbound edges (e.g. preview → finish before delay → preview).
		if (inputMeta.wireType !== 'dynamic') {
			return inputMeta.wireType;
		}

		return undefined;
	}

	/**
	 * Declared continuation channels (`fromInput` or `rewireFrom`).
	 * One incoming edge fans out. Several incoming edges into a single
	 * output are left unwired. Bypass outputs pair by slot index.
	 */
	private planRemovalSplices(nodeId: NodeId): Omit<RuntimeEdge, 'edgeId'>[] {
		const node = this.nodes.get(nodeId);

		if (node === undefined) {
			return [];
		}

		const channels = new Map<
			string,
			{ readonly sourceInput: string; readonly outputPortId: string }
		>();

		for (const output of Object.values(node.outputs)) {
			const sourceInput = output.meta.rewireFrom ?? output.meta.fromInput;

			if (
				sourceInput === undefined ||
				typeof output.meta.portId !== 'string'
			) {
				continue;
			}

			const outputPortId = output.meta.portId;
			const key = `${sourceInput}\0${outputPortId}`;

			if (!channels.has(key)) {
				channels.set(key, { sourceInput, outputPortId });
			}
		}

		const splices: Omit<RuntimeEdge, 'edgeId'>[] = [];

		for (const channel of channels.values()) {
			const inEdges: RuntimeEdge[] = [];
			const outEdges: RuntimeEdge[] = [];

			for (const edge of this.edges.values()) {
				if (
					edge.toNodeId === nodeId &&
					edge.toPort[0] === channel.sourceInput
				) {
					inEdges.push(edge);
				}

				if (
					edge.fromNodeId === nodeId &&
					edge.fromPort[0] === channel.outputPortId
				) {
					outEdges.push(edge);
				}
			}

			if (inEdges.length === 0 || outEdges.length === 0) {
				continue;
			}

			if (isBypassPort(node, channel.outputPortId)) {
				for (const outEdge of outEdges) {
					const sources = inEdges.filter(
						(edge) => edge.toPort[1] === outEdge.fromPort[1],
					);

					if (sources.length !== 1) {
						continue;
					}

					const source = sources[0];

					if (source === undefined) {
						continue;
					}

					pushSplice(splices, nodeId, source, outEdge);
				}

				continue;
			}

			if (inEdges.length !== 1) {
				continue;
			}

			const source = inEdges[0];

			if (source === undefined) {
				continue;
			}

			for (const outEdge of outEdges) {
				pushSplice(splices, nodeId, source, outEdge);
			}
		}

		return splices;
	}

	private cleanupInvalidEdges(): RuntimeEdge[] {
		const removed: RuntimeEdge[] = [];
		let removedEdge = true;

		while (removedEdge) {
			removedEdge = false;

			for (const [edgeId, edge] of [...this.edges.entries()]) {
				if (!this.isEdgeWireCompatible(edge)) {
					this.edges.delete(edgeId);
					removed.push(edge);
					removedEdge = true;
				}
			}
		}

		return removed;
	}
}

const pushSplice = (
	splices: Omit<RuntimeEdge, 'edgeId'>[],
	removedNodeId: NodeId,
	incoming: RuntimeEdge,
	outgoing: RuntimeEdge,
): void => {
	if (
		incoming.fromNodeId === removedNodeId ||
		outgoing.toNodeId === removedNodeId ||
		incoming.fromNodeId === outgoing.toNodeId
	) {
		return;
	}

	splices.push({
		fromNodeId: incoming.fromNodeId,
		fromPort: incoming.fromPort,
		toNodeId: outgoing.toNodeId,
		toPort: outgoing.toPort,
	});
};
