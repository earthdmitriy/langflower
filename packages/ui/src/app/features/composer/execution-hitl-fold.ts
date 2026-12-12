import type { RunId, RuntimeFeedRole } from '@langflower/runtime';
import { isPortTelemetry } from '@langflower/runtime';
import type { ExecutionFeedSnapshotPayload } from '@langflower/shared/types/langflower-bootstrap';
import type {
	PaletteConfigPayload,
	PaletteNodeDefinition,
} from '@langflower/shared/types/langflower-palette';
import type { WorkflowCurrentSnapshotPayload } from '@langflower/shared/types/langflower-workflow';
import { combineLatest, merge, type Observable, type Subject } from 'rxjs';
import { map, scan, shareReplay, startWith, switchMap } from 'rxjs/operators';
import { paletteByType as paletteNodesByType } from '../../services/execution-catalog';
import {
	definitionForNode,
	nodeTypeByIdFromWorkflow,
} from '../../services/execution-catalog';
import {
	frameFeedRole,
	frameIsStreaming,
} from '../../services/frame-feed-meta';
import {
	isLlmRecoveryNotice,
	isLlmRecoverySuspended,
	RECOVERY_PORT_ID,
	STEER_CONTROL_PORT_ID,
} from '@langflower/node-sdk/llm';
import {
	hitlClosesOnOutput,
	planInterruptedContinuation,
} from '@langflower/node-sdk';
import {
	hitlReplyReceived,
	nonHitlInputReceived,
	steerControlHitlTransition,
} from '../../services/hitl-projection';
import type {
	InputPortTelemetry,
	OutputPortTelemetry,
} from '../../services/execution-chrome-fold';

type HitlFoldEvent =
	| {
			readonly type: 'input';
			readonly nodeId: string;
			readonly portId: string;
			readonly value: unknown;
			readonly palette: ReadonlyMap<string, PaletteNodeDefinition>;
			readonly nodeTypes: ReadonlyMap<string, string>;
	  }
	| {
			readonly type: 'output';
			readonly nodeId: string;
			readonly portId: string;
			readonly value: unknown;
			readonly feedRole: RuntimeFeedRole | undefined;
			readonly isStreaming: boolean;
			/** The frame carried a value (not a loading / pending frame). */
			readonly hasValue: boolean;
			readonly palette: ReadonlyMap<string, PaletteNodeDefinition>;
			readonly nodeTypes: ReadonlyMap<string, string>;
	  }
	| { readonly type: 'open'; readonly nodeId: string }
	| { readonly type: 'resolve'; readonly nodeId: string }
	| {
			readonly type: 'hydrate';
			readonly events: ExecutionFeedSnapshotPayload['events'];
			readonly feedRunId: RunId | null;
			readonly palette: ReadonlyMap<string, PaletteNodeDefinition>;
			readonly nodeTypes: ReadonlyMap<string, string>;
			readonly runnerIdle: boolean;
			readonly nodes: readonly {
				readonly id: string;
				readonly type: string;
			}[];
			readonly edges: readonly {
				readonly fromNodeId: string;
				readonly toNodeId: string;
			}[];
	  }
	| { readonly type: 'hardReset'; readonly runId?: RunId };

type HitlFoldState = {
	readonly ids: ReadonlySet<string>;
	/** Open tabs a Foreman opened (pause or held answer); see foldAgentOutput. */
	readonly foremanHeld: ReadonlySet<string>;
	readonly runId: RunId | null;
	/** Once live input/resolve has touched the set, ignore non-clear hydrates. */
	readonly live: boolean;
	/**
	 * Last feed `events` array identity. After settle / new-run reset, a
	 * catalog-only `combineLatest` tick re-emits the same cached snap — do
	 * not restore awaiting ids from that array.
	 */
	readonly lastEvents: ExecutionFeedSnapshotPayload['events'] | null;
	readonly lastFeedRunId: RunId | null;
};

const applySteerTransition = (
	ids: ReadonlySet<string>,
	nodeId: string,
	transition: 'open' | 'close',
): ReadonlySet<string> => {
	if (transition === 'open') {
		if (ids.has(nodeId)) {
			return ids;
		}
		const next = new Set(ids);
		next.add(nodeId);
		return next;
	}
	if (!ids.has(nodeId)) {
		return ids;
	}
	const next = new Set(ids);
	next.delete(nodeId);
	return next;
};

type AwaitingHitl = {
	readonly ids: ReadonlySet<string>;
	readonly foremanHeld: ReadonlySet<string>;
};

