import {
	combineStatefulObservables,
	ResponseWithStatus,
	serializeResponse,
	StatefulConnection,
	statefulObservable,
	StatefulObservable,
	type ResponseDto,
} from '@rx-evo/stateful-observable';
import {
	BehaviorSubject,
	filter,
	isObservable,
	map,
	merge,
	Observable,
	of,
	Subject,
	Subscription,
	tap,
	zip,
} from 'rxjs';
import {
	checkpointPortIdForSlot,
	getBypassConnection,
	isBypassPort,
} from './bypass-ports.js';
import { foldFeedLogEvent } from './feed-log-fold.js';
import {
	applyLiveGraphEdit,
	joiningNodes,
	type LiveRunView,
} from './live-graph-edit.js';
import { normalizePortErrorValue } from './normalize-port-error-value.js';
import {
	edgePortSlotKey,
	parseSlotKey,
	SlotKey,
	slotKey,
} from './port-meta.js';
import { RuntimeEditor } from './runtime-editor.js';
import {
	clusterHasChatEntry,
	collectClusterSlotKeys,
} from './runtime-helpers.js';
import {
	PortMeta,
	RuntimeEdge,
	RuntimeFeedPortMeta,
	RuntimeNode,
	RuntimeOptions,
	RuntimeResumeOptions,
	RuntimeRunnerApi,
	RuntimeRunnerEvent,
	RuntimeRunnerStatus,
	RuntimeSeedPortValue,
	type RuntimeLiveEdit,
	type RuntimeGraphChange,
	type RuntimeGraphEditResult,
	type NodeStateJson,
	type RuntimeNodeStates,
	type EdgeId,
	type NodeId,
	type RunId,
} from './types.js';

type ResumeOverlay = {
	readonly completedNodeIds: ReadonlySet<NodeId>;
	readonly outputSnapshots: ReadonlyMap<NodeId, ReadonlyMap<string, unknown>>;
};

type WiredInputSlot = {
	readonly edgeId: EdgeId;
	readonly connection: StatefulConnection<unknown, unknown, PortMeta>;
};

type PushedInputSource = {
	readonly source: Subject<unknown>;
};

type MultyInputGroup = {
	readonly nodeId: NodeId;
	readonly portId: string;
	readonly mode: 'merge' | 'combine' | 'zip';
	readonly connection: StatefulConnection<unknown, unknown, PortMeta>;
	readonly edges: {
		readonly edge: RuntimeEdge;
		readonly source: StatefulObservable<unknown, unknown, PortMeta>;
	}[];
};

/** A node a live edit added during the run, inside the run or not yet. */
type AddedNode = {
	readonly node: RuntimeNode;
	readonly seeds: ReadonlyArray<RuntimeSeedPortValue>;
	/** Everything the run subscribed for this node; ends when it is removed. */
	readonly subscription: Subscription;
};

type ActiveRun = {
	readonly runId: RunId;
	/** Grows when a node added by {@link RuntimeRunner.applyLiveEdit} is wired in. */
	readonly scopeNodeIds: Set<NodeId>;
	/** Nodes added during the run; only these can be removed while it runs. */
	readonly added: Map<NodeId, AddedNode>;
	readonly wiredSlotKeys: Set<SlotKey>;
	readonly wiredSlots: WiredInputSlot[];
	readonly pushedInputSources: Map<SlotKey, PushedInputSource>;
	readonly subscriptions: Subscription;
	/** Telemetry-tapped output per slot; every wire from it connects here. */
	readonly watchedByKey: Map<
		SlotKey,
		StatefulObservable<unknown, unknown, PortMeta>
	>;
	/** Edge ids per output slot, read by its telemetry on every emit. */
	readonly outputEdgeIds: Map<SlotKey, EdgeId[]>;
	/** `merge` / `combine` / `zip` inputs, kept so a live edit can rebuild them. */
	readonly multyInputGroups: Map<SlotKey, MultyInputGroup>;
	/** Outputs the run subscribes to directly (unwired or `stopsRun`). */
	readonly directlyWatched: Set<SlotKey>;
};

/** The live edge-id list of an output slot; telemetry keeps a reference. */
const edgeIdsOf = (run: ActiveRun, key: SlotKey): EdgeId[] => {
	const existing = run.outputEdgeIds.get(key);
	if (existing !== undefined) {
		return existing;
	}
	const created: EdgeId[] = [];
	run.outputEdgeIds.set(key, created);
	return created;
};

/** What a live edit may assume about the run, from its wiring. */
const liveRunView = (run: ActiveRun): LiveRunView => ({
	inRun: (nodeId) => run.scopeNodeIds.has(nodeId),
	addedInRun: (nodeId) => run.added.has(nodeId),
	readsOutput: (nodeId, port) =>
		run.watchedByKey.has(edgePortSlotKey(nodeId, port)),
	userFeeds: (nodeId, portId) =>
		run.pushedInputSources.has(slotKey(nodeId, portId, 0)),
});

/** Subscriptions for `nodeId` end with it when the run added it. */
const subscriptionsOf = (run: ActiveRun, nodeId: NodeId): Subscription =>
	run.added.get(nodeId)?.subscription ?? run.subscriptions;

const emptyActiveRun = (
	runId: RunId,
	scopeNodeIds: ReadonlySet<NodeId>,
): ActiveRun => ({
	runId,
	scopeNodeIds: new Set(scopeNodeIds),
	added: new Map(),
	wiredSlotKeys: new Set(),
	wiredSlots: [],
	pushedInputSources: new Map(),
	subscriptions: new Subscription(),
	watchedByKey: new Map(),
	outputEdgeIds: new Map(),
	multyInputGroups: new Map(),
	directlyWatched: new Set(),
});

/** A node's output slot: a router lane or a plain output. */
const outputOf = (
	node: RuntimeNode,
	portId: string,
	slotIndex: number,
): StatefulObservable<unknown, unknown, PortMeta> | undefined =>
	isBypassPort(node, portId)
		? getBypassConnection(node, portId, slotIndex)
		: node.outputs[portId];

/** A node's input slot: a router lane or a plain input. */
const inputOf = (
	node: RuntimeNode,
	portId: string,
	slotIndex: number,
): StatefulConnection<unknown, unknown, PortMeta> | undefined =>
	isBypassPort(node, portId)
		? getBypassConnection(node, portId, slotIndex)
		: node.inputs[portId];

/** The run's record of a multi-input, created on its first wire. */
const multyGroupOf = (
	run: ActiveRun,
	nodeId: NodeId,
	input: StatefulConnection<unknown, unknown, PortMeta>,
	mode: MultyInputGroup['mode'],
): MultyInputGroup => {
	const portId = String(input.meta.portId);
	const key = slotKey(nodeId, portId, 0);
	const existing = run.multyInputGroups.get(key);
	if (existing !== undefined) {
		return existing;
	}
	const created: MultyInputGroup = {
		nodeId,
		portId,
		mode,
		connection: input,
		edges: [],
	};
	run.multyInputGroups.set(key, created);
	return created;
};

