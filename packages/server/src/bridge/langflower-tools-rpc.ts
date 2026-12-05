import { waitBusEvent } from '@langflower/shared/langflower-ws-waits';
import type {
	CustomPaletteSnapshotPayload,
	CustomPaletteUpdateRequestedPayload,
} from '@langflower/shared/types/langflower-custom-palette.js';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerBusRequest } from '@langflower/common-nodes/run-host-services';
import type { LangflowerSession } from '../session/langflower-session.js';
import type { ResolveNodeDefinition } from '../workflow/workflow-document.js';
import { bridgeEmit } from './bridge-outbound.js';
import {
	connectAgentTool,
	disconnectAgentTool,
	type AgentToolChange,
	type AgentToolRequest,
} from './connect-agent-tool.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';

const isAgentToolRequest = (value: unknown): value is AgentToolRequest =>
	value !== null &&
	typeof value === 'object' &&
	'nodeType' in value &&
	typeof value.nodeType === 'string' &&
	'agent' in value &&
	typeof value.agent === 'string';

/** Every open tab shows the change, like an edit made on the canvas. */
const broadcastAgentToolChange = (
	bridge: LangflowerBridge,
	session: LangflowerSession,
	change: AgentToolChange,
): void => {
	if (!change.ok) {
		return;
	}

	if (change.addedNodes.length > 0) {
		bridgeEmit(bridge, 'editor.addNodes', change.addedNodes);
	}

	if (change.removedEdges.length > 0) {
		bridgeEmit(bridge, 'editor.deleteEdges', change.removedEdges);
	}

	if (change.addedEdges.length > 0) {
		bridgeEmit(bridge, 'editor.addEdges', change.addedEdges);
	}

	bridgeEmit(bridge, 'workflow.currentStatus.snapshot', {
		status: session.currentStatus,
	});
};

const requestCustomPaletteUpdate = (
	bridge: LangflowerBridge,
	payload: unknown,
): Promise<CustomPaletteSnapshotPayload> => {
	const body: Record<string, unknown> =
		payload !== null &&
		typeof payload === 'object' &&
		!Array.isArray(payload)
			? (payload as Record<string, unknown>)
			: {};
	const existingRequestId = body['requestId'];
	const requestId =
		typeof existingRequestId === 'string' && existingRequestId.length > 0
			? existingRequestId
			: crypto.randomUUID();
	const resultPromise = waitBusEvent(bridge['customPalette.snapshot'], {
		predicate: (snapshot: CustomPaletteSnapshotPayload) =>
			snapshot.requestId === requestId && snapshot.status !== 'compiling',
	});
	bridge.injectInbound(
		'customPalette.update.requested',
		{ ...body, requestId } as CustomPaletteUpdateRequestedPayload,
		'langflower-tools',
	);
	return resultPromise;
};

/** Resolves with the moved nodes (`[]` when nothing moved). */
const requestArrange = (
	bridge: LangflowerBridge,
): Promise<readonly WorkflowNodePersisted[]> => {
	const resultPromise = waitBusEvent(bridge['editor.updateNodes']);
	bridge.injectInbound('editor.arrange.requested', {}, 'langflower-tools');
	return resultPromise;
};

/**
 * The actions the Langflower Tools pack may ask for. Compile and arrange are bus
 * intents (wait-then-emit, MCP `emitAction` shape). Tool wiring needs an answer
 * with a reason, so it is a direct call and the bus only carries the facts.
 * Does not import `@langflower/mcp`.
 */
export const createLangflowerToolsRpc = (
	bridge: LangflowerBridge,
	session: LangflowerSession,
	resolveDefinition: ResolveNodeDefinition,
): LangflowerBusRequest => {
	const changeAgentTool = (
		apply: typeof connectAgentTool,
		payload: unknown,
	): AgentToolChange => {
		const change: AgentToolChange = isAgentToolRequest(payload)
			? apply(session, payload, resolveDefinition)
			: { ok: false, message: 'nodeType and agent are required.' };
		broadcastAgentToolChange(bridge, session, change);
		return change;
	};

	return async (intent, payload) => {
		switch (intent) {
			case 'customPalette.update.requested':
				return requestCustomPaletteUpdate(bridge, payload);
			case 'editor.arrange.requested':
				return requestArrange(bridge);
			case 'agentTool.connect':
				return changeAgentTool(connectAgentTool, payload);
			case 'agentTool.disconnect':
				return changeAgentTool(disconnectAgentTool, payload);
			default:
				throw new Error(
					`Langflower Tools does not allow intent: ${intent}`,
				);
		}
	};
};
