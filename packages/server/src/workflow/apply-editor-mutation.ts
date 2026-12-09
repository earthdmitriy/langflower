import {
	contextSymbol,
	type ReactiveNodeDefinition,
} from '@langflower/node-sdk';
import {
	wireTypeIs,
	type EdgeId,
	type NodeId,
	type RuntimeEdge,
	type RuntimeEditor,
	type RuntimeGraphChange,
	type RuntimeGraphEdit,
	type RuntimeGraphEditResult,
	type RuntimeNode,
	type RuntimeSeedPortValue,
} from '@langflower/runtime';
import type {
	EditorAddEdgeRequestedPayload,
	EditorAddNodeRequestedPayload,
	EditorPasteRequestedPayload,
	EditorUpdateNodeRequestedPayload,
} from '@langflower/shared/types/langflower-editor.js';
import type {
	WorkflowLoadedPayload,
	WorkflowNodePersisted,
} from '@langflower/shared/types/langflower-workflow.js';
import { arrangeWorkflow } from '@langflower/shared/workflow/arrange/arrange-workflow.js';
import type { ArrangeCatalog } from '@langflower/shared/workflow/arrange/arrange-types.js';
import { isLiveToolWire } from '@langflower/shared/workflow/live-tool-edit.js';
import { defer, isObservable, of, switchMap, type Observable } from 'rxjs';
import type { LangflowerSession } from '../session/langflower-session.js';
import type { ResolveNodeDefinition } from './workflow-document.js';
import { prunePersistedInputs } from './workflow-persisted-inputs.js';

export type EditorAddEdgeResult = {
	readonly removed: readonly RuntimeEdge[];
	readonly added: readonly RuntimeEdge[];
};

const emptyAddEdgeResult: EditorAddEdgeResult = {
	removed: [],
	added: [],
};

const defaultParamsFromDefinition = (
	definition: ReactiveNodeDefinition,
): Readonly<Record<string, unknown>> => {
	const uiSchema = definition.uiSchema as readonly {
		readonly field: string;
		readonly default?: unknown;
	}[];

	return Object.fromEntries(
		uiSchema
			.filter((item) => item.default !== undefined)
			.map((item) => [item.field, item.default]),
	);
};

const hasUpdateNodeFields = (
	payload: EditorUpdateNodeRequestedPayload,
): boolean =>
	payload.position !== undefined ||
	payload.ui !== undefined ||
	payload.params !== undefined ||
	payload.inputs !== undefined;

const patchPersistedNodeUi = (
	node: WorkflowNodePersisted,
	payload: EditorUpdateNodeRequestedPayload,
): WorkflowNodePersisted => ({
	...node,
	ui: {
		...node.ui,
		position: {
			...node.ui.position,
			...(payload.position ?? {}),
			...(payload.ui?.width !== undefined
				? { width: payload.ui.width }
				: {}),
			...(payload.ui?.height !== undefined
				? { height: payload.ui.height }
				: {}),
		},
		...(payload.ui?.label !== undefined ? { label: payload.ui.label } : {}),
	},
});

const normalizeNodeParams = (
	type: string,
	params: Readonly<Record<string, unknown>> | undefined,
	resolveDefinition: ResolveNodeDefinition,
	existing: Pick<WorkflowNodePersisted, 'type' | 'params'>,
): Readonly<Record<string, unknown>> => {
	if (params === undefined) {
		return {};
	}

	const definition = resolveDefinition(existing);

	if (definition === undefined || type !== existing.type) {
		return params;
	}

	const normalized = { ...params };
	const uiSchema = definition.uiSchema as readonly {
		readonly field: string;
		readonly type?: string;
	}[];

	for (const field of uiSchema) {
		if (field.type !== 'number') {
			continue;
		}

		const raw = normalized[field.field];

		if (typeof raw !== 'string') {
			continue;
		}

		const trimmed = raw.trim();
		if (trimmed === '') {
			normalized[field.field] = 0;
			continue;
		}

		const parsed = Number(trimmed);
		normalized[field.field] = Number.isFinite(parsed) ? parsed : 0;
	}

	return normalized;
};

