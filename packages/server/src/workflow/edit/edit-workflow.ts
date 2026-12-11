import type { NodeId } from '@langflower/runtime';
import type {
	WorkflowListEntry,
	WorkflowLoadedPayload,
	WorkflowPersistedGraph,
} from '@langflower/shared/types/langflower-workflow.js';
import { arrangeWorkflow } from '@langflower/shared/workflow/arrange/arrange-workflow.js';
import type { ArrangeCatalog } from '@langflower/shared/workflow/arrange/arrange-types.js';
import { getLiveWiredTools } from '../../bridge/get-live-wired-tools.js';
import type { LangflowerSession } from '../../session/langflower-session.js';
import {
	applyEditorArrange,
	applySessionGraphEdit,
	isRunActive,
	type SessionGraphEdit,
} from '../apply-editor-mutation.js';
import type { ResolveNodeDefinition } from '../workflow-document.js';
import { allocateWorkflowId, slugifyWorkflowId } from '../workflow-id.js';
import type { WorkflowService } from '../workflow.service.js';
import {
	planWorkflowEdits,
	type EditTarget,
	type PlannedEdit,
} from './plan-workflow-edits.js';
import { parseWorkflowEdits } from './workflow-edit.js';
import {
	SHELL_COMMAND_INPUT,
	SHELL_COMMAND_NODE_TYPES,
} from '@langflower/common-nodes/cli/shell-command-nodes';
import type { ShellWiringGate } from './shell-command-gate.js';

export type WorkflowToolDeps = {
	readonly session: LangflowerSession;
	readonly workflowService: WorkflowService;
	readonly resolveDefinition: ResolveNodeDefinition;
	/**
	 * Where `workflow: "current"` edits land. Omitted (the editor) leaves the
	 * open document unsaved for the user. `file` (a called workflow, whose run
	 * has no person at the canvas) saves the open workflow's file at once.
	 */
	readonly openTarget?: 'canvas' | 'file';
};

/** Editing also holds wires into a shell command to the agent's `bash` permission. */
export type EditWorkflowDeps = WorkflowToolDeps & {
	readonly gateShellWiring: ShellWiringGate;
};

/** What a workflow tool tells the agent. */
export type WorkflowToolResult = {
	readonly ok: boolean;
	readonly text: string;
	/** The open workflow changed, so the canvas must follow. */
	readonly openChanged?: true;
	/** A workflow file was written or created. */
	readonly fileChanged?: true;
};

const failed = (text: string): WorkflowToolResult => ({ ok: false, text });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

export type ResolvedWorkflow =
	| { readonly kind: 'open'; readonly document: WorkflowLoadedPayload }
	| {
			readonly kind: 'file';
			readonly document: WorkflowLoadedPayload;
			readonly created: boolean;
	  };

const sameName = (left: string, right: string): boolean =>
	left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * The `workflow` argument as the agent meant it. Some tool-call clients send
 * the `{ "create": "Name" }` object as a JSON string; read it as the object.
 */
export const workflowArgument = (workflow: unknown): unknown => {
	if (typeof workflow !== 'string' || !workflow.trim().startsWith('{')) {
		return workflow;
	}

	try {
		const parsed: unknown = JSON.parse(workflow);
		return isRecord(parsed) ? parsed : workflow;
	} catch {
		return workflow;
	}
};

/** `"current"` (or nothing), an id or name, or `{ create: name }`. */
export const resolveWorkflow = async (
	deps: WorkflowToolDeps,
	argument: unknown,
): Promise<
	| { readonly ok: true; readonly workflow: ResolvedWorkflow }
	| { readonly ok: false; readonly message: string }
> => {
	const workflow = workflowArgument(argument);
	const open = deps.session.activeWorkflow;
	const listed: readonly WorkflowListEntry[] =
		await deps.workflowService.list();

	if (isRecord(workflow) && typeof workflow['create'] === 'string') {
		const name = workflow['create'].trim();

		if (name.length === 0) {
			return { ok: false, message: '"create" needs a workflow name.' };
		}

		const now = new Date().toISOString();

		return {
			ok: true,
			workflow: {
				kind: 'file',
				created: true,
				document: {
					workflowId: allocateWorkflowId(
						slugifyWorkflowId(name),
						listed.map((entry) => entry.workflowId),
					),
					metadata: { name, createdAt: now, updatedAt: now },
					graph: {
						viewport: { x: 0, y: 0, scale: 1 },
						nodes: [],
						edges: [],
					},
				},
			},
		};
	}

	if (workflow === undefined || workflow === 'current') {
		return open === null
			? { ok: false, message: 'No workflow is open. Name one.' }
			: { ok: true, workflow: { kind: 'open', document: open } };
	}

	if (typeof workflow !== 'string') {
		return {
			ok: false,
			message:
				'"workflow" is "current", a workflow id or name, or { "create": "Name" }.',
		};
	}

	if (
		open !== null &&
		(open.workflowId === workflow || sameName(open.metadata.name, workflow))
	) {
		return { ok: true, workflow: { kind: 'open', document: open } };
	}

	const entry = listed.find(
		(item) => item.workflowId === workflow || sameName(item.name, workflow),
	);

	if (entry === undefined) {
		return {
			ok: false,
			message: `No workflow "${workflow}". Workflows: ${listed.map((item) => `${item.name} (${item.workflowId})`).join(', ') || 'none'}.`,
		};
	}

	const loaded = await deps.workflowService.load({
		workflowId: entry.workflowId,
	});

	return loaded.ok
		? {
				ok: true,
				workflow: {
					kind: 'file',
					created: false,
					document: loaded.document,
				},
			}
		: { ok: false, message: loaded.message };
};

