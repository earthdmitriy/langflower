import type { NodeId } from '@langflower/runtime';
import type {
	WorkflowListEntry,
	WorkflowLoadedPayload,
	WorkflowPersistedGraph,
} from '@langflower/shared/types/langflower-workflow.js';
import { arrangeWorkflow } from '@langflower/shared/workflow/arrange/arrange-workflow.js';
import type { ArrangeCatalog } from '@langflower/shared/workflow/arrange/arrange-types.js';
import type { LangflowerSession } from '../../session/langflower-session.js';
import {
	applyEditorAddEdge,
	applyEditorAddNode,
	applyEditorArrange,
	applyEditorRemoveEdge,
	applyEditorRemoveNode,
	applyEditorUpdateNode,
	isRunActive,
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

export type WorkflowToolDeps = {
	readonly session: LangflowerSession;
	readonly workflowService: WorkflowService;
	readonly resolveDefinition: ResolveNodeDefinition;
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

/** `"current"` (or nothing), an id or name, or `{ create: name }`. */
export const resolveWorkflow = async (
	deps: WorkflowToolDeps,
	workflow: unknown,
): Promise<
	| { readonly ok: true; readonly workflow: ResolvedWorkflow }
	| { readonly ok: false; readonly message: string }
> => {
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

/** Apply checked edits through the canvas composers, so tabs and runs see them. */
const applyToOpenWorkflow = (
	deps: WorkflowToolDeps,
	edits: readonly PlannedEdit[],
):
	| { readonly ok: true; readonly ids: ReadonlyMap<string, string> }
	| { readonly ok: false; readonly summary: string } => {
	const { session, resolveDefinition } = deps;
	const ids = new Map<string, string>();
	const real = (nodeId: string): NodeId =>
		(ids.get(nodeId) ?? nodeId) as NodeId;

	const applyOne = (edit: PlannedEdit): boolean => {
		switch (edit.op) {
			case 'addNode': {
				const [node] = applyEditorAddNode(
					session,
					edit.payload,
					resolveDefinition,
				);
				if (node !== undefined) {
					ids.set(edit.nodeId, node.id);
				}
				return node !== undefined;
			}
			case 'updateNode':
				return (
					applyEditorUpdateNode(
						session,
						{
							nodeId: real(edit.nodeId),
							...(edit.params !== undefined
								? { params: edit.params }
								: {}),
							...(edit.inputs !== undefined
								? { inputs: edit.inputs }
								: {}),
							...(edit.label !== undefined
								? { ui: { label: edit.label } }
								: {}),
						},
						resolveDefinition,
					).length > 0
				);
			case 'removeNode':
				return (
					applyEditorRemoveNode(session, real(edit.nodeId)).length > 0
				);
			case 'addWire':
				return (
					applyEditorAddEdge(
						session,
						{
							...edit.edge,
							fromNodeId: real(edit.edge.fromNodeId),
							toNodeId: real(edit.edge.toNodeId),
						},
						resolveDefinition,
					).added.length > 0
				);
			case 'removeWire':
				return edit.edges.every((wire) => {
					const found = session.runtime.editor
						.getEdges()
						.find(
							(edge) =>
								edge.fromNodeId === real(wire.fromNodeId) &&
								edge.fromPort[0] === wire.fromPort[0] &&
								edge.toNodeId === real(wire.toNodeId) &&
								edge.toPort[0] === wire.toPort[0] &&
								edge.toPort[1] === wire.toPort[1],
						);
					return (
						found !== undefined &&
						applyEditorRemoveEdge(
							session,
							found.edgeId,
							resolveDefinition,
						).length > 0
					);
				});
		}
	};

	const broken = edits.find((edit) => !applyOne(edit));

	return broken === undefined
		? { ok: true, ids }
		: { ok: false, summary: broken.summary };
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

const newIdsLine = (
	edits: readonly PlannedEdit[],
	idOf: (nodeId: string) => string,
): readonly string[] => {
	const added = edits.flatMap((edit) =>
		edit.op === 'addNode' ? [`${edit.ref} = ${idOf(edit.nodeId)}`] : [],
	);
	return added.length > 0 ? [`New node ids: ${added.join(', ')}`] : [];
};

const changesLayout = (edits: readonly PlannedEdit[]): boolean =>
	edits.some((edit) => edit.op === 'addNode' || edit.op === 'removeNode');

/**
 * Composer: check the batch shape → find the workflow → check every edit on a
 * scratch copy → apply all of them (file or open workflow) → arrange when
 * nodes came or went. Nothing changes unless every edit passes.
 */
export const editWorkflow = async (
	deps: WorkflowToolDeps,
	request: { readonly workflow?: unknown; readonly edits?: unknown },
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
						...newIdsLine(plan.edits, (nodeId) => nodeId),
					].join('\n'),
				}
			: failed(`Nothing changed. ${saved.message}`);
	}

	// 4b. The open workflow: the same paths as canvas edits
	const applied = applyToOpenWorkflow(deps, plan.edits);

	if (changesLayout(plan.edits)) {
		applyEditorArrange(deps.session, deps.resolveDefinition);
	}

	return applied.ok
		? {
				ok: true,
				openChanged: true,
				text: [
					`Changed the open workflow "${name}"${target === 'running' ? ' during its run' : ''}. Not saved; the user saves it.`,
					...lines,
					...newIdsLine(
						plan.edits,
						(nodeId) => applied.ids.get(nodeId) ?? nodeId,
					),
				].join('\n'),
			}
		: {
				ok: false,
				openChanged: true,
				text: `Passed the checks but "${applied.summary}" could not be applied. The edits before it were applied.`,
			};
};