/**
 * Only values that arrive after subscribing. A live output replays its last
 * value to a new subscriber; a wire that already delivered it, rebuilt into a
 * `merge` input during a run, must not deliver it again.
 */
const freshValues = <T>(source$: Observable<T>): Observable<T> =>
	new Observable<T>((subscriber) => {
		let live = false;
		const subscription = source$.subscribe({
			next: (value) => {
				if (live) {
					subscriber.next(value);
				}
			},
			error: (error: unknown) => subscriber.error(error),
			complete: () => subscriber.complete(),
		});
		live = true;
		return subscription;
	});

const toResponseDto = (response: unknown): ResponseDto<unknown> | null => {
	if (response === null || response === undefined) {
		return null;
	}

	return serializeResponse(response as ResponseWithStatus<unknown, unknown>);
};

const isConnectionInactive = (
	connection: StatefulConnection<unknown, unknown, PortMeta>,
): boolean => {
	let inactive = true;
	const sub = connection.raw$.subscribe((raw) => {
		const dto = toResponseDto(raw);
		inactive = dto === null || 'inactive' in dto;
	});
	sub.unsubscribe();
	return inactive;
};

export class RuntimeRunner implements RuntimeRunnerApi {
	private static readonly EMPTY_EVENT_LOG: readonly RuntimeRunnerEvent[] = [];

	private readonly statusSubject = new BehaviorSubject<RuntimeRunnerStatus>(
		'idle',
	);
	private readonly eventsSubject = new Subject<RuntimeRunnerEvent>();
	private readonly nodeStateSubject = new Subject<{
		readonly nodeId: string;
		readonly state: NodeStateJson;
	}>();
	private nodeStateSub: Subscription | undefined;
	private readonly restoreFailures: {
		nodeId: string;
		message: string;
	}[] = [];
	private readonly logEvents: boolean;
	private readonly eventLogBuffer: RuntimeRunnerEvent[] = [];

	private activeRun: ActiveRun | undefined;
	private pendingWireRunId: RunId | undefined;
	private pendingWire: (() => void) | undefined;
	private disposed = false;

	readonly status$: Observable<RuntimeRunnerStatus> =
		this.statusSubject.asObservable();
	/** Synchronous snapshot of {@link status$}. */
	get status(): RuntimeRunnerStatus {
		return this.statusSubject.value;
	}
	readonly events$: Observable<RuntimeRunnerEvent> =
		this.eventsSubject.asObservable();
	readonly nodeState$: Observable<{
		readonly nodeId: string;
		readonly state: NodeStateJson;
	}> = this.nodeStateSubject.asObservable();
	get lastRestoreFailures(): readonly {
		readonly nodeId: string;
		readonly message: string;
	}[] {
		return this.restoreFailures;
	}
	readonly eventLog: readonly RuntimeRunnerEvent[];

	constructor(
		private readonly editor: RuntimeEditor,
		options: RuntimeOptions = {},
	) {
		this.logEvents = options.log === true;
		this.eventLog = this.logEvents
			? this.eventLogBuffer
			: RuntimeRunner.EMPTY_EVENT_LOG;
	}

	start(
		initialPayload?: Readonly<
			Record<string, ReadonlyArray<RuntimeSeedPortValue>>
		>,
		runId?: RunId,
		options?: { readonly nodeStates?: RuntimeNodeStates },
	): RunId | false {
		this.assertNotDisposed();

		if (this.statusSubject.value === 'running') {
			return false;
		}

		const resolvedRunId = runId ?? (crypto.randomUUID() as RunId);

		const nodes = this.editor.getNodes();

		if (nodes.length === 0) {
			this.clearRestoreFailures();
			this.setStatus('running');
			this.finishRun(resolvedRunId);
			return resolvedRunId;
		}

		const plainClusters = this.editor.allClusters.filter(
			(cluster) =>
				!clusterHasChatEntry(cluster, (nodeId) =>
					this.editor.getNode(nodeId),
				),
		);

		if (plainClusters.length === 0) {
			return false;
		}

		const scopeNodeIds = new Set<NodeId>();
		const scopeEdgeIds = new Set<EdgeId>();

		for (const cluster of plainClusters) {
			for (const nodeId of cluster.nodeIds) {
				scopeNodeIds.add(nodeId);
			}
			for (const edgeId of cluster.edgeIds) {
				scopeEdgeIds.add(edgeId);
			}
		}

		return this.runScope(
			scopeNodeIds,
			scopeEdgeIds,
			initialPayload,
			resolvedRunId,
			undefined,
			options?.nodeStates,
		);
	}

	startNode(
		nodeId: NodeId,
		initialPayload?: Readonly<
			Record<string, ReadonlyArray<RuntimeSeedPortValue>>
		>,
		runId?: RunId,
		options?: { readonly nodeStates?: RuntimeNodeStates },
	): RunId | false {
		const cluster = this.editor.getClusterByNodeId(nodeId);
		if (cluster === false) {
			return false;
		}
		return this.runScope(
			cluster.nodeIds,
			cluster.edgeIds,
			initialPayload,
			runId,
			undefined,
			options?.nodeStates,
		);
	}

	resume(options: RuntimeResumeOptions): RunId | false {
		this.assertNotDisposed();

		if (this.statusSubject.value === 'running') {
			return false;
		}

		const completedNodeIds = new Set(options.completedNodeIds);
		const outputSnapshots = new Map<NodeId, ReadonlyMap<string, unknown>>();

		for (const [rawNodeId, ports] of Object.entries(
			options.outputSnapshots,
		)) {
			outputSnapshots.set(
				rawNodeId as NodeId,
				new Map(Object.entries(ports)),
			);
		}

		const nodes = this.editor.getNodes();
		const edges = this.editor.getEdges();
		const resolvedRunId = options.runId ?? (crypto.randomUUID() as RunId);

		if (
			nodes.some(
				(node) =>
					node.stopsRun === true && completedNodeIds.has(node.nodeId),
			)
		) {
			this.clearRestoreFailures();
			this.editor.setLocked(true);
			this.setStatus('running');
			this.activeRun = emptyActiveRun(
				resolvedRunId,
				new Set(nodes.map((node) => node.nodeId)),
			);
			this.finishRun(resolvedRunId);
			return resolvedRunId;
		}

		if (nodes.length === 0) {
			this.clearRestoreFailures();
			this.setStatus('running');
			this.finishRun(resolvedRunId);
			return resolvedRunId;
		}

		this.assertResumeOutputSnapshots(completedNodeIds, outputSnapshots);

		return this.runScope(
			new Set(nodes.map((node) => node.nodeId)),
			new Set(edges.map((edge) => edge.edgeId)),
			options.initialPayload,
			resolvedRunId,
			{
				completedNodeIds,
				outputSnapshots,
			},
			options.nodeStates,
		);
	}