const normalizeNodeInputs = (
	type: string,
	inputs: Readonly<Record<string, unknown>> | undefined,
	resolveDefinition: ResolveNodeDefinition,
	existing: Pick<WorkflowNodePersisted, 'type' | 'params'>,
): Readonly<Record<string, unknown>> => {
	if (inputs === undefined) {
		return {};
	}

	const definition = resolveDefinition(existing);

	if (definition === undefined || type !== existing.type) {
		return inputs;
	}

	const normalized = { ...inputs };

	for (const inputConfig of definition.inputsConfigs) {
		if (typeof inputConfig.portId !== 'string') {
			continue;
		}

		const raw = normalized[inputConfig.portId];

		if (typeof raw !== 'string') {
			continue;
		}

		if (wireTypeIs(inputConfig.wireType, 'number')) {
			const trimmed = raw.trim();
			const parsed = trimmed === '' ? 0 : Number(trimmed);
			normalized[inputConfig.portId] = Number.isFinite(parsed)
				? parsed
				: 0;
		} else if (wireTypeIs(inputConfig.wireType, 'boolean')) {
			normalized[inputConfig.portId] = raw === 'true';
		}
	}

	return prunePersistedInputs(normalized, definition);
};

export const normalizeEditorUpdateNodePayload = (
	payload: EditorUpdateNodeRequestedPayload,
	existing: Pick<WorkflowNodePersisted, 'type' | 'params'>,
	resolveDefinition: ResolveNodeDefinition,
): EditorUpdateNodeRequestedPayload => {
	if (payload.params === undefined && payload.inputs === undefined) {
		return payload;
	}

	return {
		...payload,
		...(payload.params !== undefined
			? {
					params: normalizeNodeParams(
						existing.type,
						payload.params,
						resolveDefinition,
						existing,
					),
				}
			: {}),
		...(payload.inputs !== undefined
			? {
					inputs: normalizeNodeInputs(
						existing.type,
						payload.inputs,
						resolveDefinition,
						existing,
					),
				}
			: {}),
	};
};

type NodeInput = RuntimeNode['inputs'][string];

/**
 * Connect one input to its saved value, or to the type's default when none is
 * saved. Building a node and changing a value later take this one path: a new
 * value is a new source for the same input, so the node is not rebuilt and a
 * running node gets it as its next value.
 */
const connectInputValue = (
	input: NodeInput,
	config: ReactiveNodeDefinition['inputsConfigs'][number],
	inputs: WorkflowNodePersisted['inputs'],
): void => {
	if (typeof config.portId !== 'string') {
		return;
	}

	// HITL ports stay inactive until `pushIntoInput` (composer Start /
	// reply). Connecting a persisted Chat Input message here would
	// double-emit when cold-start does startNode + pushIntoInput.
	if (config.hitl !== undefined) {
		return;
	}

	// ADR-028: persisted inputs are overrides only. Missing keys get the
	// *current* definition defaultValue (not a baked copy from disk).
	if (Object.hasOwn(inputs, config.portId)) {
		input.connect(of(inputs[config.portId]));
		return;
	}

	// `connect(of(null))` emits raw `null` and breaks @rx-evo
	// `isSuccess` (reads `.state` on null). Leave null-default ports
	// inactive; they are not part of LLM inventory `combineInputs`.
	if (config.defaultValue === undefined || config.defaultValue === null) {
		input.disconnect();
		return;
	}

	input.connect(of(config.defaultValue));
};

/**
 * Connect the inputs whose saved values changed, on the node already in the
 * graph. A wired input keeps its wire.
 */
const connectChangedInputValues = (
	session: LangflowerSession,
	before: WorkflowNodePersisted,
	after: WorkflowNodePersisted,
	resolveDefinition: ResolveNodeDefinition,
): void => {
	const node = session.runtime.editor.getNode(after.id as NodeId);
	const definition = resolveDefinition(after);

	if (node === false || definition === undefined) {
		return;
	}

	const wired = new Set(
		session.runtime.editor
			.getEdges()
			.filter((edge) => edge.toNodeId === after.id)
			.map((edge) => edge.toPort[0]),
	);

	definition.inputsConfigs
		.filter(
			(config) =>
				typeof config.portId === 'string' &&
				!wired.has(config.portId) &&
				!sameJson(
					before.inputs[config.portId],
					after.inputs[config.portId],
				),
		)
		.forEach((config) => {
			const input =
				typeof config.portId === 'string'
					? node.inputs[config.portId]
					: undefined;
			if (input !== undefined) {
				connectInputValue(input, config, after.inputs);
			}
		});
};