const without = (
	set: ReadonlySet<string>,
	nodeId: string,
): ReadonlySet<string> => {
	if (!set.has(nodeId)) {
		return set;
	}
	const next = new Set(set);
	next.delete(nodeId);
	return next;
};

const withNode = (
	set: ReadonlySet<string>,
	nodeId: string,
): ReadonlySet<string> => {
	if (set.has(nodeId)) {
		return set;
	}
	const next = new Set(set);
	next.add(nodeId);
	return next;
};

/** Operator-side open / close: the tab is no longer the Foreman's. */
const steerAwaiting = (
	awaiting: AwaitingHitl,
	nodeId: string,
	transition: 'open' | 'close',
): AwaitingHitl => ({
	ids: applySteerTransition(awaiting.ids, nodeId, transition),
	foremanHeld: without(awaiting.foremanHeld, nodeId),
});

const isRecoveryFrame = (
	portId: string,
	role: RuntimeFeedRole | undefined,
): boolean => role === 'recovery' || portId === RECOVERY_PORT_ID;

/**
 * One output value of a node. A `suspended` recovery notice opens Steer;
 * one with `pausedBy` was a Foreman pause or a held answer. Such a tab has
 * no operator reply to close it, so the node's next value on any other
 * port closes it: the agent works again (after the Foreman's steer) or
 * delivers its answer (after accept). `closeOnOutput` gates close the same
 * way.
 */
const foldAgentOutput = (
	awaiting: AwaitingHitl,
	output: {
		readonly nodeId: string;
		readonly portId: string;
		readonly role: RuntimeFeedRole | undefined;
		readonly value: unknown;
		readonly hasValue: boolean;
		readonly closesOnOutput: boolean;
	},
): AwaitingHitl => {
	const { nodeId } = output;
	if (isRecoveryFrame(output.portId, output.role)) {
		if (!isLlmRecoverySuspended(output.value)) {
			return awaiting;
		}
		const byForeman =
			isLlmRecoveryNotice(output.value) &&
			output.value.pausedBy !== undefined;
		return {
			ids: withNode(awaiting.ids, nodeId),
			foremanHeld: byForeman
				? withNode(awaiting.foremanHeld, nodeId)
				: without(awaiting.foremanHeld, nodeId),
		};
	}
	if (
		output.hasValue &&
		awaiting.ids.has(nodeId) &&
		(awaiting.foremanHeld.has(nodeId) || output.closesOnOutput)
	) {
		return steerAwaiting(awaiting, nodeId, 'close');
	}
	return awaiting;
};

/**
 * Rebuild currently-awaiting HITL nodes from the feed log: a non-HITL wired
 * input opens the composer; a later HITL-port input closes it again (so a
 * multi-turn loop can re-open on the next wired value). ADR-032: `steerControl`
 * pause opens / steer|resume closes (payload-aware). Recovery `suspended`
 * notices on the `recovery` port also open Steer (same await as Pause).
 * A value on any output of a node whose gate control sets `closeOnOutput`
 * closes it (the work finished without a human reply). Streaming outputs do
 * not count: progress means the work is still going.
 */
const computeHitlFromEvents = (
	events: ExecutionFeedSnapshotPayload['events'],
	paletteByType: ReadonlyMap<string, PaletteNodeDefinition>,
	nodeTypeById: ReadonlyMap<string, string>,
): AwaitingHitl => {
	let awaiting: AwaitingHitl = { ids: new Set(), foremanHeld: new Set() };
	for (const event of events) {
		if (isPortTelemetry(event) && event[0] === 'out') {
			const [, nodeId, portId, response] = event;
			if (typeof portId !== 'string' || !('value' in response)) {
				continue;
			}
			const outDef = definitionForNode(
				paletteByType,
				nodeTypeById,
				nodeId,
			);
			awaiting = foldAgentOutput(awaiting, {
				nodeId: String(nodeId),
				portId,
				role: frameFeedRole(event),
				value: response.value,
				hasValue: true,
				closesOnOutput:
					!frameIsStreaming(event) &&
					outDef !== undefined &&
					hitlClosesOnOutput(outDef),
			});
			continue;
		}
		if (
			!isPortTelemetry(event) ||
			event[0] !== 'in' ||
			typeof event[2] !== 'string'
		) {
			continue;
		}
		const response = event[3];
		// Accept both value-bearing and pending frames. A pending `in` on
		// a non-HITL port means the wire went live but the value never
		// landed (process killed before flush) — the gate is still waiting.
		if (!('value' in response) && !('pending' in response)) {
			continue;
		}
		const [, nodeId, portId] = event;
		const value = 'value' in response ? response.value : undefined;
		const def = definitionForNode(paletteByType, nodeTypeById, nodeId);
		if (def === undefined) {
			continue;
		}
		const steer = steerControlHitlTransition(portId, value);
		if (steer === 'open' || steer === 'close') {
			awaiting = steerAwaiting(awaiting, String(nodeId), steer);
			continue;
		}
		if (portId === STEER_CONTROL_PORT_ID) {
			continue;
		}
		if (hitlReplyReceived(def, portId)) {
			// A reply closes the await only when its value was delivered.
			// A pending HITL frame is not an answer.
			if ('value' in response) {
				awaiting = steerAwaiting(awaiting, String(nodeId), 'close');
			}
		} else if (nonHitlInputReceived(def, String(nodeId), portId)) {
			awaiting = steerAwaiting(awaiting, String(nodeId), 'open');
		}
	}
	return awaiting;
};

