import { waitBusEvent } from '@langflower/shared/langflower-ws-waits';
import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import type {
	RunnerPermissionAskPayload,
	RunnerPermissionReplyPayload,
} from '@langflower/shared/types/langflower-config.js';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerBusRequest } from '@langflower/common-nodes/run-host-services';
import type { WorkflowPersistedGraph } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import type { WorkflowSessionAutosave } from '../workflow-sessions/workflow-session-autosave.js';
import type { WorkflowSessionStore } from '../workflow-sessions/workflow-session-store.js';
import { runWorkflowActivationSwitch } from './activate-workflow-switch.js';
import { bridgeEmit } from './bridge-outbound.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';
import {
	createWorkflowToolsRequest,
	type WorkflowToolsContext,
	type WorkflowToolsRequestDeps,
} from '../workflow-tools/tools-request.js';
import {
	emptyWorkflowGraph,
	type WorkflowToolsSurface,
} from '../workflow-tools/tools-surface.js';

/**
 * Every open tab shows an agent's edit like its own canvas edit. When nodes
 * came or went, the canvas zooms to fit, so the user sees what changed.
 */
const broadcastGraphChange = (
	bridge: LangflowerBridge,
	session: LangflowerSession,
	before: WorkflowPersistedGraph,
): void => {
	const after = session.activeWorkflow?.graph ?? emptyWorkflowGraph();
	const idsOf = (items: readonly { readonly id: string }[]) =>
		new Set(items.map((item) => item.id));
	const edgeIdsOf = (graph: WorkflowPersistedGraph) =>
		new Set(graph.edges.map((edge) => edge.edgeId));
	const beforeNodes = new Map(before.nodes.map((node) => [node.id, node]));
	const afterNodeIds = idsOf(after.nodes);
	const afterEdgeIds = edgeIdsOf(after);
	const beforeEdgeIds = edgeIdsOf(before);

	const changes = [
		[
			'editor.deleteEdges',
			before.edges.filter((edge) => !afterEdgeIds.has(edge.edgeId)),
		],
		[
			'editor.deleteNodes',
			before.nodes.filter((node) => !afterNodeIds.has(node.id)),
		],
		[
			'editor.addNodes',
			after.nodes.filter((node) => !beforeNodes.has(node.id)),
		],
		[
			'editor.updateNodes',
			after.nodes.filter((node) => {
				const previous = beforeNodes.get(node.id);
				return (
					previous !== undefined &&
					JSON.stringify(previous) !== JSON.stringify(node)
				);
			}),
		],
		[
			'editor.addEdges',
			after.edges.filter((edge) => !beforeEdgeIds.has(edge.edgeId)),
		],
	] as const;

	changes.forEach(([event, items]) => {
		if (items.length > 0) {
			bridgeEmit(bridge, event, [...items]);
		}
	});
	if (
		changes.some(
			([event, items]) =>
				(event === 'editor.addNodes' ||
					event === 'editor.deleteNodes') &&
				items.length > 0,
		)
	) {
		bridgeEmit(bridge, 'editor.fit', {});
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
		{ ...body, requestId },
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

/** What the activation switch needs beyond the workflow tool deps. */
export type LangflowerToolsActivationDeps = {
	readonly workflowSessions: WorkflowSessionStore;
	readonly autosave: WorkflowSessionAutosave;
	/** Stop a running (or parked HITL) run — interrupt-handler body. */
	readonly stopRun: () => Promise<void>;
};

/**
 * The editor bridge's surface for the Langflower Tools intents: compile and
 * arrange are bus round trips (the browser's palette and Arrange button), an
 * agent's edit broadcasts to every tab, and `activate_workflow` schedules the
 * stop-then-load switch. The intents themselves live in
 * `workflow-tools/tools-request.ts`, shared with a workflow call's inner run.
 */
const editorSurface = (
	bridge: LangflowerBridge,
	session: LangflowerSession,
	context: WorkflowToolsContext,
	activation: LangflowerToolsActivationDeps,
): WorkflowToolsSurface => ({
	openTarget: 'canvas',
	compilePacks: (force) =>
		requestCustomPaletteUpdate(bridge, force ? { force: true } : {}),
	arrangeCanvas: () => requestArrange(bridge),
	openChanged: (before) => {
		broadcastGraphChange(bridge, session, before);
	},
	catalogChanged: async () => {
		bridgeEmit(bridge, 'workflow.list.snapshot', {
			workflows: [...(await context.workflowService.list())],
		});
	},
	emitPermissionAsk: (ask: RunnerPermissionAskPayload) => {
		bridgeEmit(bridge, 'runner.permission.ask', ask);
	},
	emitPermissionAccepted: (reply: RunnerPermissionReplyPayload) => {
		bridgeEmit(bridge, 'runner.permission.accepted', reply);
	},
	activate: (workflowId) => {
		void runWorkflowActivationSwitch(
			{
				bridge,
				session,
				context,
				sessionDeps: {
					session,
					store: activation.workflowSessions,
					workflowService: context.workflowService,
					resolveDefinition: context.resolveDefinition,
					autosave: activation.autosave,
				},
				stopRun: activation.stopRun,
			},
			workflowId,
		).catch((error: unknown) => {
			const message =
				error instanceof Error ? error.message : String(error);
			process.stderr.write(
				`Langflower workflow activation failed: ${message}\n`,
			);
		});
	},
});

/**
 * The actions the Langflower Tools pack may ask for on the editor bridge. The
 * intent switch is shared with a workflow call's inner run (see
 * `workflow-tools/tools-request.ts`); this wires it to the browser session.
 */
export const createLangflowerToolsRpc = (
	bridge: LangflowerBridge,
	session: LangflowerSession,
	context: WorkflowToolsContext,
	activation: LangflowerToolsActivationDeps,
): LangflowerBusRequest => {
	const deps: WorkflowToolsRequestDeps = {
		session,
		context,
		surface: editorSurface(bridge, session, context, activation),
	};

	return createWorkflowToolsRequest(deps);
};
