import type {
	ResponseDto,
	StatefulConnection,
	StatefulObservable,
} from '@rx-evo/stateful-observable';
import type { Observable } from 'rxjs';
import type { GraphCluster } from './runtime-helpers.js';
import type { WireTypeSpec } from './wire-type.js';

export type RuntimeWireType = string & { __brand: 'RuntimeWireType' };

export type NodeId = string & { readonly __brand: 'NodeId' };
export type EdgeId = string & { readonly __brand: 'EdgeId' };
export type RunId = string & { readonly __brand: 'RunId' };

type RuntimeInputPortMode = 'single' | 'merge' | 'combine' | 'zip' | 'bypass';

export type RuntimeFeedRole =
	| 'none'
	| 'reasoning'
	| 'progress'
	| 'draft'
	| 'tool'
	| 'shell'
	| 'result'
	| 'recovery';

export type RuntimeFeedPortMeta = {
	readonly role?: RuntimeFeedRole;
	/** When true, feed visit stays open for chunks / interleaved streams. */
	readonly streaming?: boolean;
	/**
	 * Stamped on every frame of a {@link RuntimeNode.feedVisitBoundary} node
	 * so the work log can close the caller visit without a palette lookup.
	 */
	readonly closesPreviousVisit?: true;
};

/**
 * Typed metadata attached to every `statefulConnection` / `statefulObservable`
 * via the `meta` field. Replaces the old string-encoding scheme.
 */
export type PortMeta = {
	readonly dir: 'in' | 'out';
	/** Port id (e.g. `"value"`, `"lines"`). */
	readonly portId: string | symbol;
	/** Wire type (e.g. `"string"`, `"dynamic"`, `"any"`). */
	readonly wireType: WireTypeSpec | symbol;
	/** Input port cardinality — `undefined` for outputs. */
	readonly mode?: RuntimeInputPortMode;
	/** Passthrough source input port id — `undefined` for non-passthrough outputs. */
	readonly fromInput?: string;
	/**
	 * Input port id this output continues when the node is deleted.
	 * Does not change wire-type inference (`fromInput` does).
	 */
	readonly rewireFrom?: string;
	/**
	 * Design-time default for an **unconnected** input. Applied by the runner at
	 * `start` / `startNode` when no edge targets the port (see
	 * `applyPortDefaults`). Server may also persist the same value in
	 * `node.inputs` for the canvas.
	 */
	readonly defaultValue?: unknown;
	/** Author-supplied feed role / streaming hint for the work log. */
	readonly feed?: RuntimeFeedPortMeta;
};

/**
 * Extract the `meta` type carried by a {@link StatefulObservable} /
 * {@link StatefulConnection} — the serializable descriptor attached via the
 * `meta` option, as opposed to the live stream itself.
 */
export type MetaFromStatefulObservable<
	T extends StatefulObservable<unknown, unknown, unknown>,
> = T extends StatefulObservable<unknown, unknown, infer Meta> ? Meta : never;

