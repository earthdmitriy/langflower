import { flattenToolHandles } from '@langflower/common-nodes/tools/collect-agent-tool-handles';
import { wireTypeIs, type NodeId, type RuntimeEdge } from '@langflower/runtime';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import {
	applyEditorAddEdge,
	applyEditorAddNode,
	applyEditorRemoveEdge,
} from '../workflow/apply-editor-mutation.js';
import type { ResolveNodeDefinition } from '../workflow/workflow-document.js';
import { readToolPack } from './get-live-wired-tools.js';

const NEW_NODE_GAP = 60;
const NEW_NODE_WIDTH = 220;
const NEW_NODE_HEIGHT = 100;

export type AgentToolRequest = {
	readonly nodeType: string;
	/** Node id or label of the agent. */
	readonly agent: string;
};

export type AgentToolChange =
	| {
			readonly ok: true;
			readonly agent: string;
			readonly toolIds: readonly string[];
			readonly addedNodes: readonly WorkflowNodePersisted[];
			readonly addedEdges: readonly RuntimeEdge[];
			readonly removedEdges: readonly RuntimeEdge[];
	  }
	| { readonly ok: false; readonly message: string };

const fail = (message: string): AgentToolChange => ({ ok: false, message });

const titleOf = (node: WorkflowNodePersisted): string =>
	node.ui.label?.trim() || node.id;

const findAgent = (
	nodes: readonly WorkflowNodePersisted[],
	agent: string,
	resolveDefinition: ResolveNodeDefinition,
):
	| { readonly ok: true; readonly node: WorkflowNodePersisted }
	| { readonly ok: false; readonly message: string } => {
	const agents = nodes.filter((node) =>
		(resolveDefinition(node)?.requires ?? []).includes('liveTools'),
	);
	const byId = agents.filter((node) => node.id === agent);
	const matches =
		byId.length > 0
			? byId
			: agents.filter((node) => titleOf(node) === agent);
	const [node] = matches;

	return node !== undefined && matches.length === 1
		? { ok: true, node }
		: {
				ok: false,
				message: `${matches.length === 0 ? 'No agent' : 'More than one agent'} matches "${agent}". Agents: ${agents
					.map((item) => `${titleOf(item)} (${item.id})`)
					.join(', ')}`,
			};
};

const toolsPortOf = (
	node: Pick<WorkflowNodePersisted, 'type' | 'params'>,
	resolveDefinition: ResolveNodeDefinition,
): string | undefined =>
	resolveDefinition(node)
		?.outputsConfigs.map((port) =>
			wireTypeIs(port.wireType, 'tool-handle') ? port.portId : undefined,
		)
		.find((portId) => typeof portId === 'string');

/** Left of the agent, below whatever is already in that column. */
const placeLeftOf = (
	agent: WorkflowNodePersisted,
	nodes: readonly WorkflowNodePersisted[],
): { readonly x: number; readonly y: number } => {
	const x = agent.ui.position.x - NEW_NODE_WIDTH - NEW_NODE_GAP;
	const bottoms = nodes
		.map((node) => node.ui.position)
		.filter(
			(box) =>
				box.x < x + NEW_NODE_WIDTH &&
				box.x + (box.width ?? NEW_NODE_WIDTH) > x,
		)
		.map((box) => box.y + (box.height ?? NEW_NODE_HEIGHT) + NEW_NODE_GAP);

	return { x, y: Math.max(agent.ui.position.y, ...bottoms) };
};

/**
 * Composer: find the agent → reuse or add the tool node → wire it to the
 * agent's `tools`. Works during a run; the agent reads the wire on its next step.
 */
export const connectAgentTool = (
	session: LangflowerSession,
	request: AgentToolRequest,
	resolveDefinition: ResolveNodeDefinition,
): AgentToolChange => {
	const nodes = session.activeWorkflow?.graph.nodes ?? [];
	const found = findAgent(nodes, request.agent, resolveDefinition);

	if (!found.ok) {
		return found;
	}

	const agent = found.node;
	const portId = toolsPortOf(
		{ type: request.nodeType, params: {} },
		resolveDefinition,
	);

	if (portId === undefined) {
		return fail(
			`"${request.nodeType}" is not a known node type that offers tools. A new custom node must be compiled first.`,
		);
	}

	// 1. Reuse the node when it is already on the canvas
	const existing = nodes.find((node) => node.type === request.nodeType);
	const addedNodes =
		existing === undefined
			? applyEditorAddNode(
					session,
					{
						type: request.nodeType,
						position: placeLeftOf(agent, nodes),
					},
					resolveDefinition,
				)
			: [];
	const tool = existing ?? addedNodes[0];

	if (tool === undefined) {
		return fail(
			`"${request.nodeType}" cannot be added during a run: it has inputs or settings, or needs host access. Only a pure tool pack (defineToolRegistrations) can.`,
		);
	}

	// 2. Wire it to the first free slot
	const inbound = session.runtime.editor
		.getEdges()
		.filter(
			(edge) => edge.toNodeId === agent.id && edge.toPort[0] === 'tools',
		);
	const isWired = inbound.some((edge) => edge.fromNodeId === tool.id);
	const slot = Math.max(-1, ...inbound.map((edge) => edge.toPort[1])) + 1;
	const addedEdges = isWired
		? []
		: applyEditorAddEdge(
				session,
				{
					fromNodeId: tool.id as NodeId,
					fromPort: [portId, 0],
					toNodeId: agent.id as NodeId,
					toPort: ['tools', slot],
				},
				resolveDefinition,
			).added;

	if (!isWired && addedEdges.length === 0) {
		return fail(
			`Could not connect "${request.nodeType}" to ${titleOf(agent)}.`,
		);
	}

	return {
		ok: true,
		agent: titleOf(agent),
		toolIds: flattenToolHandles([
			readToolPack(session, tool.id as NodeId, portId),
		]).map((handle) => handle.toolId),
		addedNodes,
		addedEdges,
		removedEdges: [],
	};
};

/** Remove the tool wires from nodes of one type to an agent. Nodes stay. */
export const disconnectAgentTool = (
	session: LangflowerSession,
	request: AgentToolRequest,
	resolveDefinition: ResolveNodeDefinition,
): AgentToolChange => {
	const nodes = session.activeWorkflow?.graph.nodes ?? [];
	const found = findAgent(nodes, request.agent, resolveDefinition);

	if (!found.ok) {
		return found;
	}

	const toolNodeIds = new Set(
		nodes
			.filter((node) => node.type === request.nodeType)
			.map((node) => node.id),
	);
	const removedEdges = session.runtime.editor
		.getEdges()
		.filter(
			(edge) =>
				edge.toNodeId === found.node.id &&
				edge.toPort[0] === 'tools' &&
				toolNodeIds.has(edge.fromNodeId),
		)
		.flatMap((edge) =>
			applyEditorRemoveEdge(session, edge.edgeId, resolveDefinition),
		);

	return removedEdges.length === 0
		? fail(
				`"${request.nodeType}" is not connected to ${titleOf(found.node)}.`,
			)
		: {
				ok: true,
				agent: titleOf(found.node),
				toolIds: [],
				addedNodes: [],
				addedEdges: [],
				removedEdges,
			};
};