	pushIntoInput(cfg: {
		nodeId: NodeId;
		portId: string;
		payload: unknown;
	}): RunId | false {
		this.assertNotDisposed();

		// Hot path: run already active
		if (this.statusSubject.value === 'running') {
			return this.pushIntoActiveRun(cfg);
		}

		// Cold-start composer: validate → resolve cluster → start scope → push → rollback on fail
		const node = this.editor.getNode(cfg.nodeId);

		if (
			node === false ||
			!this.canPreparePushedInput(node, cfg.portId) ||
			this.isInputOccupiedByEdge(cfg.nodeId, cfg.portId)
		) {
			return false;
		}

		const cluster = this.editor.getClusterByNodeId(cfg.nodeId);
		if (cluster === false) {
			return false;
		}

		const runId = this.runScope(cluster.nodeIds, cluster.edgeIds);
		this.flushPendingWire();
		const pushedRunId = this.pushIntoActiveRun(cfg);

		if (pushedRunId === false) {
			this.interrupt('cancel');
			return false;
		}

		return runId;
	}

	/**
	 * Composer: the graph as one transaction (all or nothing) → then the run's
	 * wiring for exactly what the graph changed, cascaded removals included.
	 */
	applyLiveEdit(edit: RuntimeLiveEdit): RuntimeGraphEditResult {
		this.assertNotDisposed();
		this.flushPendingWire();
		const run = this.activeRun;

		if (this.statusSubject.value !== 'running' || run === undefined) {
			return { ok: false, reason: 'No run is active.' };
		}

		const change = applyLiveGraphEdit(this.editor, liveRunView(run), edit);

		if (change.ok) {
			this.wireLiveChange(run, edit, change);
		}

		return change;
	}

	interrupt(_reason: 'cancel'): void {
		this.assertNotDisposed();

		if (this.statusSubject.value !== 'running') {
			return;
		}

		this.cancelPendingWire();
		this.teardownRun();
		this.setStatus('stopped');
	}

	/** Ends the active run with `done` when no `stopsRun` node can fire. */
	completeRun(): void {
		this.assertNotDisposed();

		if (
			this.statusSubject.value !== 'running' ||
			this.activeRun === undefined
		) {
			return;
		}

		this.finishRun(this.activeRun.runId);
	}

	clearEventLog(): void {
		this.assertNotDisposed();

		// `eventLog` aliases `eventLogBuffer` only when `logEvents` is true;
		// otherwise it points at the shared frozen `EMPTY_EVENT_LOG`.
		if (this.logEvents) {
			this.eventLogBuffer.length = 0;
		}
	}

	seedEventLog(events: readonly RuntimeRunnerEvent[]): void {
		this.assertNotDisposed();

		if (!this.logEvents || this.statusSubject.value !== 'idle') {
			return;
		}

		const next = [...events];
		this.eventLogBuffer.length = 0;
		this.eventLogBuffer.push(...next);
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}

		if (this.statusSubject.value === 'running') {
			this.cancelPendingWire();
			this.teardownRun();
		}

		this.disposed = true;
		this.editor.setLocked(false);

		// Complete only when still open — avoids ObjectUnsubscribedError on
		// double-dispose / teardown races with late port microtasks.
		if (!this.statusSubject.closed) {
			this.statusSubject.complete();
		}

		if (!this.eventsSubject.closed) {
			this.eventsSubject.complete();
		}