/**
 * Runtime contracts — **execution only**.
 *
 * Responsibilities of `@langflower/runtime` (this module):
 * - Wire node ports and run reactive handlers (StatefulObservable graph).
 * - Minimal edge validation on {@link RuntimeEditor.addEdge} (port existence,
 *   wire-type compatibility). The same rules are duplicated in UI
 *   and `@langflower/server` on purpose — each layer must fail fast without
 *   depending on the others.
 *
 * **Out of scope** (owned by `@langflower/server` / UI / tools):
 * - Persisted `WorkflowGraph` load/save (server hydrates {@link RuntimeFacade.editor})
 * - HITL / chat semantics — server marks which ports are HITL and maps
 *   {@link RuntimeRunnerEvent} (+ user replies as seed) to chat / WS protocol
 * - runId persistence, harness, LLM, filesystem
 *
 * **Server telemetry:** subscribe to {@link RuntimeRunner.events$} and
 * translate frames to WebSocket; runtime does not speak WS.
 *
 * Isolated unit tests still wire {@link RuntimeNode} instances by hand.
 * Production server hydrates {@link RuntimeFacade.editor} from the workflow
 * graph. There is no separate `WorkflowRuntime` / Phase-1-only loader.
 *
 * ## Status lifecycle
 * - {@link RuntimeRunner.start} / {@link RuntimeRunner.startNode} → `'running'`
 * - Run stays `'running'` until {@link RuntimeRunner.interrupt} or a
 *   {@link RuntimeNode.stopsRun} node emits on a watched output port
 * - `events$` `kind: 'done'` → `'idle'` (empty graph instant completion,
 *   or finish node — see {@link ./ADR.md})
 * - {@link RuntimeRunner.interrupt} → `'stopped'` (edits allowed; next start → `'running'`)
 *
 * ## Errors
 * Node handlers surface failures via RxJS / `StatefulObservable` (`catchError`,
 * port `error$`). Runner telemetry emits `ResponseDto` `{ error }`
 * on the source; wiring then drops `ResponseError` so edges do not cascade
 * error chrome to downstream nodes.
 *
 * ## Run scope
 * - {@link RuntimeRunner.start} — wire every cluster that does **not** contain a
 *   {@link RuntimeNode.chatEntry} node; run until interrupt or a
 *   {@link RuntimeNode.stopsRun} finish node.
 * - {@link RuntimeRunner.startNode} — wire only the weakly connected cluster
 *   containing `nodeId`; orphan nodes on the canvas are ignored.
 * - Chat-entry clusters start via {@link RuntimeRunnerApi.pushIntoInput}.
 * - **Empty graph:** instant `done` → `idle` so the editor unlocks.
 *
 * ## Multi-input ports
 * Fan-in cardinality is encoded on {@link PortMeta.mode} (`merge`, `combine`,
 * `zip`, bypass slots, …), not in connection name strings.
 *
 * Merge/combine/zip inputs receive ordered upstreams: runtime sorts edges by
 * `toPort[1]` (slot index), combines their outputs, and connects the result
 * to `inputs[portId]`.
 *
 * **`mode: 'merge'` limitation (blocked on `@rx-evo`):** fan-in forwards
 * success `value$` only. Loading / error / inactive from sources are dropped
 * until the library exports a merge-of-`raw$` (or `fillStatefulObservable`).
 * See BUG-2026-07-15c. Do not rely on merge for full `ResponseWithStatus`
 * forwarding.
 *
 * ## Input vs output ports
 * `inputs` expose {@link StatefulConnection} — runtime wires edges with
 * `connect(source)` on {@link RuntimeRunner.start} and `disconnect()` on
 * {@link RuntimeRunner.interrupt}. Seeds use `connect(of(value))` on open slots,
 * or `connect(value)` when `value` is already an Observable.
 * `outputs` expose {@link StatefulObservable} (read side) for telemetry and
 * optional {@link RuntimeNode.stopsRun} completion.
 */

export type RuntimeRunnerStatus = 'idle' | 'running' | 'stopped';

/**
 * Port signal tuple — `portDir` `'out'` = output emitted, `'in'` = input received.
 * Slot 3 is `@rx-evo` {@link ResponseDto} (JSON-safe pending / inactive / error /
 * value). No per-frame `runId`; session snapshots own run correlation.
 */
export type PortTelemetry = readonly [
	portDir: 'in' | 'out',
	nodeId: NodeId,
	portId: string,
	response: ResponseDto<unknown>,
	portIdx: number,
	edgeIds: readonly EdgeId[],
	/** Absent feed meta — use `null` (never `undefined`; JSON arrays drop undefined). */
	feed: RuntimeFeedPortMeta | null,
];

/** Run ended — `runId` at index 1 when replay needs explicit correlation. */
export type RuntimeDoneTelemetry = readonly ['done'] | readonly ['done', RunId];

export type RuntimeRunnerEvent = PortTelemetry | RuntimeDoneTelemetry;

export const isPortTelemetry = (
	event: RuntimeRunnerEvent,
): event is PortTelemetry =>
	Array.isArray(event) && (event[0] === 'in' || event[0] === 'out');

export const isPortValueTelemetry = (
	event: RuntimeRunnerEvent,
): event is PortTelemetry & {
	readonly 3: Extract<ResponseDto<unknown>, { value: unknown }>;
} => isPortTelemetry(event) && 'value' in event[3];

export const isPortErrorTelemetry = (
	event: RuntimeRunnerEvent,
): event is PortTelemetry & {
	readonly 3: Extract<ResponseDto<unknown>, { error: unknown }>;
} => isPortTelemetry(event) && 'error' in event[3];