export const materializeRuntimeNode = (
	node: WorkflowNodePersisted,
	resolveDefinition: ResolveNodeDefinition,
) => {
	const definition = resolveDefinition(node);

	if (definition === undefined) {
		return undefined;
	}

	const instance = definition.getInstance();

	for (const config of definition.inputsConfigs) {
		const input =
			typeof config.portId === 'string'
				? instance.inputs[config.portId]
				: undefined;

		if (input !== undefined) {
			connectInputValue(input, config, node.inputs);
		}
	}

	return {
		nodeId: node.id as NodeId,
		inputs: instance.inputs,
		outputs: instance.outputs,
		bypassPorts: instance.bypassPorts,
		...(instance.emitOncePerActivation === true
			? { emitOncePerActivation: true }
			: {}),
		...(instance.stopsRun === true ? { stopsRun: true } : {}),
		...(instance.chatEntry === true ? { chatEntry: true } : {}),
		...(instance.feedVisitBoundary === true
			? { feedVisitBoundary: true }
			: {}),
		...(instance.state !== undefined ? { state: instance.state } : {}),
	};
};

type SyncActiveWorkflowTopologyOptions = {
	readonly upsertNodes?: readonly WorkflowNodePersisted[];
};

/**
 * Single-writer for live graph topology.
 * RuntimeEditor is authoritative for which nodes/edges exist; session document
 * keeps persisted payloads (type/params/inputs/ui) keyed by node id.
 * Call after every successful editor topology mutation (and after payload
 * upserts that must stay aligned with the editor).
 */
const syncActiveWorkflowTopologyFromEditor = (
	session: LangflowerSession,
	options: SyncActiveWorkflowTopologyOptions = {},
): void => {
	const active = session.activeWorkflow;

	if (active === null) {
		return;
	}

	const previousById = new Map(
		active.graph.nodes.map((node) => [node.id, node] as const),
	);
	const upsertById = new Map(
		(options.upsertNodes ?? []).map((node) => [node.id, node] as const),
	);

	const nodes = session.runtime.editor
		.getNodes()
		.map((runtimeNode) => {
			const id = runtimeNode.nodeId as string;
			return upsertById.get(id) ?? previousById.get(id);
		})
		.filter((node): node is WorkflowNodePersisted => node !== undefined);

	session.activeWorkflow = {
		...active,
		graph: {
			...active.graph,
			nodes,
			edges: [...session.runtime.editor.getEdges()],
		},
	};
	session.markDirty();
};

export type EditorPasteResult = {
	readonly nodes: readonly WorkflowNodePersisted[];
	readonly edges: readonly RuntimeEdge[];
};

const emptyPasteResult: EditorPasteResult = {
	nodes: [],
	edges: [],
};

/**
 * The graph is locked while a start is still preparing, too. Nothing may change
 * then: the runner would wire a node that has no run context.
 */
export const isRunActive = (session: LangflowerSession): boolean =>
	session.runtime.runner.status === 'running';

/** One change to the open workflow: saved nodes and runtime graph together. */
export type SessionGraphEdit = {
	/** New nodes as saved; their ids are kept. */
	readonly addNodes?: readonly WorkflowNodePersisted[];
	/**
	 * Changed saved nodes. Changed input values connect to the node in place;
	 * `rebind` swaps the runtime instance (a new build of the node type).
	 */
	readonly updateNodes?: readonly {
		readonly node: WorkflowNodePersisted;
		readonly rebind: boolean;
	}[];
	readonly removeNodes?: readonly NodeId[];
	readonly removeEdges?: readonly EdgeId[];
	readonly addEdges?: RuntimeGraphEdit['addEdges'];
};

export type SessionGraphEditResult =
	| {
			readonly ok: true;
			readonly change: RuntimeGraphChange;
			readonly added: readonly WorkflowNodePersisted[];
			readonly updated: readonly WorkflowNodePersisted[];
			readonly removed: readonly WorkflowNodePersisted[];
	  }
	| { readonly ok: false; readonly reason: string };

