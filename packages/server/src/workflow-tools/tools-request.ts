import { getCommonReactiveNodeCatalog } from '@langflower/common-nodes';
import type { LangflowerBusRequest } from '@langflower/common-nodes/run-host-services';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';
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
	createNoTextLaunchGate,
	createShellGate,
	createShellWiringGate,
	createWorkflowCallGate,
} from '../workflow/edit/shell-command-gate.js';
import { tryNode } from '../workflow/edit/try-node.js';
import {
	formatHarnessSettings,
	viewHarnessSettings,
} from '../config/view-harness-settings.js';
import {
	emptyWorkflowGraph,
	type WorkflowToolsSurface,
} from './tools-surface.js';

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Readonly<Record<string, unknown>>)
		: {};

/** The parts of `ServerContext` the intents read. */
export type WorkflowToolsContext = Pick<
	ServerContext,
	| 'workflowService'
	| 'resolveDefinition'
	| 'customNodeRegistry'
	| 'customPaletteService'
	| 'projectDir'
	| 'langflowerConfigService'
>;

/** What the shared intent switch needs to run. */
export type WorkflowToolsRequestDeps = {
	readonly session: LangflowerSession;
	readonly context: WorkflowToolsContext;
	readonly surface: WorkflowToolsSurface;
};

/**
 * The actions the Langflower Tools pack may ask for, over a host surface.
 * `createLangflowerToolsRpc` wires it to the editor bridge; a workflow call
 * wires it to the called workflow and its own file. The switch itself knows
 * neither: no `editor.*` broadcast, no canvas, no client.
 */
export const createWorkflowToolsRequest = ({
	session,
	context,
	surface,
}: WorkflowToolsRequestDeps): LangflowerBusRequest => {
	const deps: WorkflowToolDeps = {
		session,
		workflowService: context.workflowService,
		resolveDefinition: context.resolveDefinition,
		openTarget: surface.openTarget,
	};

	/** A change by an agent: the canvas (or the file) follows. */
	const change = async (
		run: () => Promise<WorkflowToolResult>,
	): Promise<WorkflowToolResult> => {
		const before = session.activeWorkflow?.graph ?? emptyWorkflowGraph();
		const result = await run();

		if (result.openChanged === true) {
			surface.openChanged(before);
		}

		if (result.fileChanged === true) {
			await surface.catalogChanged();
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

	const callerOf = (body: Readonly<Record<string, unknown>>) =>
		typeof body['callerId'] === 'string' ? body['callerId'] : undefined;

	/** A CLI node an agent sets or tries runs under that agent's `bash` permission. */
	const shellGateDeps = {
		session,
		langflowerConfigService: context.langflowerConfigService,
		emitPermissionAsk: surface.emitPermissionAsk,
		emitPermissionAccepted: surface.emitPermissionAccepted,
	};
	const shellGateFor = (body: Readonly<Record<string, unknown>>) =>
		createShellGate(shellGateDeps, callerOf(body));
	const noTextFor = (body: Readonly<Record<string, unknown>>) =>
		createNoTextLaunchGate(shellGateDeps, callerOf(body));
	const workflowCallFor = (body: Readonly<Record<string, unknown>>) =>
		createWorkflowCallGate(shellGateDeps, callerOf(body));

	return async (intent, payload) => {
		const body = asRecord(payload);

		switch (intent) {
			case 'customPalette.update.requested': {
				const refusal = await noTextFor(body)('', undefined);
				return refusal ?? surface.compilePacks(body['force'] === true);
			}
			case 'editor.arrange.requested':
				return surface.arrangeCanvas();
			case 'workflow.list': {
				const result = await listWorkflows(deps);
				// Tabs see files an agent wrote with raw file tools, without
				// reconnecting (WB-P3).
				await surface.catalogChanged();
				return result;
			}
			case 'workflow.read':
				return readWorkflow(deps, body, callerOf(body));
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
				const blocked = await noTextFor(body)('', undefined);
				if (blocked !== undefined) {
					return blocked;
				}

				const plan = await planWorkflowActivation(
					deps,
					body['workflow'],
				);

				if (!plan.ok) {
					return { ok: false, text: plan.text };
				}

				const activate = surface.activate;
				if (activate === undefined) {
					return {
						ok: false,
						text: [
							`Nothing changed. A run without an editor cannot open "${plan.name}" (${plan.workflowId}): there is no canvas to switch, and the run it would stop is the caller's.`,
							'Edit the workflow with edit_workflow instead; the caller decides when to open it.',
						].join('\n'),
					};
				}

				// The switch runs AFTER this result reaches the agent: it stops
				// the very run whose tool handler is awaiting us. A macrotask
				// lets the {ok,text} result resolve first (microtasks alone
				// would still settle inside this handler's await chain).
				setTimeout(() => {
					activate(plan.workflowId);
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
						{ ...deps, config, gateNoText: noTextFor(body) },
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
					{
						...context,
						gateShell: shellGateFor(body),
						gateNoText: noTextFor(body),
						gateWorkflowCall: workflowCallFor(body),
					},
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