		if (!this.nodeStateSubject.closed) {
			this.nodeStateSubject.complete();
		}
	}

	private assertNotDisposed(): void {
		if (this.disposed) {
			throw new Error('Runtime graph is disposed');
		}
	}

	private setStatus(status: RuntimeRunnerStatus): void {
		if (this.disposed || this.statusSubject.closed) {
			return;
		}

		this.statusSubject.next(status);
	}

	private emitRunnerEvent(event: RuntimeRunnerEvent): void {
		if (this.disposed || this.eventsSubject.closed) {
			return;
		}

		if (this.logEvents) {
			const tail = this.eventLogBuffer[this.eventLogBuffer.length - 1];
			const step = foldFeedLogEvent(tail, event);
			if (step.kind === 'merge') {
				this.eventLogBuffer[this.eventLogBuffer.length - 1] =
					step.frame;
			} else {
				this.eventLogBuffer.push(event);
			}
		}

		this.eventsSubject.next(event);
	}

	private targetInputFeed = (
		nodeId: NodeId,
		portId: string,
	): RuntimeFeedPortMeta | undefined => {
		const node = this.editor.getNode(nodeId);
		return node === false ? undefined : node.inputs[portId]?.meta.feed;
	};

	private emitPortEvent(
		_runId: RunId,
		portDir: 'in' | 'out',
		nodeId: NodeId,
		portId: string | symbol,
		portIdx: number,
		raw: unknown,
		edgeIds: EdgeId[],
		defaultFeed?: RuntimeFeedPortMeta,
	): boolean {
		const dto = toResponseDto(raw);
		if (dto === null) {
			return false;
		}

		const response =
			'error' in dto
				? { error: normalizePortErrorValue(dto.error) }
				: dto;
		const node = this.editor.getNode(nodeId);
		const closesPreviousVisit =
			node !== false && node.feedVisitBoundary === true;
		const portFeed = defaultFeed;
		const feed =
			closesPreviousVisit === true
				? { ...(portFeed ?? {}), closesPreviousVisit: true as const }
				: (portFeed ?? null);

		const portIdStr = typeof portId === 'string' ? portId : String(portId);
		this.emitRunnerEvent([
			portDir,
			nodeId,
			portIdStr,
			response,
			portIdx,
			edgeIds,
			feed,
		]);
		return 'value' in response;
	}

	private canPreparePushedInput(
		node: RuntimeNode,
		portId: string | symbol,
	): boolean {
		const connection = node.inputs[portId];

		if (connection === undefined) {
			return false;
		}

		const meta = connection.meta;

		return meta.portId === portId && meta.mode === 'single';
	}

	private isInputOccupiedByEdge(
		nodeId: NodeId,
		portId: string | symbol,
	): boolean {
		return this.editor
			.getEdges()
			.some(
				(edge) =>
					edge.toNodeId === nodeId &&
					edge.toPort[0] === portId &&
					edge.toPort[1] === 0,
			);
	}

	private pushIntoActiveRun(cfg: {
		nodeId: NodeId;
		portId: string;
		payload: unknown;
	}): RunId | false {
		this.flushPendingWire();
		const run = this.activeRun;

		if (run === undefined || !run.scopeNodeIds.has(cfg.nodeId)) {
			return false;
		}

		const node = this.editor.getNode(cfg.nodeId);

		if (node === false || !this.canPreparePushedInput(node, cfg.portId)) {
			return false;
		}

		const key = slotKey(cfg.nodeId, cfg.portId, 0);
		const existing = run.pushedInputSources.get(key);

		if (existing !== undefined) {
			// Telemetry before deliver so HITL input-received precedes cascade
			// (output-emitted / downstream input-received) in the event log.
			this.emitPortEvent(
				run.runId,
				'in',
				cfg.nodeId,
				cfg.portId,
				0,
				cfg.payload,
				[],
				node.inputs[cfg.portId]?.meta.feed,
			);
			existing.source.next(cfg.payload);
			return run.runId;
		}

		if (run.wiredSlotKeys.has(key)) {
			return false;
		}

		const connection = node.inputs[cfg.portId];

		if (connection === undefined) {
			return false;
		}

		const source = new Subject<unknown>();

		connection.connect(source);
		run.wiredSlotKeys.add(key);
		run.wiredSlots.push({
			edgeId: `push:${key}` as EdgeId,
			connection,
		});
		run.pushedInputSources.set(key, { source });
		this.emitPortEvent(
			run.runId,
			'in',
			cfg.nodeId,
			cfg.portId,
			0,
			cfg.payload,
			[],
			connection.meta.feed,
		);
		source.next(cfg.payload);

		return run.runId;
	}

	/**
	 * Returns `output` wrapped with a `tap` that emits `output-emitted`
	 * telemetry, then forward only success values on edges so errors and
	 * loading sentinels stay visible on the source node (loading must not
	 * appear as `{}` downstream).
	 * The wrapper is the value the downstream connects to, so the event fires
	 * *as part of* the dataflow delivery — there is no separate refCounted
	 * subscriber, which is what previously reordered events against downstream
	 * `input-received`s. Must still be subscribed/connected somewhere
	 * (downstream `connect`, or the end-node driver) to run.
	 * `tap` is telemetry only: `stopsRun` completion is a named subscribe
	 * after wrap in `wireScope`.
	 */
	private tapOutputPort(
		run: ActiveRun,
		nodeId: NodeId,
		portId: string,
		output: StatefulObservable<unknown, unknown, PortMeta>,
		edgeIds: EdgeId[],
	): StatefulObservable<unknown, unknown, PortMeta> {
		if (typeof output.meta.portId !== 'string') return output;

		return output
			.pipe(
				tap({
					next: (response: ResponseWithStatus<unknown, unknown>) => {
						this.emitPortEvent(
							run.runId,
							'out',
							nodeId,
							portId,
							0,
							response,
							edgeIds,
							output.meta.feed,
						);
					},
				}),
				filter((response) => {
					const dto = toResponseDto(response);
					return dto !== null && 'value' in dto;
				}),
			)
			.with({ meta: output.meta });
	}

	private scheduleFinishOnSuccessValue(
		runId: RunId,
		response: unknown,
	): void {
		const dto = toResponseDto(response);
		if (dto === null || !('value' in dto)) {
			return;
		}

		queueMicrotask(() => {
			if (this.activeRun?.runId === runId) {
				this.finishRun(runId);
			}
		});
	}

	/**
	 * Returns `source` wrapped with a `tap` that emits `input-received`
	 * telemetry for the target `(nodeId, portId, slotIndex)`. Like
	 * {@link RuntimeRunner.tapOutputPort} the observer rides the dataflow
	 * path instead of adding a separate subscriber.
	 */
	private tapInputPort(
		run: ActiveRun,
		nodeId: NodeId,
		portId: string,
		slotIndex: number,
		source: StatefulObservable<unknown, unknown, PortMeta>,
		edgeIds: EdgeId[],
	): StatefulObservable<unknown, unknown, PortMeta> {
		if (typeof portId !== 'string') return source;

		return source
			.pipe(
				tap({
					next: (response: ResponseWithStatus<unknown, unknown>) => {
						this.emitPortEvent(
							run.runId,
							'in',
							nodeId,
							portId,
							slotIndex,
							response,
							edgeIds,
							this.targetInputFeed(nodeId, portId),
						);
					},
				}),
			)
			.with({ meta: source.meta });
	}

	private finishRun(runId: RunId): void {
		if (this.disposed) {
			return;
		}

		if (this.activeRun !== undefined && this.activeRun.runId !== runId) {
			return;
		}

		this.emitRunnerEvent(['done', runId]);
		this.setStatus('idle');
		this.teardownRun();
	}

	private assertResumeOutputSnapshots(
		completedNodeIds: ReadonlySet<NodeId>,
		outputSnapshots: ReadonlyMap<NodeId, ReadonlyMap<string, unknown>>,
	): void {
		const nodesById = new Map(
			this.editor.getNodes().map((node) => [node.nodeId, node]),
		);
		for (const edge of this.editor.getEdges()) {
			if (
				!completedNodeIds.has(edge.fromNodeId) ||
				completedNodeIds.has(edge.toNodeId)
			) {
				continue;
			}
			const fromNode = nodesById.get(edge.fromNodeId);
			if (fromNode === undefined) {
				continue;
			}
			const [fromPortId, fromSlotIndex] = edge.fromPort;
			const snapshotPortId = checkpointPortIdForSlot(
				fromNode,
				fromPortId,
				fromSlotIndex,
			);
			const snapshotValue = outputSnapshots
				.get(edge.fromNodeId)
				?.get(snapshotPortId);
			if (snapshotValue === undefined) {
				throw new Error(
					`Resume missing output snapshot for ${edge.fromNodeId}.${fromPortId}`,
				);
			}
		}
	}

	private clearRestoreFailures(): void {
		this.restoreFailures.length = 0;
	}

	/**
	 * Restore every hooked in-scope node before wiring. A missing map entry
	 * is `null` so a pending restore from the previous run cannot stick.
	 * `{ ok: false }` is recorded and the run continues.
	 */
	private restoreScopedNodeStates(
		scopeNodeIds: ReadonlySet<NodeId>,
		nodeStates: RuntimeNodeStates | undefined,
	): void {
		this.clearRestoreFailures();

		for (const nodeId of scopeNodeIds) {
			const node = this.editor.getNode(nodeId);

			if (node === false || node.state === undefined) {
				continue;
			}

			const result = node.state.restore(nodeStates?.[nodeId] ?? null);

			if (!result.ok) {
				this.restoreFailures.push({
					nodeId,
					message: result.message,
				});
			}
		}
	}

	/** Follow `persist$` of hooked in-scope nodes for this run only. */
	private subscribeScopedNodeState(scopeNodeIds: ReadonlySet<NodeId>): void {
		this.nodeStateSub?.unsubscribe();
		this.nodeStateSub = this.followNodeStates(scopeNodeIds);
	}

	/** Forward the node state of `nodeIds` (those with a state hook). */
	private followNodeStates(nodeIds: Iterable<NodeId>): Subscription {
		const streams = [...nodeIds].flatMap((nodeId) => {
			const node = this.editor.getNode(nodeId);
			return node === false || node.state === undefined
				? []
				: [
						node.state.persist$.pipe(
							map((state) => ({ nodeId, state })),
						),
					];
		});

		return merge(...streams).subscribe((event) => {
			if (this.disposed || this.nodeStateSubject.closed) {
				return;
			}

			this.nodeStateSubject.next(event);
		});
	}

	private cancelPendingWire(): void {
		this.pendingWire = undefined;
		this.pendingWireRunId = undefined;
	}

	private flushPendingWire(): void {
		const wire = this.pendingWire;
		if (wire === undefined) {
			return;
		}
		this.pendingWire = undefined;
		this.pendingWireRunId = undefined;
		wire();
	}

	private runScope(
		scopeNodeIds: ReadonlySet<NodeId>,
		scopeEdgeIds: ReadonlySet<EdgeId>,
		initialPayload?: Readonly<
			Record<string, ReadonlyArray<RuntimeSeedPortValue>>
		>,
		runId?: RunId,
		resumeOverlay?: ResumeOverlay,
		nodeStates?: RuntimeNodeStates,
	): RunId | false {
		this.assertNotDisposed();

		if (this.statusSubject.value === 'running') {
			return false;
		}

		// Resume keeps the log so a later phase can seed it. Empty-graph
		// starts never enter runScope, so they leave the log as it is.
		if (resumeOverlay === undefined) {
			this.eventLogBuffer.length = 0;
		}

		const resolvedRunId = runId ?? (crypto.randomUUID() as RunId);
		this.restoreScopedNodeStates(scopeNodeIds, nodeStates);
		this.setStatus('running');
		this.editor.setLocked(true);
		this.subscribeScopedNodeState(scopeNodeIds);
		this.pendingWireRunId = resolvedRunId;
		this.pendingWire = () => {
			try {
				this.activeRun = this.wireScope(
					resolvedRunId,
					scopeEdgeIds,
					scopeNodeIds,
					initialPayload,
					resumeOverlay,
				);
			} catch (error) {
				this.nodeStateSub?.unsubscribe();
				this.nodeStateSub = undefined;
				this.editor.setLocked(false);
				this.setStatus('idle');
				throw error;
			}
		};
		queueMicrotask(() => {
			if (this.pendingWireRunId !== resolvedRunId) {
				return;
			}
			try {
				this.flushPendingWire();
			} catch {
				this.eventsSubject.next(['done', resolvedRunId]);
			}
		});

		return resolvedRunId;
	}

	private teardownRun(): void {
		this.cancelPendingWire();
		this.nodeStateSub?.unsubscribe();
		this.nodeStateSub = undefined;
		if (this.activeRun === undefined) {
			this.editor.setLocked(false);
			return;
		}

		for (const wired of this.activeRun.wiredSlots) {
			wired.connection.disconnect();
		}

		for (const pushed of this.activeRun.pushedInputSources.values()) {
			pushed.source.complete();
		}

		this.activeRun.subscriptions.unsubscribe();
		this.activeRun = undefined;
		this.editor.setLocked(false);
	}

	private applySeeds(
		runId: RunId,
		seedsByNode: Readonly<
			Record<string, ReadonlyArray<RuntimeSeedPortValue>>
		>,
		wiredSlotKeys: Set<SlotKey>,
	): WiredInputSlot[] {
		const seeded: WiredInputSlot[] = [];

		for (const [rawNodeId, seeds] of Object.entries(seedsByNode)) {
			const nodeId = rawNodeId as NodeId;
			const node = this.editor.getNode(nodeId);

			if (node === false) {
				continue;
			}

			for (const seed of seeds) {
				const key = slotKey(nodeId, seed.portId, seed.slotIndex);

				if (wiredSlotKeys.has(key)) {
					continue;
				}

				const connection = node.inputs[seed.portId];

				if (connection === undefined) {
					throw new Error(
						`Unknown seed slot ${nodeId}.${String(seed.portId)}[${seed.slotIndex}]`,
					);
				}

				const meta = connection.meta;

				if (
					meta.portId !== seed.portId ||
					(meta.mode === 'single' && seed.slotIndex !== 0)
				) {
					throw new Error(
						`Unknown seed slot ${nodeId}.${String(seed.portId)}[${seed.slotIndex}]`,
					);
				}

				const source$ = isObservable(seed.value)
					? seed.value
					: of(seed.value);

				connection.connect(
					source$.pipe(
						tap({
							next: (value) => {
								if (
									typeof seed.portId !== 'symbol' &&
									seed.silent !== true
								) {
									this.emitPortEvent(
										runId,
										'in',
										nodeId,
										seed.portId,
										seed.slotIndex,
										value,
										[],
										connection.meta.feed,
									);
								}
							},
						}),
					),
				);
				wiredSlotKeys.add(key);
				seeded.push({
					edgeId: `seed:${key}` as EdgeId,
					connection,
				});
			}
		}

		return seeded;
	}

	/**
	 * Seed `meta.defaultValue` onto every in-scope input that has no edge and
	 * is still inactive (nothing connected — not even a materialize-time or
	 * harness seed). Optional ports (e.g. LLM `tools: []`) rely on this so
	 * `combineInputs` does not stall when nothing is wired.
	 */
	private applyPortDefaults(
		runId: RunId,
		scopeNodeIds: ReadonlySet<NodeId>,
		wiredSlotKeys: Set<SlotKey>,
	): WiredInputSlot[] {
		const seeded: WiredInputSlot[] = [];

		for (const nodeId of scopeNodeIds) {
			const node = this.editor.getNode(nodeId);

			if (node === false) {
				continue;
			}

			for (const [portId, connection] of Object.entries(node.inputs)) {
				const key = slotKey(nodeId, portId, 0);

				if (wiredSlotKeys.has(key)) {
					continue;
				}

				const defaultValue = connection.meta.defaultValue;

				if (
					defaultValue === undefined ||
					!isConnectionInactive(connection)
				) {
					continue;
				}

				connection.connect(
					of(defaultValue).pipe(
						tap({
							next: (value) => {
								this.emitPortEvent(
									runId,
									'in',
									nodeId,
									portId,
									0,
									value,
									[],
									connection.meta.feed,
								);
							},
						}),
					),
				);
				wiredSlotKeys.add(key);
				seeded.push({
					edgeId: `default:${key}` as EdgeId,
					connection,
				});
			}
		}

		return seeded;
	}

	/**
	 * Wire what a live edit changed, in the order `wireScope` uses: new nodes'
	 * outputs → removed wires → added wires → rebuilt multi-inputs → direct
	 * watchers → input defaults → seeds. An added wire is a new consumer, so it
	 * gets its source's last value, as on start. A wire that was there before
	 * already delivered it: in a rebuilt `merge` input it passes only new values.
	 *
	 * The run's outputs are held for the whole change. An output whose only
	 * wire is replaced would otherwise drop to no subscriber, reset, and
	 * compute its last value again for the new wire.
	 */
	private wireLiveChange(
		run: ActiveRun,
		edit: RuntimeLiveEdit,
		change: RuntimeGraphChange,
	): void {
		const held = new Subscription();
		for (const watched of run.watchedByKey.values()) {
			held.add(watched.subscribe(() => undefined));
		}
		const dirtyGroups = new Set<MultyInputGroup>();
		// Outputs that may need a direct watcher: new ones and newly unwired ones.
		const watchCandidates = new Set<SlotKey>();
		const needDefaults = new Set<NodeId>();
		const readsLive = edit.readsLive ?? (() => false);
		const wasInRun = (nodeId: NodeId): boolean =>
			run.scopeNodeIds.has(nodeId);
		const newNodeIds = new Set(
			change.addedNodes.map((node) => node.nodeId),
		);
		const removedNodeIds = new Set(
			change.removedNodes.map((node) => node.nodeId),
		);
		const joined = joiningNodes(
			this.editor.getEdges(),
			liveRunView(run),
			newNodeIds,
		);

		// a. Every new node is remembered with its seeds; it may stay outside
		for (const addition of edit.addNodes ?? []) {
			const subscription = new Subscription();
			run.subscriptions.add(subscription);
			run.added.set(addition.node.nodeId, {
				node: addition.node,
				seeds: addition.seeds ?? [],
				subscription,
			});
		}

		// b. Added nodes that a wire now connects join the run
		for (const nodeId of joined) {
			const node = this.editor.getNode(nodeId);
			if (node === false) {
				continue;
			}
			run.scopeNodeIds.add(nodeId);
			needDefaults.add(nodeId);
			for (const key of collectClusterSlotKeys(
				new Map([[nodeId, node]]),
				new Set([nodeId]),
			)) {
				const { portId, slotIndex } = parseSlotKey(key);
				const output = outputOf(node, String(portId), slotIndex);
				if (output !== undefined) {
					this.watchOutput(run, node, key, output);
					watchCandidates.add(key);
				}
			}
			subscriptionsOf(run, nodeId).add(this.followNodeStates([nodeId]));
		}

		// Wires the run wires: both ends in it, not read live. A node joining
		// now brings the wires it already had.
		const runWires = (edge: RuntimeEdge): boolean =>
			!readsLive(edge) &&
			run.scopeNodeIds.has(edge.fromNodeId) &&
			run.scopeNodeIds.has(edge.toNodeId);
		const addedIds = new Set(change.addedEdges.map((edge) => edge.edgeId));
		const addedWires = [
			...change.addedEdges,
			...this.editor
				.getEdges()
				.filter(
					(edge) =>
						!addedIds.has(edge.edgeId) &&
						[edge.fromNodeId, edge.toNodeId].some(
							(nodeId) =>
								joined.has(nodeId) && !newNodeIds.has(nodeId),
						),
				),
		].filter(runWires);
		const addedEdgeIds = new Set(addedWires.map((edge) => edge.edgeId));
		const delivered = (edge: RuntimeEdge): boolean =>
			!addedEdgeIds.has(edge.edgeId);

		// c. Removed wires the run had wired
		for (const edge of change.removedEdges.filter(
			(item) =>
				!readsLive(item) &&
				wasInRun(item.fromNodeId) &&
				wasInRun(item.toNodeId),
		)) {
			const fromKey = edgePortSlotKey(edge.fromNodeId, edge.fromPort);
			const ids = edgeIdsOf(run, fromKey);
			const at = ids.indexOf(edge.edgeId);
			if (at >= 0) {
				ids.splice(at, 1);
			}
			if (ids.length === 0) {
				watchCandidates.add(fromKey);
			}

			if (removedNodeIds.has(edge.toNodeId)) {
				continue;
			}

			const group = run.multyInputGroups.get(
				slotKey(edge.toNodeId, edge.toPort[0], 0),
			);
			if (group !== undefined) {
				const index = group.edges.findIndex(
					(entry) => entry.edge.edgeId === edge.edgeId,
				);
				if (index >= 0) {
					group.edges.splice(index, 1);
				}
				dirtyGroups.add(group);
				continue;
			}

			const toNode = this.editor.getNode(edge.toNodeId);
			const input =
				toNode === false
					? undefined
					: inputOf(toNode, edge.toPort[0], edge.toPort[1]);
			input?.disconnect();
			run.wiredSlotKeys.delete(
				edgePortSlotKey(edge.toNodeId, edge.toPort),
			);
			needDefaults.add(edge.toNodeId);
		}

		// d. Removed nodes: their subscriptions end, their slots are forgotten
		for (const nodeId of removedNodeIds) {
			this.forgetAddedNode(run, nodeId);
		}

		// e. Added wires, each with its source's last value
		for (const edge of addedWires) {
			const fromKey = edgePortSlotKey(edge.fromNodeId, edge.fromPort);
			const source = run.watchedByKey.get(fromKey);
			const toNode = this.editor.getNode(edge.toNodeId);
			const input =
				toNode === false
					? undefined
					: inputOf(toNode, edge.toPort[0], edge.toPort[1]);

			if (source === undefined || input === undefined) {
				continue;
			}

			edgeIdsOf(run, fromKey).push(edge.edgeId);

			if (input.meta.mode === 'merge') {
				const group = multyGroupOf(run, edge.toNodeId, input, 'merge');
				group.edges.push({ edge, source });
				dirtyGroups.add(group);
				continue;
			}

			this.connectSingleInput(run, edge, input, source);
		}

		// f. Multi-inputs whose wires changed
		for (const group of dirtyGroups) {
			const groupKey = slotKey(group.nodeId, group.portId, 0);
			if (group.edges.length === 0) {
				group.connection.disconnect();
				run.multyInputGroups.delete(groupKey);
				run.wiredSlotKeys.delete(groupKey);
				needDefaults.add(group.nodeId);
				continue;
			}
			this.connectMultyGroup(run, group, delivered);
			run.wiredSlotKeys.add(groupKey);
		}

		// g. Outputs nobody reads, and finish outputs, stay subscribed
		for (const key of watchCandidates) {
			const watched = run.watchedByKey.get(key);
			if (watched === undefined) {
				continue;
			}
			const { nodeId } = parseSlotKey(key);
			const node = this.editor.getNode(nodeId);
			const stopsRun = node !== false && node.stopsRun === true;
			if (edgeIdsOf(run, key).length === 0 || stopsRun) {
				this.watchOutputDirectly(run, key, watched, stopsRun);
			}
		}

		// h. Defaults for inputs left without a source, then joining nodes' seeds
		run.wiredSlots.push(
			...this.applyPortDefaults(
				run.runId,
				needDefaults,
				run.wiredSlotKeys,
			),
			...this.applySeeds(
				run.runId,
				Object.fromEntries(
					[...joined].map((nodeId) => [
						nodeId,
						run.added.get(nodeId)?.seeds ?? [],
					]),
				),
				run.wiredSlotKeys,
			),
		);
		held.unsubscribe();
	}

	/**
	 * A removed node leaves the run: what the run subscribed for it ends, its
	 * inputs let go of their sources, and its slots are forgotten.
	 */
	private forgetAddedNode(run: ActiveRun, nodeId: NodeId): void {
		const entry = run.added.get(nodeId);

		if (entry === undefined) {
			return;
		}

		entry.subscription.unsubscribe();
		run.subscriptions.remove(entry.subscription);
		const inputs = new Set<unknown>(Object.values(entry.node.inputs));
		for (const input of Object.values(entry.node.inputs)) {
			input.disconnect();
		}

		const ofNode = (key: SlotKey): boolean =>
			parseSlotKey(key).nodeId === nodeId;
		for (const key of [...run.pushedInputSources.keys()].filter(ofNode)) {
			run.pushedInputSources.get(key)?.source.complete();
			run.pushedInputSources.delete(key);
		}
		for (const keys of [
			run.watchedByKey,
			run.outputEdgeIds,
			run.multyInputGroups,
		]) {
			[...keys.keys()].filter(ofNode).forEach((key) => keys.delete(key));
		}
		for (const keys of [run.directlyWatched, run.wiredSlotKeys]) {
			[...keys].filter(ofNode).forEach((key) => keys.delete(key));
		}
		const wired = run.wiredSlots.filter(
			(slot) => !inputs.has(slot.connection),
		);
		run.wiredSlots.splice(0, run.wiredSlots.length, ...wired);
		run.scopeNodeIds.delete(nodeId);
		run.added.delete(nodeId);
	}

	/**
	 * The telemetry-tapped output that every wire from `key` connects to.
	 * Router lanes report as `ch@n`, like checkpoints.
	 */
	private watchOutput(
		run: ActiveRun,
		node: RuntimeNode,
		key: SlotKey,
		source: StatefulObservable<unknown, unknown, PortMeta>,
	): void {
		const { portId, slotIndex } = parseSlotKey(key);
		run.watchedByKey.set(
			key,
			this.tapOutputPort(
				run,
				node.nodeId,
				checkpointPortIdForSlot(node, String(portId), slotIndex),
				source,
				edgeIdsOf(run, key),
			),
		);
	}

	/** A `single` or router-lane input takes one source, with input telemetry. */
	private connectSingleInput(
		run: ActiveRun,
		edge: RuntimeEdge,
		input: StatefulConnection<unknown, unknown, PortMeta>,
		source: StatefulObservable<unknown, unknown, PortMeta>,
	): void {
		const [toPortId, toSlotIndex] = edge.toPort;
		input.connect(
			input.meta.mode === 'bypass'
				? source
				: this.tapInputPort(
						run,
						edge.toNodeId,
						toPortId,
						toSlotIndex,
						source,
						[edge.edgeId],
					),
		);
		run.wiredSlotKeys.add(edgePortSlotKey(edge.toNodeId, edge.toPort));
		run.wiredSlots.push({ edgeId: edge.edgeId, connection: input });
	}

	/**
	 * Subscribe an output the run reads itself: unwired outputs are pulled so
	 * shared streams deliver every chunk, and a `stopsRun` output ends the run.
	 */
	private watchOutputDirectly(
		run: ActiveRun,
		key: SlotKey,
		watched: StatefulObservable<unknown, unknown, PortMeta>,
		stopsRun: boolean,
	): void {
		if (run.directlyWatched.has(key)) {
			return;
		}

		run.directlyWatched.add(key);
		subscriptionsOf(run, parseSlotKey(key).nodeId).add(
			watched.subscribe((response) => {
				if (stopsRun) {
					this.scheduleFinishOnSuccessValue(run.runId, response);
				}
			}),
		);
	}

	/**
	 * Connect a multi-input port to all its wires at once. A wire that already
	 * `delivered` its source's last value (live edits: a wire from before the
	 * edit) passes only values that arrive after connecting, so rebuilding the
	 * group does not deliver them again.
	 */
	private connectMultyGroup(
		run: ActiveRun,
		group: MultyInputGroup,
		delivered: (edge: RuntimeEdge) => boolean,
	): void {
		const orderedEdges = [...group.edges].sort(
			(left, right) => left.edge.toPort[1] - right.edge.toPort[1],
		);
		const sources = orderedEdges.map(({ source }) => source);
		const valuesOf = ({
			edge,
			source,
		}: MultyInputGroup['edges'][number]): Observable<unknown> =>
			delivered(edge) ? freshValues(source.value$) : source.value$;
		const meta = {
			dir: 'out',
			portId: group.portId,
			wireType: 'any',
		} satisfies PortMeta;

		const combined =
			group.mode === 'combine'
				? combineStatefulObservables(sources, (values) => values).with({
						meta,
					})
				: group.mode === 'zip'
					? // Zip mode: emit an array only when every slot has a *new*
						// success value (flush after emit). Same loader pattern as
						// merge (BUG-2026-07-15c).
						statefulObservable({
							loader: () => zip(...orderedEdges.map(valuesOf)),
						}).with({ meta })
					: // Merge mode: forward each source's success value as it arrives
						// (flatten), NOT a combineLatest → array. The merged stream must be
						// returned from a `loader` (runs once) — passing it as `input`
						// makes @rx-evo re-subscribe on every emission.
						// Blocked on @rx-evo: no public merge-of-raw$ / fillStatefulObservable
						// (BUG-2026-07-15c). Documented on PortMeta.mode 'merge' in types.ts.
						statefulObservable({
							loader: () => merge(...orderedEdges.map(valuesOf)),
						}).with({ meta });

		group.connection.connect(
			combined.pipe(
				tap({
					next: (response: ResponseWithStatus<unknown, unknown>) => {
						this.emitPortEvent(
							run.runId,
							'in',
							group.nodeId,
							group.portId,
							0,
							response,
							group.edges.map((entry) => entry.edge.edgeId),
							group.connection.meta.feed,
						);
					},
				}),
			),
		);
		run.wiredSlots.push({
			edgeId: `multy:${group.nodeId}.${group.portId}` as EdgeId,
			connection: group.connection,
		});
	}

	private wireScope(
		runId: RunId,
		scopeEdgeIds: ReadonlySet<EdgeId>,
		scopeNodeIds: ReadonlySet<NodeId>,
		initialPayload?: Readonly<
			Record<string, ReadonlyArray<RuntimeSeedPortValue>>
		>,
		resumeOverlay?: ResumeOverlay,
	): ActiveRun {
		const completedNodeIds =
			resumeOverlay?.completedNodeIds ?? new Set<NodeId>();
		const scopeEdges = this.editor
			.getEdges()
			.filter(
				(edge) =>
					scopeEdgeIds.has(edge.edgeId) &&
					!completedNodeIds.has(edge.toNodeId),
			);
		const nodesById = new Map(
			this.editor.getNodes().map((node) => [node.nodeId, node]),
		);
		const scopeOutputKeys = collectClusterSlotKeys(nodesById, scopeNodeIds);
		const inputEdgeIds = new Map<SlotKey, EdgeId[]>();
		const run = emptyActiveRun(runId, scopeNodeIds);
		const {
			wiredSlotKeys,
			wiredSlots,
			multyInputGroups,
			outputEdgeIds,
			watchedByKey,
		} = run;

		// Pre-pass: track edge IDs per port for telemetry, then build one
		// telemetry-tapped wrapper per output. Downstream connects to the
		// wrapper, so `output-emitted` rides the dataflow path instead of a
		// separate refCounted subscriber (which previously reordered events).
		for (const edge of scopeEdges) {
			const fromKey = edgePortSlotKey(edge.fromNodeId, edge.fromPort);
			const toKey = edgePortSlotKey(edge.toNodeId, edge.toPort);

			const fromIds = outputEdgeIds.get(fromKey);
			if (fromIds !== undefined) {
				fromIds.push(edge.edgeId);
			} else {
				outputEdgeIds.set(fromKey, [edge.edgeId]);
			}

			const toIds = inputEdgeIds.get(toKey);
			if (toIds !== undefined) {
				toIds.push(edge.edgeId);
			} else {
				inputEdgeIds.set(toKey, [edge.edgeId]);
			}
		}

		for (const key of scopeOutputKeys) {
			const { nodeId, portId, slotIndex } = parseSlotKey(key);
			const node = nodesById.get(nodeId);
			// A router lane wraps its own slot (not slot 0), so each lane
			// reports telemetry for the right slot.
			const output =
				node === undefined
					? undefined
					: outputOf(node, String(portId), slotIndex);
			if (node === undefined || output === undefined) {
				continue;
			}

			// Bypass: edge/SlotKey use base+index; checkpoint/tap use ch@n.
			// See bypass-ports identity helpers (BUG-2026-07-20).
			const snapshotValue = resumeOverlay?.outputSnapshots
				.get(nodeId)
				?.get(checkpointPortIdForSlot(node, String(portId), slotIndex));
			const sourceOutput =
				completedNodeIds.has(nodeId) && snapshotValue !== undefined
					? statefulObservable({
							loader: () => of(snapshotValue),
							meta: output.meta,
						})
					: completedNodeIds.has(nodeId)
						? undefined
						: output;

			if (sourceOutput === undefined) {
				continue;
			}

			this.watchOutput(run, node, key, sourceOutput);
		}

		// Clear materialize-time defaults on ports that edges will drive so a
		// stale default cannot win the first combineInputs tick (BUG-2026-07-12b).
		const clearedConnections = new Set<
			StatefulConnection<unknown, unknown, PortMeta>
		>();
		for (const toKey of inputEdgeIds.keys()) {
			const { nodeId, portId, slotIndex } = parseSlotKey(toKey);
			const toNode = nodesById.get(nodeId);

			if (toNode === undefined || completedNodeIds.has(nodeId)) {
				continue;
			}

			const input = inputOf(toNode, String(portId), slotIndex);

			if (input === undefined || clearedConnections.has(input)) {
				continue;
			}

			input.disconnect();
			clearedConnections.add(input);
		}

		for (const edge of scopeEdges) {
			const fromNode = nodesById.get(edge.fromNodeId);
			const toNode = nodesById.get(edge.toNodeId);

			if (fromNode === undefined || toNode === undefined) {
				throw new Error(`Edge ${edge.edgeId} references missing node`);
			}

			const fromKey = edgePortSlotKey(edge.fromNodeId, edge.fromPort);
			const toKey = edgePortSlotKey(edge.toNodeId, edge.toPort);
			const [fromPortId, fromSlotIndex] = edge.fromPort;
			const [toPortId, toSlotIndex] = edge.toPort;

			if (
				completedNodeIds.has(edge.fromNodeId) &&
				!watchedByKey.has(fromKey)
			) {
				throw new Error(
					`Resume missing output snapshot for ${edge.fromNodeId}.${fromPortId}`,
				);
			}

			// Resolve source (bypass or regular). Prefer the telemetry-tapped
			// wrapper from `watchedByKey` so `output-emitted` rides the dataflow
			// path and fires as part of delivery (no separate subscriber, so it
			// stays ordered before the downstream `input-received`). Bypass
			// outputs were previously connected raw, which silently dropped all
			// telemetry — see BUG CASE 1. Fall back to the raw port connection
			// only when no tap was built for this slot.
			const source =
				watchedByKey.get(fromKey) ??
				outputOf(fromNode, fromPortId, fromSlotIndex);
			const input = inputOf(toNode, toPortId, toSlotIndex);

			if (source === undefined || input === undefined) {
				throw new Error(`Edge ${edge.edgeId} references missing port`);
			}

			const inputMeta = input.meta;

			if (inputMeta.portId !== toPortId) {
				throw new Error(
					`Edge ${edge.edgeId} targets mismatched input port ${toPortId}`,
				);
			}

			// Handle merge/combine/zip modes (non-bypass)
			if (
				inputMeta.mode === 'merge' ||
				inputMeta.mode === 'combine' ||
				inputMeta.mode === 'zip'
			) {
				multyGroupOf(
					run,
					edge.toNodeId,
					input,
					inputMeta.mode,
				).edges.push({ edge, source });
				wiredSlotKeys.add(toKey);
				continue;
			}

			// Bypass mode: connect directly, no combining (pure forward). The
			// source may already be the telemetry-tapped wrapper, in which case
			// `output-emitted` still rides the dataflow path — the tap mirrors
			// the raw connection's loading, so a pure forward is preserved.
			if (inputMeta.mode === 'bypass') {
				this.connectSingleInput(run, edge, input, source);
				continue;
			}

			// Single mode
			if (toSlotIndex !== 0) {
				throw new Error(
					`Edge ${edge.edgeId} slot ${toSlotIndex} out of range`,
				);
			}

			if (inputMeta.mode !== 'single') {
				throw new Error(
					`Edge ${edge.edgeId} targets mismatched input port ${toPortId}`,
				);
			}

			this.connectSingleInput(run, edge, input, source);
		}

		for (const group of multyInputGroups.values()) {
			this.connectMultyGroup(run, group, () => false);
		}

		// Demand-pull unwired outputs *before* defaults/seeds so multi-value
		// shared streams still deliver every chunk to ports such as LLM
		// `reasoning` / `draftResponse`. Seeds must not emit while only
		// edge-driven outputs are subscribed.
		// `stopsRun` completion is this named edge (not `tap`): wired finish
		// outputs also subscribe so teardown is not hidden in telemetry.
		for (const key of scopeOutputKeys) {
			const watched = watchedByKey.get(key);
			if (watched === undefined) {
				continue;
			}

			const { nodeId } = parseSlotKey(key);
			const node = nodesById.get(nodeId);
			const isUnwired = (outputEdgeIds.get(key) ?? []).length === 0;
			const stopsRun = node?.stopsRun === true;
			if (!isUnwired && !stopsRun) {
				continue;
			}

			this.watchOutputDirectly(run, key, watched, stopsRun);
		}

		const defaultScopeNodeIds =
			completedNodeIds.size === 0
				? scopeNodeIds
				: new Set(
						[...scopeNodeIds].filter(
							(nodeId) => !completedNodeIds.has(nodeId),
						),
					);

		wiredSlots.push(
			...this.applyPortDefaults(
				runId,
				defaultScopeNodeIds,
				wiredSlotKeys,
			),
			...this.applySeeds(runId, initialPayload ?? {}, wiredSlotKeys),
		);

		return run;
	}
}