const foldAwaitingHitl = (
	state: HitlFoldState,
	event: HitlFoldEvent,
): HitlFoldState => {
	if (event.type === 'hardReset') {
		if (event.runId !== undefined && event.runId === state.runId) {
			return state;
		}
		return {
			ids: new Set(),
			foremanHeld: new Set(),
			runId: event.runId ?? null,
			live: false,
			lastEvents: state.lastEvents,
			lastFeedRunId: state.lastFeedRunId,
		};
	}

	if (event.type === 'hydrate') {
		// After live deltas, ignore stale snapshots (null / completed /
		// partial log) so parallel siblings opened by input-received
		// are not wiped. Hard reset (interrupt / done / new runId) clears
		// instead.
		if (state.live) {
			return {
				...state,
				lastEvents: event.events,
				lastFeedRunId: event.feedRunId,
			};
		}
		if (state.lastEvents !== null && event.events === state.lastEvents) {
			return state;
		}
		const restored = computeHitlFromEvents(
			event.events,
			event.palette,
			event.nodeTypes,
		);
		const continuation = planInterruptedContinuation({
			runnerIdle: event.runnerIdle && restored.ids.size === 0,
			nodes: event.nodes.map((node) => {
				const definition = definitionForNode(
					event.palette,
					event.nodeTypes,
					node.id,
				);
				return {
					id: node.id,
					stopsRun: definition?.stopsRun === true,
					chatEntry: definition?.chatEntry === true,
					inputsConfigs: definition?.inputsConfigs ?? [],
				};
			}),
			edges: event.edges,
			events: event.events,
		});
		const ids =
			continuation.kind === 'handoff' ||
			continuation.kind === 'steer' ||
			continuation.kind === 'waiting'
				? withNode(restored.ids, continuation.nodeId)
				: restored.ids;
		const afterReset =
			!state.live && state.ids.size === 0 && state.lastEvents !== null;
		if (
			afterReset &&
			event.feedRunId !== null &&
			event.feedRunId === state.lastFeedRunId
		) {
			return {
				...state,
				lastEvents: event.events,
			};
		}
		return {
			ids,
			foremanHeld: restored.foremanHeld,
			runId: state.runId,
			live: false,
			lastEvents: event.events,
			lastFeedRunId: event.feedRunId,
		};
	}

	const live = (awaiting: AwaitingHitl): HitlFoldState => ({
		...state,
		...awaiting,
		live: true,
	});

	if (event.type === 'open') {
		return live(steerAwaiting(state, event.nodeId, 'open'));
	}

	if (event.type === 'resolve') {
		return live(steerAwaiting(state, event.nodeId, 'close'));
	}

	if (event.type === 'output') {
		const outDef = definitionForNode(
			event.palette,
			event.nodeTypes,
			event.nodeId,
		);
		const next = foldAgentOutput(state, {
			nodeId: event.nodeId,
			portId: event.portId,
			role: event.feedRole,
			value: event.value,
			hasValue: event.hasValue,
			closesOnOutput:
				!event.isStreaming &&
				outDef !== undefined &&
				hitlClosesOnOutput(outDef),
		});
		// An output that changes nothing leaves the fold as it was.
		return next.ids === state.ids && next.foremanHeld === state.foremanHeld
			? state
			: live(next);
	}

	const def = definitionForNode(event.palette, event.nodeTypes, event.nodeId);
	if (def === undefined) {
		return state;
	}
	const steer = steerControlHitlTransition(event.portId, event.value);
	if (steer === 'open' || steer === 'close') {
		return live(steerAwaiting(state, event.nodeId, steer));
	}
	if (event.portId === STEER_CONTROL_PORT_ID) {
		return state;
	}
	if (hitlReplyReceived(def, event.portId)) {
		return live(steerAwaiting(state, event.nodeId, 'close'));
	}
	if (nonHitlInputReceived(def, event.nodeId, event.portId)) {
		return live(steerAwaiting(state, event.nodeId, 'open'));
	}
	return state;
};