/**
 * The checked graph as one edit of the open one: topology only, so nodes come
 * and go but do not change. Ids carry over, so new nodes and wires keep the ids
 * the planner gave them. A removed node loses its wires first, so the
 * planner's own splices arrive as added wires.
 */
const editToReach = (
	before: WorkflowPersistedGraph,
	after: WorkflowPersistedGraph,
): SessionGraphEdit => {
	const beforeNodes = new Map(before.nodes.map((node) => [node.id, node]));
	const afterNodeIds = new Set(after.nodes.map((node) => node.id));
	const beforeEdgeIds = new Set(before.edges.map((edge) => edge.edgeId));
	const afterEdgeIds = new Set(after.edges.map((edge) => edge.edgeId));

	return {
		addNodes: after.nodes.filter((node) => !beforeNodes.has(node.id)),
		removeNodes: before.nodes
			.filter((node) => !afterNodeIds.has(node.id))
			.map((node) => node.id as NodeId),
		removeEdges: before.edges
			.filter((edge) => !afterEdgeIds.has(edge.edgeId))
			.map((edge) => edge.edgeId),
		addEdges: after.edges.filter((edge) => !beforeEdgeIds.has(edge.edgeId)),
	};
};

const arrangeGraph = (
	graph: WorkflowPersistedGraph,
	resolveDefinition: ResolveNodeDefinition,
): WorkflowPersistedGraph => {
	const catalog: ArrangeCatalog = new Map(
		graph.nodes.flatMap((node) => {
			const definition = resolveDefinition(node);
			return definition === undefined
				? []
				: ([[node.type, definition]] as const);
		}),
	);
	const arranged = arrangeWorkflow(graph, catalog);
	return arranged.ok ? arranged.graph : graph;
};

const newIdsLine = (edits: readonly PlannedEdit[]): readonly string[] => {
	const added = edits.flatMap((edit) =>
		edit.op === 'addNode' ? [`${edit.ref} = ${edit.nodeId}`] : [],
	);
	return added.length > 0 ? [`New node ids: ${added.join(', ')}`] : [];
};

/** Tool ids the agent's `tools` input gets from its wires right now. */
const wiredToolIds = (
	session: LangflowerSession,
	agentNodeId: string,
): ReadonlySet<string> =>
	new Set(
		getLiveWiredTools(session, agentNodeId, new Map()).map(
			(tool) => tool.toolId,
		),
	);

/**
 * The calling agent's tools this edit added or took away. A model tends to
 * assume its tool list is fixed, so the result names the change.
 */
const ownToolsLines = (
	before: ReadonlySet<string>,
	after: ReadonlySet<string>,
): readonly string[] => {
	const added = [...after].filter((id) => !before.has(id));
	const removed = [...before].filter((id) => !after.has(id));

	return [
		...(added.length > 0
			? [
					`Your tools now include: ${added.join(', ')}. Call them directly by name on your next step.`,
				]
			: []),
		...(removed.length > 0
			? [`No longer in your tools: ${removed.join(', ')}.`]
			: []),
	];
};

const changesLayout = (edits: readonly PlannedEdit[]): boolean =>
	edits.some((edit) => edit.op === 'addNode' || edit.op === 'removeNode');

/**
 * Composer: check the batch shape → find the workflow → check every edit on a
 * scratch copy → apply all of them (file or open workflow) → arrange when
 * nodes came or went. Nothing changes unless every edit passes.
 *
 * The open workflow goes through the canvas path (live edit during a run). A
 * called workflow's run has no person to press Save, so with `openTarget:
 * 'file'` the same edit is also written to the workflow file at once.
 */