const sameJson = (left: unknown, right: unknown): boolean =>
	JSON.stringify(left) === JSON.stringify(right);

const noGraphChange: RuntimeGraphEditResult = {
	ok: true,
	addedNodes: [],
	swappedNodes: [],
	removedNodes: [],
	addedEdges: [],
	removedEdges: [],
};

/** True when the edit changes the runtime graph, not only saved fields. */
const touchesGraph = (edit: SessionGraphEdit): boolean =>
	(edit.addNodes ?? []).length > 0 ||
	(edit.updateNodes ?? []).some(({ rebind }) => rebind) ||
	(edit.removeNodes ?? []).length > 0 ||
	(edit.removeEdges ?? []).length > 0 ||
	(edit.addEdges ?? []).length > 0;

/**
 * How a running workflow takes an edit. Settings reach the node now; any
 * graph change goes to the runner, which wires what joins the run now. Agent
 * tool wires are read from the live graph (Live edit 1a), so the runner only
 * records them.
 */
type RunRoute =
	| { readonly ok: true; readonly via: 'graph' }
	| {
			readonly ok: true;
			readonly via: 'runner';
			readonly readsLive: (edge: Omit<RuntimeEdge, 'edgeId'>) => boolean;
	  }
	| { readonly ok: false; readonly reason: string };

const runRoute = (
	session: LangflowerSession,
	edit: SessionGraphEdit,
	resolveDefinition: ResolveNodeDefinition,
): RunRoute => {
	const refuse = (reason: string): RunRoute => ({ ok: false, reason });

	const saved = new Map(
		[
			...(session.activeWorkflow?.graph.nodes ?? []),
			...(edit.addNodes ?? []),
		].map((node) => [node.id, node] as const),
	);
	const definitionOf = (nodeId: string) => {
		const node = saved.get(nodeId);
		return node === undefined ? undefined : resolveDefinition(node);
	};

	if (
		(edit.updateNodes ?? []).some(
			({ node, rebind }) => rebind || !saved.has(node.id),
		)
	) {
		return refuse('Nodes cannot be rebuilt while the workflow runs.');
	}

	if (!touchesGraph(edit)) {
		return { ok: true, via: 'graph' };
	}

	if (!isRunActive(session)) {
		return refuse('The workflow is starting; try again in a moment.');
	}

	const asking = new Set(
		[...session.askUserAsks.list(), ...session.permissionAsks.list()].map(
			(ask) => ask.nodeId,
		),
	);
	const waiting = (edit.removeNodes ?? []).find((nodeId) =>
		asking.has(nodeId),
	);

	if (waiting !== undefined) {
		return refuse(
			`Node ${waiting} is waiting for an answer to its question; answer it first.`,
		);
	}

	return {
		ok: true,
		via: 'runner',
		readsLive: (edge) =>
			isLiveToolWire({
				from: definitionOf(edge.fromNodeId),
				fromPortId: edge.fromPort[0],
				to: definitionOf(edge.toNodeId),
				toPortId: edge.toPort[0],
			}),
	};
};

/**
 * The run context of a node, built when it is subscribed, from what the
 * active run holds (`RunResources`).
 */
const liveContext$ = (
	session: LangflowerSession,
	node: WorkflowNodePersisted,
): Observable<unknown> =>
	defer(
		() =>
			session.runContextOf(node) ??
			Promise.reject(
				new Error('This run cannot build a context for this node.'),
			),
	).pipe(switchMap((value) => (isObservable(value) ? value : of(value))));

/** The context seed of a node joining the active run. */
const liveContextSeeds = (
	session: LangflowerSession,
	node: WorkflowNodePersisted,
): RuntimeSeedPortValue[] => [
	{ portId: contextSymbol, slotIndex: 0, value: liveContext$(session, node) },
];

/**
 * Changed settings during a run: the node in the run gets a new context with
 * them. Each node takes it from its next step (an agent on its next turn).
 */