export const isPortPendingTelemetry = (
	event: RuntimeRunnerEvent,
): event is PortTelemetry & {
	readonly 3: { readonly pending: true };
} => isPortTelemetry(event) && 'pending' in event[3];

export const isRuntimeDone = (
	event: RuntimeRunnerEvent,
): event is RuntimeDoneTelemetry => Array.isArray(event) && event[0] === 'done';

/**
 * Structural twin of `@langflower/node-sdk` `NodeStateJson` (ADR-027).
 * The author package owns the type; runtime does not import it.
 */
export type NodeStateJson =
	| null
	| boolean
	| number
	| string
	| readonly NodeStateJson[]
	| { readonly [key: string]: NodeStateJson };

/**
 * Structural twin of `@langflower/node-sdk` `NodeStateHook` (ADR-027).
 * Optional on {@link RuntimeNode}. The runner restores it before wiring.
 */
export type NodeStateHook = {
	/** Full JSON-safe state after each committed unit of work. */
	readonly persist$: Observable<NodeStateJson>;
	/**
	 * Called by the runner before wiring. `null` starts fresh.
	 * `{ ok: false }` does not throw and does not abort the run.
	 */
	readonly restore: (
		state: NodeStateJson | null,
	) =>
		| { readonly ok: true }
		| { readonly ok: false; readonly message: string };
};

/** `nodeId` → JSON state supplied to `restore` for one run. */
export type RuntimeNodeStates = Readonly<Record<string, NodeStateJson>>;

/**
 * Seed value pushed into an input port slot on {@link RuntimeRunner.start}.
 * Plain values are wrapped in `of`; Observables are connected as the stream.
 */
export type RuntimeSeedPortValue = {
	readonly portId: string | symbol;
	/** Multi-input slot index (`0` for single-slot ports). */
	readonly slotIndex: number;
	readonly value: unknown;
	/**
	 * Deliver the value without a `runner.port` frame. A recovered run seeds an
	 * input whose value the work log already shows.
	 */
	readonly silent?: boolean;
};

/**
 * Durable-resume overlay for {@link RuntimeRunnerApi.resume}.
 *
 * Completed nodes are not re-activated: edges into them are skipped, and their
 * last output values are re-emitted from snapshots as edge sources.
 */
export type RuntimeResumeOptions = {
	readonly runId?: RunId;
	readonly completedNodeIds: readonly NodeId[];
	/**
	 * Last successful output values keyed by `nodeId` → `portId` (string ports
	 * only). Required for every outgoing edge from a completed node.
	 */
	readonly outputSnapshots: Readonly<
		Record<string, Readonly<Record<string, unknown>>>
	>;
	readonly initialPayload?: Readonly<
		Record<string, ReadonlyArray<RuntimeSeedPortValue>>
	>;
	/**
	 * JSON state passed to each hooked node's `restore`. A missing id
	 * restores `null` so a stale pending restore cannot survive the run.
	 */
	readonly nodeStates?: RuntimeNodeStates;
};

