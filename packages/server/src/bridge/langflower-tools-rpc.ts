import { waitBusEvent } from '@langflower/shared/langflower-ws-waits';
import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import type {
	RunnerPermissionAskPayload,
	RunnerPermissionReplyPayload,
} from '@langflower/shared/types/langflower-config.js';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerBusRequest } from '@langflower/common-nodes/run-host-services';
import { getCommonReactiveNodeCatalog } from '@langflower/common-nodes';
import type { WorkflowPersistedGraph } from '@langflower/shared/types/langflower-workflow.js';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import type { WorkflowSessionAutosave } from '../workflow-sessions/workflow-session-autosave.js';
import type { WorkflowSessionStore } from '../workflow-sessions/workflow-session-store.js';
import { planWorkflowActivation } from '../workflow/edit/activate-workflow.js';
import { editNode, readNode } from '../workflow/edit/edit-node.js';
import {
	editWorkflow,
	type WorkflowToolDeps,
	type WorkflowToolResult,
} from '../workflow/edit/edit-workflow.js';
import {
	describeNodeTypes,
	listWorkflows,
	readWorkflow,
} from '../workflow/edit/read-workflow.js';
import {
	createShellGate,
	createShellWiringGate,
} from '../workflow/edit/shell-command-gate.js';
import { tryNode } from '../workflow/edit/try-node.js';
import {
	formatHarnessSettings,
	viewHarnessSettings,
} from '../config/view-harness-settings.js';
import { runWorkflowActivationSwitch } from './activate-workflow-switch.js';
import { bridgeEmit } from './bridge-outbound.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Readonly<Record<string, unknown>>)
		: {};

const emptyGraph: WorkflowPersistedGraph = {
	viewport: { x: 0, y: 0, scale: 1 },
	nodes: [],
	edges: [],
};

/**
 * Every open tab shows an agent's edit like its own canvas edit. When nodes
 * came or went, the canvas zooms to fit, so the user sees what changed.
 */
const broadcastGraphChange = (
	bridge: LangflowerBridge,
	session: LangflowerSession,
	before: WorkflowPersistedGraph,
): void => {
	const after = session.activeWorkflow?.graph ?? emptyGraph;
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
 * The actions the Langflower Tools pack may ask for. Compile and arrange are bus
 * intents (wait-then-emit, MCP `emitAction` shape). The workflow tools answer
 * with text for the agent, so they are direct calls; the bus only carries the
 * resulting facts. Does not import `@langflower/mcp`.
 */
export const createLangflowerToolsRpc = (
	bridge: LangflowerBridge,
	session: LangflowerSession,
	context: Pick<
		ServerContext,
		| 'workflowService'
		| 'resolveDefinition'
		| 'customNodeRegistry'
		| 'projectDir'
		| 'langflowerConfigService'
	>,
	activation: LangflowerToolsActivationDeps,
): LangflowerBusRequest => {
	const deps: WorkflowToolDeps = {
		session,
		workflowService: context.workflowService,
		resolveDefinition: context.resolveDefinition,
	};

	/** A change by an agent: every tab follows the open workflow, the list a file. */
	const change = async (
		run: () => Promise<WorkflowToolResult>,
	): Promise<WorkflowToolResult> => {
		const before = session.activeWorkflow?.graph ?? emptyGraph;
		const result = await run();

		if (result.openChanged === true) {
			broadcastGraphChange(bridge, session, before);
		}

		if (result.fileChanged === true) {
			bridgeEmit(bridge, 'workflow.list.snapshot', {
				workflows: [...(await context.workflowService.list())],
			});
		}

		return result;
	};

	const nodeTypes = () => {
		const custom = context.customNodeRegistry.list();
		const customTypes = new Set(custom.map((item) => item.type));
		return [
			...Object.values(getCommonReactiveNodeCatalog()).filter(
				(item) => !customTypes.has(item.type),
			),
			...custom,
		];
	};

	/** A CLI node an agent sets or tries runs under that agent's `bash` permission. */
	const shellGateDeps = {
		session,
		langflowerConfigService: context.langflowerConfigService,
		emitPermissionAsk: (ask: RunnerPermissionAskPayload) =>
			bridgeEmit(bridge, 'runner.permission.ask', ask),
		emitPermissionAccepted: (reply: RunnerPermissionReplyPayload) =>
			bridgeEmit(bridge, 'runner.permission.accepted', reply),
	};
	const callerOf = (body: Readonly<Record<string, unknown>>) =>
		typeof body['callerId'] === 'string' ? body['callerId'] : undefined;
	const shellGateFor = (body: Readonly<Record<string, unknown>>) =>
		createShellGate(shellGateDeps, callerOf(body));

	return async (intent, payload) => {
		const body = asRecord(payload);

		switch (intent) {
			case 'customPalette.update.requested':
				return requestCustomPaletteUpdate(bridge, payload);
			case 'editor.arrange.requested':
				return requestArrange(bridge);
			case 'workflow.list': {
				const result = await listWorkflows(deps);
				// Tabs see files an agent wrote with raw file tools, without
				// reconnecting (WB-P3).
				bridgeEmit(bridge, 'workflow.list.snapshot', {
					workflows: [...(await context.workflowService.list())],
				});
				return result;
			}
			case 'workflow.read':
				return readWorkflow(
					deps,
					body,
					typeof body['callerId'] === 'string'
						? body['callerId']
						: undefined,
				);
			case 'workflow.edit':
				return change(() =>
					editWorkflow(
						{
							...deps,
							gateShellWiring: createShellWiringGate(
								shellGateDeps,
								callerOf(body),
							),
						},
						body,
						callerOf(body),
					),
				);
			case 'workflow.activate': {
				const plan = await planWorkflowActivation(
					deps,
					body['workflow'],
				);

				if (!plan.ok) {
					return { ok: false, text: plan.text };
				}

				// The switch runs AFTER this result reaches the agent: it stops
				// the very run whose tool handler is awaiting us. A macrotask
				// lets the {ok,text} result resolve first (microtasks alone
				// would still settle inside this handler's await chain).
				setTimeout(() => {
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
						plan.workflowId,
					).catch((error: unknown) => {
						const message =
							error instanceof Error
								? error.message
								: String(error);
						process.stderr.write(
							`Langflower workflow activation failed: ${message}\n`,
						);
					});
				}, 0);

				return {
					ok: true,
					text: [
						`Opening "${plan.name}" (${plan.workflowId})${plan.alreadyOpen ? ' — already open; restarting from the saved file' : ''}.`,
						'This run stops now and a fresh session opens from the saved workflow file. This conversation stays in its session tab.',
					].join('\n'),
				};
			}
			case 'node.read':
				return readNode(
					{
						...deps,
						config: await context.langflowerConfigService.read(),
					},
					body,
				);
			case 'node.edit': {
				const config = await context.langflowerConfigService.read();
				return change(() =>
					editNode(
						{ ...deps, config, gateShell: shellGateFor(body) },
						body,
					),
				);
			}
			case 'nodeTypes.describe':
				return describeNodeTypes(
					nodeTypes(),
					await context.langflowerConfigService.read(),
					body,
				);
			case 'node.try':
				return tryNode(
					{ ...context, gateShell: shellGateFor(body) },
					body,
				);
			case 'harness.settings.view':
				// The tool side formats { ok, text }; a bare string would be
				// reported as "Unexpected result".
				return {
					ok: true,
					text: formatHarnessSettings(
						viewHarnessSettings(
							await context.langflowerConfigService.read(),
						),
					),
				};
			default:
				throw new Error(
					`Langflower Tools does not allow intent: ${intent}`,
				);
		}
	};
};