const connectChangedSettings = (
	session: LangflowerSession,
	after: WorkflowNodePersisted,
): void => {
	const node = session.runtime.editor.getNode(after.id as NodeId);
	const context = node === false ? undefined : node.inputs[contextSymbol];

	context?.connect(liveContext$(session, after));
};

/**
 * Composer: run route → runtime instances → one transaction (the editor's, or
 * the runner's during a run) → saved workflow from the editor. Every change to
 * the open workflow goes through here, so it is all or nothing. `hotSwap`
 * (recompiled custom nodes) skips the run route: it only swaps instances.
 */
export const applySessionGraphEdit = (
	session: LangflowerSession,
	edit: SessionGraphEdit,
	resolveDefinition: ResolveNodeDefinition,
	options: { readonly hotSwap?: true } = {},
): SessionGraphEditResult => {
	const active = session.activeWorkflow;

	if (active === null) {
		return { ok: false, reason: 'No workflow is open.' };
	}

	const locked = session.isGraphLocked();
	const route: RunRoute =
		locked && options.hotSwap !== true
			? runRoute(session, edit, resolveDefinition)
			: { ok: true, via: 'graph' };

	if (!route.ok) {
		return route;
	}

	// 1. Runtime instances for new and rebound nodes
	const addNodes = (edit.addNodes ?? []).map((node) =>
		materializeRuntimeNode(node, resolveDefinition),
	);
	const rebound = (edit.updateNodes ?? []).filter(({ rebind }) => rebind);
	const swaps = rebound.map(({ node }) =>
		materializeRuntimeNode(node, resolveDefinition),
	);
	const missing = [
		...(edit.addNodes ?? []).filter((_, index) => !addNodes[index]),
		...rebound.flatMap(({ node }, index) =>
			swaps[index] === undefined ? [node] : [],
		),
	][0];

	if (missing !== undefined) {
		return {
			ok: false,
			reason: `Node type ${missing.type} is not available.`,
		};
	}

	// 2. One transaction; settings alone skip it. The runner wires its own.
	const applied: RuntimeGraphEditResult = !touchesGraph(edit)
		? noGraphChange
		: route.via === 'runner'
			? session.runtime.runner.applyLiveEdit({
					addNodes: (edit.addNodes ?? []).flatMap((saved, index) => {
						const node = addNodes[index];
						return node === undefined
							? []
							: [
									{
										node,
										seeds: liveContextSeeds(session, saved),
									},
								];
					}),
					removeEdges: edit.removeEdges ?? [],
					removeNodes: edit.removeNodes ?? [],
					addEdges: edit.addEdges ?? [],
					readsLive: route.readsLive,
				})
			: session.runtime.editor.apply(
					{
						addNodes: addNodes.flatMap((node) =>
							node === undefined ? [] : [node],
						),
						swapNodes: swaps.flatMap((node) => {
							if (node === undefined) {
								return [];
							}
							const { nodeId, ...next } = node;
							return [{ nodeId, next }];
						}),
						removeNodes: edit.removeNodes ?? [],
						removeEdges: edit.removeEdges ?? [],
						addEdges: edit.addEdges ?? [],
					},
					{ whileLocked: locked },
				);

	if (!applied.ok) {
		return applied;
	}

	const savedById = new Map(
		active.graph.nodes.map((node) => [node.id, node] as const),
	);

	// 3. Changed input values: new sources for the same inputs. Changed
	// settings during a run: a new context for the node.
	(edit.updateNodes ?? [])
		.filter(({ rebind }) => !rebind)
		.forEach(({ node }) => {
			const before = savedById.get(node.id);
			if (before === undefined) {
				return;
			}
			if (!sameJson(before.inputs, node.inputs)) {
				connectChangedInputValues(
					session,
					before,
					node,
					resolveDefinition,
				);
			}
			if (
				options.hotSwap !== true &&
				isRunActive(session) &&
				!sameJson(before.params, node.params)
			) {
				connectChangedSettings(session, node);
			}
		});

	// 4. Saved workflow follows the editor, when anything changed
	const added = edit.addNodes ?? [];
	const updated = (edit.updateNodes ?? [])
		.map(({ node }) => node)
		.filter((node) => !sameJson(savedById.get(node.id), node));
	const removed = applied.removedNodes.flatMap(
		(node) => savedById.get(node.nodeId) ?? [],
	);
	const { ok: _ok, ...change } = applied;

	if (
		added.length > 0 ||
		updated.length > 0 ||
		removed.length > 0 ||
		change.addedEdges.length > 0 ||
		change.removedEdges.length > 0
	) {
		syncActiveWorkflowTopologyFromEditor(session, {
			upsertNodes: [...added, ...updated],
		});
	}

	return { ok: true, change, added, updated, removed };
};