export type RuntimeNode = {
	readonly nodeId: NodeId;

	/**
	 * Input ports — {@link StatefulConnection} relays.
	 *
	 * On run start the runner calls `connect(upstreamOutput)` per edge; on
	 * interrupt it calls `disconnect()`. Open slots may be seeded with
	 * `connect(of(value))`, or `connect(value)` when `value` is an Observable.
	 *
	 * Port metadata lives on `connection.meta` as {@link PortMeta}.
	 */
	readonly inputs: Record<
		string | symbol,
		StatefulConnection<unknown, unknown, PortMeta>
	>;

	/**
	 * Output ports of the node.
	 *
	 * Port metadata lives on `output.meta` as {@link PortMeta}.
	 */
	readonly outputs: Record<
		string | symbol,
		StatefulObservable<unknown, unknown, PortMeta>
	>;

	/**
	 * Router bypass base port ids → wire types (factory metadata).
	 *
	 * Runtime materializes each key as a multi-input base port. Channel outputs
	 * such as `ch` and `ch@1` are slot-specific views over that base input.
	 * Identity conversions (edge tuple ↔ output/checkpoint id ↔ SlotKey) live
	 * in `bypass-ports.ts` — do not invent ad-hoc `@` encodings elsewhere.
	 */
	readonly bypassPorts: Record<string, RuntimeWireType>;

	/**
	 * Materialized bypass slot connections — created dynamically by
	 * {@link RuntimeEditor.addNode} from {@link bypassPorts} metadata.
	 *
	 * Each key maps to an array of independent {@link StatefulConnection}s,
	 * one per slot. Array index equals slot index (edge/SlotKey form).
	 * Outputs-map / checkpoint keys use `bypassOutputPortId` (`ch` / `ch@n`).
	 * Each connection serves as both input (`.connect()`) and output (`.value$`).
	 */
	readonly bypassConnections?: Record<
		string,
		readonly StatefulConnection<unknown, unknown, PortMeta>[]
	>;

	/**
	 * When `true`, the first **value** emission on any watched output port
	 * ends the run (`done` → `idle`). Used by finish / sink nodes.
	 */
	readonly stopsRun?: boolean;

	/**
	 * Chat-entry source — clusters containing this node are omitted from
	 * {@link RuntimeRunnerApi.start}. Start those clusters via
	 * {@link RuntimeRunnerApi.pushIntoInput} (composer) instead.
	 */
	readonly chatEntry?: boolean;

	/**
	 * When `true`, every port frame from this node (including errors on
	 * role-less ports) carries {@link RuntimeFeedPortMeta.closesPreviousVisit}
	 * so the work log opens a new visit card.
	 */
	readonly feedVisitBoundary?: boolean;

	/**
	 * Declares handler contract: at most one output value per input
	 * activation (e.g. constant, delay). Runtime does not enforce this —
	 * metadata for factories and tests.
	 */
	readonly emitOncePerActivation?: boolean;

	/**
	 * Optional JSON state hook. The runner calls `restore` before wiring
	 * and merges `persist$` into {@link RuntimeRunnerApi.nodeState$} while
	 * this node is in the active run scope.
	 */
	readonly state?: NodeStateHook;
};

export type RuntimeEdge = {
	readonly edgeId: EdgeId;

	readonly fromNodeId: NodeId;
	readonly fromPort: [string, number]; // [portId, slotIndex]
	readonly toNodeId: NodeId;
	readonly toPort: [string, number]; // [portId, slotIndex]
};

/** {@link RuntimeRunner} / {@link RuntimeFacade} construction options. */
export type RuntimeOptions = {
	/**
	 * When `true`, retain every {@link RuntimeRunnerEvent} in
	 * {@link RuntimeRunner.eventLog} for server-side feed replay.
	 */
	readonly log?: boolean;
};

export type SwapNodeResult = {
	readonly node: RuntimeNode;
	readonly droppedEdges: readonly RuntimeEdge[];
};

/**
 * `whileLocked` applies one edit during a run. The active run keeps the wiring
 * it started with: the edit changes the graph only. Callers must limit it to
 * edits that are read from the live graph, such as an agent's tool wires.
 */
export type LiveEditOptions = { readonly whileLocked?: boolean };

/** A node to add to the active run, with its context and input seeds. */
export type LiveNodeAddition = {
	readonly node: RuntimeNode;
	readonly seeds?: ReadonlyArray<RuntimeSeedPortValue>;
};

/**
 * One batch of graph changes for the active run, applied in this order:
 * add nodes, remove edges, remove nodes, add edges. All or nothing.
 */
export type RuntimeLiveEdit = {
	readonly addNodes?: readonly LiveNodeAddition[];
	readonly removeEdges?: readonly EdgeId[];
	/** Only nodes added during this run. Their wires go with them. */
	readonly removeNodes?: readonly NodeId[];
	readonly addEdges?: RuntimeGraphEdit['addEdges'];
	/**
	 * Wires whose target reads the source from the live graph itself, such as
	 * an agent's tool wires. The runner changes them in the graph only and does
	 * not wire them; they still bring an added node into the run.
	 */
	readonly readsLive?: (edge: Omit<RuntimeEdge, 'edgeId'>) => boolean;
};

/**
 * One batch of graph changes, applied in this order: add nodes → swap nodes →
 * remove edges → remove nodes → add edges. A removed node splices only the
 * wires it still has. All or nothing; see
 * {@link RuntimeEditorApi.apply}.
 */