export const createHitlTriggeredNodes$ = (deps: {
	readonly workflowSnapshot$: Observable<WorkflowCurrentSnapshotPayload>;
	readonly paletteSnapshot$: Observable<PaletteConfigPayload>;
	readonly executionFeedSnapshot$: Observable<ExecutionFeedSnapshotPayload | null>;
	readonly inputReceived$: Observable<InputPortTelemetry>;
	readonly outputEmitted$: Observable<OutputPortTelemetry>;
	readonly runnerStarted$: Observable<RunId>;
	readonly runnerStartNodeStarted$: Observable<RunId>;
	readonly runnerDone$: Observable<unknown>;
	readonly runnerInterrupted$: Observable<unknown>;
	readonly hitlOpenLocal$: Subject<string>;
	readonly hitlResolveLocal$: Subject<string>;
}): Observable<ReadonlySet<string>> => {
	const catalog$ = combineLatest([
		deps.workflowSnapshot$,
		deps.paletteSnapshot$,
	]).pipe(
		map(([workflow, palette]) => ({
			palette: paletteNodesByType(palette.nodes),
			nodeTypes: nodeTypeByIdFromWorkflow(workflow),
		})),
		shareReplay(1),
	);

	const input$ = catalog$.pipe(
		switchMap(({ palette, nodeTypes }) =>
			deps.inputReceived$.pipe(
				map((event): HitlFoldEvent => ({
					type: 'input',
					nodeId: String(event[1]),
					portId: event[2],
					value: event[3].value,
					palette,
					nodeTypes,
				})),
			),
		),
	);

	const output$ = catalog$.pipe(
		switchMap(({ palette, nodeTypes }) =>
			deps.outputEmitted$.pipe(
				map((event): HitlFoldEvent => ({
					type: 'output',
					nodeId: String(event[1]),
					portId: event[2],
					hasValue: 'value' in event[3],
					value: 'value' in event[3] ? event[3].value : undefined,
					feedRole: frameFeedRole(event),
					isStreaming: frameIsStreaming(event),
					palette,
					nodeTypes,
				})),
			),
		),
	);

	const open$ = deps.hitlOpenLocal$.pipe(
		map((nodeId): HitlFoldEvent => ({
			type: 'open',
			nodeId,
		})),
	);

	const resolve$ = deps.hitlResolveLocal$.pipe(
		map((nodeId): HitlFoldEvent => ({
			type: 'resolve',
			nodeId,
		})),
	);

	// Hydrate when feed + palette + workflow are all available. Never
	// keyed on isRunning / snapshot status — those wiped parallel siblings.
	const hydrate$ = combineLatest([
		deps.executionFeedSnapshot$,
		deps.workflowSnapshot$,
		deps.paletteSnapshot$,
	]).pipe(
		map(([snap, workflow, palette]): HitlFoldEvent => {
			const graph = workflow.activeWorkflow?.graph;
			return {
				type: 'hydrate',
				events: snap === null ? [] : snap.events,
				feedRunId: snap === null ? null : snap.runId,
				palette: paletteNodesByType(palette.nodes),
				nodeTypes: nodeTypeByIdFromWorkflow(workflow),
				runnerIdle: snap !== null && snap.status !== 'running',
				nodes: (graph?.nodes ?? []).map((node) => ({
					id: node.id,
					type: node.type,
				})),
				edges: (graph?.edges ?? []).map((edge) => ({
					fromNodeId: edge.fromNodeId,
					toNodeId: edge.toNodeId,
				})),
			};
		}),
	);

	const newRunId$ = merge(
		deps.runnerStarted$,
		deps.runnerStartNodeStarted$,
	).pipe(
		map((runId): HitlFoldEvent => ({
			type: 'hardReset',
			runId,
		})),
	);

	const settle$ = merge(deps.runnerInterrupted$, deps.runnerDone$).pipe(
		map((): HitlFoldEvent => ({ type: 'hardReset' })),
	);

	return merge(
		input$,
		output$,
		open$,
		resolve$,
		hydrate$,
		newRunId$,
		settle$,
	).pipe(
		scan(foldAwaitingHitl, {
			ids: new Set<string>(),
			foremanHeld: new Set<string>(),
			runId: null,
			live: false,
			lastEvents: null,
			lastFeedRunId: null,
		}),
		map((s) => s.ids),
		startWith(new Set<string>()),
		shareReplay(1),
	);
};