/** A new node as it is saved: setting defaults, then the given values. */
export const buildPersistedNode = (
	definition: ReactiveNodeDefinition,
	payload: EditorAddNodeRequestedPayload,
	/** A readable id the caller chose (an `edit_workflow` ref); else a UUID. */
	id: string = crypto.randomUUID(),
): WorkflowNodePersisted => ({
	id,
	type: payload.type,
	params: {
		...defaultParamsFromDefinition(definition),
		...(payload.params ?? {}),
	},
	inputs: prunePersistedInputs(payload.inputs ?? {}, definition),
	ui: {
		position: payload.position,
		...(payload.label !== undefined ? { label: payload.label } : {}),
	},
});

/** Composer: defaults → saved node → one-node edit. */
export const applyEditorAddNode = (
	session: LangflowerSession,
	payload: EditorAddNodeRequestedPayload,
	resolveDefinition: ResolveNodeDefinition,
): WorkflowNodePersisted[] => {
	const definition = resolveDefinition({
		type: payload.type,
		params: payload.params ?? {},
	});

	if (definition === undefined) {
		return [];
	}

	const result = applySessionGraphEdit(
		session,
		{ addNodes: [buildPersistedNode(definition, payload)] },
		resolveDefinition,
	);

	return result.ok ? [...result.added] : [];
};

/**
 * Composer: saved nodes with their own ids → wires between them → one edit.
 * Client ids map to the new ids up front. A locked graph takes no paste.
 */
export const applyEditorPaste = (
	session: LangflowerSession,
	payload: EditorPasteRequestedPayload,
	resolveDefinition: ResolveNodeDefinition,
): EditorPasteResult => {
	if (session.isGraphLocked()) {
		return emptyPasteResult;
	}

	const pasted = payload.nodes.flatMap((node) => {
		const definition = resolveDefinition({
			type: node.type,
			params: node.params ?? {},
		});

		return definition === undefined
			? []
			: [
					{
						clientId: node.clientId,
						saved: buildPersistedNode(definition, {
							type: node.type,
							position: {
								x: node.position.x,
								y: node.position.y,
								...(node.position.width !== undefined
									? { width: node.position.width }
									: {}),
								...(node.position.height !== undefined
									? { height: node.position.height }
									: {}),
							},
							...(node.params !== undefined
								? { params: node.params }
								: {}),
							...(node.inputs !== undefined
								? { inputs: node.inputs }
								: {}),
							...(node.label !== undefined
								? { label: node.label }
								: {}),
						}),
					},
				];
	});
	const idOf = new Map(
		pasted.map(({ clientId, saved }) => [clientId, saved.id as NodeId]),
	);
	const addEdges = payload.edges.flatMap((edge) => {
		const fromNodeId = idOf.get(edge.fromClientId);
		const toNodeId = idOf.get(edge.toClientId);

		return fromNodeId === undefined || toNodeId === undefined
			? []
			: [
					{
						fromNodeId,
						fromPort: [...edge.fromPort] as [string, number],
						toNodeId,
						toPort: [...edge.toPort] as [string, number],
					},
				];
	});

	if (pasted.length === 0) {
		return emptyPasteResult;
	}

	const result = applySessionGraphEdit(
		session,
		{ addNodes: pasted.map(({ saved }) => saved), addEdges },
		resolveDefinition,
	);

	return result.ok
		? { nodes: result.added, edges: result.change.addedEdges }
		: emptyPasteResult;
};

/**
 * A saved node with the payload's position, size, label, settings and input
 * values. Number and boolean values given as text are converted.
 */