export type RuntimeGraphEdit = {
	readonly addNodes?: readonly (Omit<RuntimeNode, 'nodeId'> &
		Partial<Pick<RuntimeNode, 'nodeId'>>)[];
	/** Replace a node's instance, e.g. after its settings changed. */
	readonly swapNodes?: readonly {
		readonly nodeId: NodeId;
		readonly next: Omit<RuntimeNode, 'nodeId'>;
	}[];
	readonly removeNodes?: readonly NodeId[];
	readonly removeEdges?: readonly EdgeId[];
	/** `edgeId` keeps a known id, e.g. one loaded from a workflow file. */
	readonly addEdges?: readonly (Omit<RuntimeEdge, 'edgeId'> & {
		readonly edgeId?: EdgeId;
	})[];
};

export type RuntimeGraphEditOptions = LiveEditOptions & {
	/** A last check of what changed; a reason refuses the whole edit. */
	readonly check?: (change: RuntimeGraphChange) => string | undefined;
};

/**
 * What a graph edit changed, found by comparing the graph before and after.
 * Includes what the editor did on its own: wires it dropped because their
 * types no longer match, and the splices of a removed node.
 */
export type RuntimeGraphChange = {
	readonly addedNodes: readonly RuntimeNode[];
	/** The new instances of swapped nodes. */
	readonly swappedNodes: readonly RuntimeNode[];
	readonly removedNodes: readonly RuntimeNode[];
	readonly addedEdges: readonly RuntimeEdge[];
	readonly removedEdges: readonly RuntimeEdge[];
};

export type RuntimeGraphEditResult =
	| ({ readonly ok: true } & RuntimeGraphChange)
	| { readonly ok: false; readonly reason: string };

export type RuntimeEditorApi = {
	/**
	 * Register a node and its port observables (handler already bound).
	 *
	 * NodeId exist  => node being added from serizlized workflow
	 * NodeId does not exist => new node from UI
	 *
	 * Must fail while {@link RuntimeRunnerApi.status$} is `'running'`, unless
	 * `whileLocked` is set.
	 *
	 * return false while running or node cant be added
	 */
	addNode(
		node: Omit<RuntimeNode, 'nodeId'> &
			Partial<Pick<RuntimeNode, 'nodeId'>>,
		options?: LiveEditOptions,
	): RuntimeNode | false;

	/**
	 * Connect two ports. Returns false if the edge already exists or validation
	 * fails (unknown node/port, slot out of range, wire-type mismatch).
	 * Router bypass lanes use the same rules — their portIds live in
	 * `inputs` / `outputs`; passthrough semantics belong in the node definition.
	 *
	 * Must fail while {@link RuntimeRunnerApi.status$} is `'running'`, unless
	 * `whileLocked` is set.
	 *
	 * return false while running or node cant be added
	 */
	addEdge(
		edge: Omit<RuntimeEdge, 'edgeId'>,
		options?: LiveEditOptions & { readonly edgeId?: EdgeId },
	): RuntimeEdge | false;

	/**
	 * Replace the edge on {@link RuntimeEdge.toPort} with `edge`.
	 *
	 * Returns the replaced edge on success; `false` when the target port is
	 * free, the request duplicates an existing edge, validation fails, or the
	 * graph is locked. Does not cascade-remove other edges.
	 */
	replaceEdge(edge: Omit<RuntimeEdge, 'edgeId'>): RuntimeEdge | false;

	/**
	 * Replace the live instance at `nodeId` with `next`. Keeps `nodeId`.
	 * Drops incident edges whose ports vanished or whose wire types are no
	 * longer compatible (same rules as {@link addEdge}).
	 *
	 * Allowed while the graph is locked. Does not call {@link addNode} /
	 * {@link removeNode}. Returns `false` when disposed or `nodeId` is missing.
	 */
	swapNode(
		nodeId: NodeId,
		next: Omit<RuntimeNode, 'nodeId'>,
	): SwapNodeResult | false;

	/**
	 * Must fail while runner status is `'running'`.
	 *
	 * Returns `false` while running or when `nodeId` is missing.
	 * On success, splices edges across outputs that declare `fromInput` or
	 * `rewireFrom` before dropping wires the removal made incompatible.
	 */
	removeNode(nodeId: NodeId): RuntimeNode | false;

	/** Must fail while runner status is `'running'`.
	 * return removed nodes or empty array
	 */
	removeEdge(edgeId: EdgeId, options?: LiveEditOptions): RuntimeNode[];

	getNode(nodeId: NodeId): RuntimeNode | false;
	getEdge(edgeId: EdgeId): RuntimeEdge | false;
	getNodes(): RuntimeNode[];
	getEdges(): RuntimeEdge[];

	/** For serialization; graph must be idle or stopped. */
	getAll(): { nodes: RuntimeNode[]; edges: RuntimeEdge[] };

	/**
	 * Apply a batch of graph changes as one transaction: all or nothing, with
	 * what changed (the editor's own drops and splices included). Every other
	 * mutation method is a one-step edit through it.
	 */
	apply(
		edit: RuntimeGraphEdit,
		options?: RuntimeGraphEditOptions,
	): RuntimeGraphEditResult;

	/** Ready-to-use calculated graph clusters. Recalculated after graph edits. */
	allClusters: readonly GraphCluster[];

	/** Resolve the ready cluster containing `nodeId`, or `false` if missing. */
	getClusterByNodeId(nodeId: NodeId): GraphCluster | false;
};