export const editWorkflow = async (
	deps: EditWorkflowDeps,
	request: { readonly workflow?: unknown; readonly edits?: unknown },
	callerId?: string,
): Promise<WorkflowToolResult> => {
	// 1. Shape of the batch
	const parsed = parseWorkflowEdits(request.edits);

	if (!parsed.ok) {
		return failed(`Nothing changed.\n${parsed.errors.join('\n')}`);
	}

	// 2. Which workflow, and how it can change now
	const resolved = await resolveWorkflow(deps, request.workflow);

	if (!resolved.ok) {
		return failed(`Nothing changed.\n${resolved.message}`);
	}

	const { workflow } = resolved;
	const locked = workflow.kind === 'open' && deps.session.isGraphLocked();

	if (locked && !isRunActive(deps.session)) {
		return failed(
			'Nothing changed. The workflow is starting; try again in a moment.',
		);
	}

	const target: EditTarget =
		workflow.kind === 'file' ? 'file' : locked ? 'running' : 'idle';

	// 3. Check every edit on a scratch copy
	const plan = planWorkflowEdits({
		document: workflow.document,
		edits: parsed.edits,
		resolveDefinition: deps.resolveDefinition,
		target,
	});

	if (!plan.ok) {
		return failed(`Nothing changed.\n${plan.errors.join('\n')}`);
	}

	const before = new Set(
		workflow.document.graph.edges.map((edge) => edge.edgeId),
	);
	const shellTypes = plan.graph.edges
		.filter(
			(edge) =>
				!before.has(edge.edgeId) &&
				edge.toPort[0] === SHELL_COMMAND_INPUT,
		)
		.flatMap((edge) => {
			const type = plan.graph.nodes.find(
				(node) => node.id === edge.toNodeId,
			)?.type;
			return type !== undefined && SHELL_COMMAND_NODE_TYPES.includes(type)
				? [type]
				: [];
		});
	const refusal = await deps.gateShellWiring(shellTypes);

	if (refusal !== undefined) {
		return refusal;
	}

	const name = workflow.document.metadata.name;
	const lines = plan.edits.map((edit) => `- ${edit.summary}`);

	// 4a. A workflow that is not open: write the file
	if (workflow.kind === 'file') {
		const saved = await deps.workflowService.save({
			workflowId: workflow.document.workflowId,
			metadata: {
				...workflow.document.metadata,
				updatedAt: new Date().toISOString(),
			},
			graph: changesLayout(plan.edits)
				? arrangeGraph(plan.graph, deps.resolveDefinition)
				: plan.graph,
		});

		return saved.ok
			? {
					ok: true,
					fileChanged: true,
					text: [
						`${workflow.created ? 'Created' : 'Saved'} "${name}" (${workflow.document.workflowId}):`,
						...lines,
						...newIdsLine(plan.edits),
					].join('\n'),
				}
			: failed(`Nothing changed. ${saved.message}`);
	}

	// 4b. The open workflow: one edit, the same path as canvas edits. During
	// a run, compare the caller's tools before and after.
	const caller = target === 'running' ? callerId : undefined;
	const toolsBefore =
		caller === undefined ? undefined : wiredToolIds(deps.session, caller);
	const applied = applySessionGraphEdit(
		deps.session,
		editToReach(workflow.document.graph, plan.graph),
		deps.resolveDefinition,
	);

	if (!applied.ok) {
		return failed(`Nothing changed. ${applied.reason}`);
	}

	if (changesLayout(plan.edits)) {
		applyEditorArrange(deps.session, deps.resolveDefinition);
	}

	// A called workflow (or any run with no person at the canvas): the open
	// document is this run's own graph, so write it to its file at once.
	if (deps.openTarget === 'file') {
		const active = deps.session.activeWorkflow;
		const saved =
			active === null
				? { ok: false as const, message: 'No open workflow.' }
				: await deps.workflowService.save({
						...active,
						metadata: {
							...active.metadata,
							updatedAt: new Date().toISOString(),
						},
					});

		return saved.ok
			? {
					ok: true,
					openChanged: true,
					fileChanged: true,
					text: [
						`Changed "${name}"${target === 'running' ? ' during its run' : ''} and saved its file (no one is at the canvas to save it).`,
						...lines,
						...newIdsLine(plan.edits),
						...(caller === undefined || toolsBefore === undefined
							? []
							: ownToolsLines(
									toolsBefore,
									wiredToolIds(deps.session, caller),
								)),
					].join('\n'),
				}
			: failed(`Nothing changed. ${saved.message}`);
	}

	return {
		ok: true,
		openChanged: true,
		text: [
			`Changed the open workflow "${name}"${target === 'running' ? ' during its run' : ''}. Not saved; the user saves it.`,
			...lines,
			...newIdsLine(plan.edits),
			...(caller === undefined || toolsBefore === undefined
				? []
				: ownToolsLines(
						toolsBefore,
						wiredToolIds(deps.session, caller),
					)),
		].join('\n'),
	};
};