export const patchPersistedNode = (
	existing: WorkflowNodePersisted,
	payload: EditorUpdateNodeRequestedPayload,
	resolveDefinition: ResolveNodeDefinition,
): WorkflowNodePersisted => ({
	...patchPersistedNodeUi(existing, payload),
	...(payload.params !== undefined
		? {
				params: normalizeNodeParams(
					existing.type,
					payload.params,
					resolveDefinition,
					existing,
				),
			}
		: {}),
	...(payload.inputs !== undefined
		? {
				inputs: normalizeNodeInputs(
					existing.type,
					payload.inputs,
					resolveDefinition,
					existing,
				),
			}
		: {}),
});

/**
 * Composer: patch saved fields → one edit; changed input values swap the
 * node's runtime instance. Session document owns payload fields
 * (params/inputs/ui); the editor owns topology. During a run changed
 * settings reach the node as a new context, from its next step. The
 * inspector and `edit_node` both come here.
 */
export const applyEditorUpdateNode = (
	session: LangflowerSession,
	payload: EditorUpdateNodeRequestedPayload,
	resolveDefinition: ResolveNodeDefinition,
): SessionGraphEditResult => {
	const existing = session.activeWorkflow?.graph.nodes.find(
		(node) => node.id === payload.nodeId,
	);

	if (existing === undefined) {
		return { ok: false, reason: `No node ${payload.nodeId}.` };
	}

	if (!hasUpdateNodeFields(payload)) {
		return { ok: false, reason: 'Nothing to change.' };
	}

	return applySessionGraphEdit(
		session,
		{
			updateNodes: [
				{
					node: patchPersistedNode(
						existing,
						payload,
						resolveDefinition,
					),
					rebind: false,
				},
			],
		},
		resolveDefinition,
	);
};

/**
 * Composer: model geometry from node definitions → arrange → upsert moved
 * nodes → sync + dirty. Positions only; sizes and topology are untouched,
 * so it also works during a run. No active workflow, an invalid graph, or a layout that is
 * already arranged (nothing moves) → empty result.
 */
export const applyEditorArrange = (
	session: LangflowerSession,
	resolveDefinition: ResolveNodeDefinition,
): WorkflowNodePersisted[] => {
	const active = session.activeWorkflow;

	// Positions only, so a run does not care.
	if (active === null) {
		return [];
	}

	const catalog: ArrangeCatalog = new Map(
		active.graph.nodes.flatMap((node) => {
			const definition = resolveDefinition(node);
			return definition === undefined
				? []
				: ([[node.type, definition]] as const);
		}),
	);
	const result = arrangeWorkflow(active.graph, catalog);

	if (!result.ok) {
		return [];
	}

	const moved = new Set(result.report.movedNodeIds);
	const changed = result.graph.nodes.filter((node) => moved.has(node.id));

	if (changed.length === 0) {
		return [];
	}

	syncActiveWorkflowTopologyFromEditor(session, { upsertNodes: changed });

	return [...changed];
};

const sameEndpoints = (
	left: Omit<RuntimeEdge, 'edgeId'>,
	right: Omit<RuntimeEdge, 'edgeId'>,
): boolean =>
	left.fromNodeId === right.fromNodeId &&
	left.fromPort[0] === right.fromPort[0] &&
	left.fromPort[1] === right.fromPort[1] &&
	left.toNodeId === right.toNodeId &&
	left.toPort[0] === right.toPort[0] &&
	left.toPort[1] === right.toPort[1];

/**
 * Composer: a wire into an occupied slot replaces the one there, in the same
 * edit. An identical wire changes nothing.
 */
export const applyEditorAddEdge = (
	session: LangflowerSession,
	payload: EditorAddEdgeRequestedPayload,
	resolveDefinition: ResolveNodeDefinition,
): EditorAddEdgeResult => {
	const edgeInput = {
		fromNodeId: payload.fromNodeId,
		fromPort: [...payload.fromPort] as [string, number],
		toNodeId: payload.toNodeId,
		toPort: [...payload.toPort] as [string, number],
	};
	const occupying = session.runtime.editor
		.getEdges()
		.find(
			(edge) =>
				edge.toNodeId === edgeInput.toNodeId &&
				edge.toPort[0] === edgeInput.toPort[0] &&
				edge.toPort[1] === edgeInput.toPort[1],
		);

	if (occupying !== undefined && sameEndpoints(occupying, edgeInput)) {
		return emptyAddEdgeResult;
	}

	const result = applySessionGraphEdit(
		session,
		{
			removeEdges: occupying === undefined ? [] : [occupying.edgeId],
			addEdges: [edgeInput],
		},
		resolveDefinition,
	);

	return result.ok
		? {
				removed: result.change.removedEdges,
				added: result.change.addedEdges,
			}
		: emptyAddEdgeResult;
};