export type RuntimeRunnerApi = {
	/**
	 * Wire every cluster that does not contain a {@link RuntimeNode.chatEntry}
	 * node. Assigns `runId` and sets `'running'` **synchronously**, then wires
	 * ports on a microtask so callers (WS `runner.started`) can fence before
	 * any `runner.port` telemetry.
	 *
	 * Chat-entry clusters are omitted — start them via
	 * {@link RuntimeRunnerApi.pushIntoInput}. When every cluster is chat-entry
	 * (or the graph is empty), returns `false` / instant `done` respectively.
	 *
	 * Run stays `'running'` until {@link RuntimeRunnerApi.interrupt} or a
	 * {@link RuntimeNode.stopsRun} node emits. Empty graph emits instant `done`.
	 *
	 * Throws if status is already `'running'`.
	 *
	 * Optional `options.nodeStates` is restored onto hooked in-scope nodes
	 * before wiring. A missing entry restores `null`.
	 *
	 * @returns runId — correlates {@link RuntimeRunnerEvent} for the server
	 * adapter; runtime does not persist runs.
	 */
	start(
		initialPayload?: Readonly<
			Record<string, ReadonlyArray<RuntimeSeedPortValue>>
		>,
		runId?: RunId,
		options?: { readonly nodeStates?: RuntimeNodeStates },
	): RunId | false;

	/**
	 * Run-from-node: wire the weakly connected cluster containing `nodeId`
	 * (orphan nodes elsewhere on the canvas are not wired). Same runId /
	 * `'running'` sync + microtask wiring as {@link RuntimeRunnerApi.start}.
	 *
	 * Run stays `'running'` until {@link RuntimeRunnerApi.interrupt} or a
	 * {@link RuntimeNode.stopsRun} node in scope emits.
	 *
	 * Returns `false` if status is already `'running'` or `nodeId` is missing.
	 *
	 * Flow: `RuntimeEditorApi.getClusterByNodeId(nodeId)` -> internal runner
	 * `runScope` (cluster node/edge sets).
	 *
	 * Optional `options.nodeStates` is restored onto hooked nodes in this
	 * cluster only. Nodes outside the cluster are left untouched.
	 *
	 * @returns runId — same semantics as {@link RuntimeRunnerApi.start}.
	 */
	startNode(
		nodeId: NodeId,
		initialPayload?: Readonly<
			Record<string, ReadonlyArray<RuntimeSeedPortValue>>
		>,
		runId?: RunId,
		options?: { readonly nodeStates?: RuntimeNodeStates },
	): RunId | false;

	/**
	 * Resume a stopped run: wire the full graph, skip completed nodes, and
	 * replay their output snapshots into downstream edges.
	 *
	 * Returns `false` when already `'running'`. Throws when a completed node's
	 * outgoing edge lacks a string-port snapshot.
	 */
	resume(options: RuntimeResumeOptions): RunId | false;

	/**
	 * Push a value into an input port for HITL-style entry.
	 *
	 * If the runner is idle or stopped, this starts the weakly connected
	 * cluster containing `nodeId`, like {@link RuntimeRunnerApi.startNode}, then
	 * delivers `payload` to the requested single input port. If a run is already
	 * active, the value is delivered only when `nodeId` is inside that run scope.
	 *
	 * Returns the active `runId` when the payload was accepted, or `false` when
	 * the target node/port is missing, out of scope, multi-input, or already
	 * occupied by an edge/seed.
	 */
	pushIntoInput(cfg: {
		nodeId: NodeId;
		portId: string;
		payload: unknown;
	}): RunId | false;

	/**
	 * Change the graph of the active run and its wiring together. A new wire
	 * gets its source's last value, then new ones, as on start; inputs that
	 * already had a wire get no repeat. A `single` input switches to its new source; a `merge`
	 * input is rebuilt from its sources.
	 *
	 * A node added during the run joins it once a wire connects it to the run,
	 * then gets its seeds and input defaults after its wires, as on start.
	 * Until then it stays outside, and wires between outside nodes change the
	 * graph only. A node added during the run can be removed: its wires are
	 * unwired and its subscriptions end.
	 *
	 * Refused, with the reason and nothing changed: no active run, removing a
	 * node the run started with, wiring the run to a node it did not start
	 * with or add, `combine` / `zip` / router-lane ports, and inputs fed by
	 * {@link RuntimeRunnerApi.pushIntoInput}.
	 */
	applyLiveEdit(edit: RuntimeLiveEdit): RuntimeGraphEditResult;

	/**
	 * Unsubscribe wired edges, set status to `'stopped'`.
	 * Does not dispose the editor graph.
	 */
	interrupt(reason: 'cancel'): void;

	/**
	 * End the active run with `done` when execution cannot reach a
	 * {@link RuntimeNode.stopsRun} node (e.g. upstream failures).
	 */
	completeRun(): void;

	/**
	 * Drop every recorded frame from {@link RuntimeRunner.eventLog} so the
	 * server can rebuild an empty `executionFeed.snapshot`. No-op when the
	 * runner was not constructed with `{ log: true }` (the shared empty log
	 * is never mutated).
	 */
	clearEventLog(): void;

	/**
	 * Replace {@link eventLog} with `events`. No-op unless status is
	 * `'idle'` and the runner was constructed with `{ log: true }`.
	 * Does not throw when the runner is not idle.
	 */
	seedEventLog(events: readonly RuntimeRunnerEvent[]): void;

	dispose(): void;

	/**
	 * `'idle'` — no active run, or natural completion (`done`); edits allowed.
	 * `'running'` — active run; {@link RuntimeEditorApi} mutations must be rejected.
	 * `'stopped'` — cancelled via {@link RuntimeRunnerApi.interrupt}; edits allowed.
	 */
	readonly status$: Observable<RuntimeRunnerStatus>;
	/** Synchronous snapshot of {@link status$} (latest emission). */
	readonly status: RuntimeRunnerStatus;

	/**
	 * Live port telemetry for the active run (`runId` on each frame).
	 * **Hot only** — subscribers receive events emitted after subscribe;
	 * no replay of past frames.
	 *
	 * `@langflower/server` subscribes at run start and maps to WebSocket
	 * execution events.
	 */
	readonly events$: Observable<RuntimeRunnerEvent>;

	/**
	 * Server-internal fact stream. Emits `{ nodeId, state }` when a hooked
	 * in-scope node's `persist$` emits during the active run. Quiet when
	 * the scope has no state hook. Not a WebSocket event.
	 */
	readonly nodeState$: Observable<{
		readonly nodeId: string;
		readonly state: NodeStateJson;
	}>;

	/**
	 * Nodes whose `restore` returned `{ ok: false }` on the latest
	 * `start` / `startNode` / `resume`. Cleared when that run begins.
	 * Does not abort the run.
	 */
	readonly lastRestoreFailures: readonly {
		readonly nodeId: string;
		readonly message: string;
	}[];

	/**
	 * In-memory run event log when {@link RuntimeRunner} is constructed with
	 * `{ log: true }`. Used by `@langflower/server` for feed replay.
	 */
	readonly eventLog: readonly RuntimeRunnerEvent[];
};