/** Composer: one-wire edit; returns every wire that went, the editor's drops included. */
export const applyEditorRemoveEdge = (
	session: LangflowerSession,
	edgeId: EdgeId,
	resolveDefinition: ResolveNodeDefinition,
): RuntimeEdge[] => {
	const result = applySessionGraphEdit(
		session,
		{ removeEdges: [edgeId] },
		resolveDefinition,
	);

	return result.ok ? [...result.change.removedEdges] : [];
};

/** Composer: one-node edit; the editor splices wires across the node. */
export const applyEditorRemoveNode = (
	session: LangflowerSession,
	nodeId: NodeId,
	resolveDefinition: ResolveNodeDefinition,
): WorkflowNodePersisted[] => {
	const result = applySessionGraphEdit(
		session,
		{ removeNodes: [nodeId] },
		resolveDefinition,
	);

	return result.ok ? [...result.removed] : [];
};

/**
 * Replace live editor instances whose persisted `type` is in `customTypes`,
 * in one edit. Allowed during a run. Returns the wires the swap dropped.
 */
export const swapCustomNodesInEditor = (
	session: LangflowerSession,
	resolveDefinition: ResolveNodeDefinition,
	customTypes: ReadonlySet<string>,
): readonly RuntimeEdge[] => {
	const inEditor = new Set(
		session.runtime.editor.getNodes().map((node) => node.nodeId as string),
	);
	const updateNodes = (session.activeWorkflow?.graph.nodes ?? [])
		.filter(
			(node) =>
				inEditor.has(node.id) &&
				customTypes.has(node.type) &&
				resolveDefinition(node) !== undefined,
		)
		.map((node) => ({ node, rebind: true }));

	if (updateNodes.length === 0) {
		return [];
	}

	const result = applySessionGraphEdit(
		session,
		{ updateNodes },
		resolveDefinition,
		{ hotSwap: true },
	);

	return result.ok ? result.change.removedEdges : [];
};

export type BindWorkflowResult =
	| {
			readonly ok: true;
			readonly droppedNodeIds: readonly string[];
			readonly droppedEdgeIds: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly code: string;
			readonly message: string;
	  };

/**
 * Load path: document → editor (activate/rename/rebind).
 * Unsupported nodes and invalid edges are skipped (graceful degradation);
 * only a locked editor hard-fails. Live edits go the other way via
 * syncActiveWorkflowTopologyFromEditor.
 */
export const bindWorkflowToSessionEditor = (
	editor: RuntimeEditor,
	document: WorkflowLoadedPayload,
	resolveDefinition: ResolveNodeDefinition,
): BindWorkflowResult => {
	for (const node of editor.getNodes()) {
		editor.removeNode(node.nodeId);
	}

	const droppedNodeIds: string[] = [];
	const droppedEdgeIds: string[] = [];

	for (const node of document.graph.nodes) {
		const runtimeNode = materializeRuntimeNode(node, resolveDefinition);

		if (runtimeNode === undefined) {
			droppedNodeIds.push(node.id);
			continue;
		}

		const added = editor.addNode(runtimeNode);

		if (added === false) {
			return {
				ok: false,
				code: 'GRAPH_LOCKED',
				message: `Cannot bind node ${node.id}`,
			};
		}
	}

	for (const edge of document.graph.edges) {
		const added = editor.addEdge(
			{
				fromNodeId: edge.fromNodeId,
				fromPort: edge.fromPort,
				toNodeId: edge.toNodeId,
				toPort: edge.toPort,
			},
			{ edgeId: edge.edgeId },
		);

		if (added === false) {
			droppedEdgeIds.push(edge.edgeId);
		}
	}

	return { ok: true, droppedNodeIds, droppedEdgeIds };
};
