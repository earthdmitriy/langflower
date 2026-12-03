import type {
	ForemanControl,
	ForemanHandle,
	ForemanTarget,
} from '@langflower/node-sdk/llm';
import {
	concat,
	filter,
	firstValueFrom,
	groupBy,
	interval,
	map,
	merge,
	mergeMap,
	of,
	ReplaySubject,
	scan,
	shareReplay,
	startWith,
	Subject,
	switchMap,
	type Observable,
} from 'rxjs';
import {
	initialObservationState,
	reduceObservation,
	type ObservationAction,
	type ObservationLimits,
	type ObservationState,
} from './observation-fold.js';

export type ForemanRun = {
	readonly handle: ForemanHandle;
	/** Observation turns for the Foreman's session. */
	readonly observations$: Observable<string>;
	readonly readState: () => Promise<ObservationState>;
	readonly sendCommand: (nodeId: string, command: ForemanControl) => void;
	/** The Foreman finished (or failed) its observation turn. */
	readonly endTurn: () => void;
};

/**
 * One Foreman for one run: the handle agents attach to, the observation
 * fold, and the command edge.
 *
 * `attach` and the control tools are the run's edges (callers outside the
 * node's streams), like a ToolHandle's `invoke`: they push into subjects.
 * Attaches are replayed, so the fold sees agents that attached before it
 * subscribed. Commands are not replayed; each agent latches what it gets.
 */
export const createForemanRun = (args: {
	readonly foremanNodeId: string;
	readonly title: string;
	readonly intervalMs: number;
	readonly limits: ObservationLimits;
}): ForemanRun => {
	const attached$ = new ReplaySubject<ForemanTarget>();
	const commands$ = new Subject<{
		readonly nodeId: string;
		readonly command: ForemanControl;
	}>();
	/** Facts from this run's own edges: commands sent, turns ended. */
	const own$ = new Subject<ObservationAction>();
	const initial = initialObservationState(args.foremanNodeId, args.limits);

	const handle: ForemanHandle = {
		foremanNodeId: args.foremanNodeId,
		title: args.title,
		attach: (target) => {
			attached$.next(target);
			return commands$.pipe(
				filter((entry) => entry.nodeId === target.nodeId),
				map((entry) => entry.command),
			);
		},
	};

	// A re-attach for the same agent replaces its activity stream.
	const fromTargets$ = attached$.pipe(
		groupBy((target) => target.nodeId),
		mergeMap((group) =>
			group.pipe(
				switchMap((target) =>
					concat(
						of<ObservationAction>({
							kind: 'attached',
							nodeId: target.nodeId,
							title: target.title,
						}),
						target.activity$.pipe(
							map((activity): ObservationAction => ({
								kind: 'activity',
								nodeId: target.nodeId,
								activity,
							})),
						),
					),
				),
			),
		),
	);

	const state$ = merge(
		fromTargets$,
		interval(args.intervalMs).pipe(
			map((): ObservationAction => ({ kind: 'tick' })),
		),
		own$,
	).pipe(
		scan(reduceObservation, initial),
		startWith(initial),
		// `refCount`: released the moment the run ends. A held subscription
		// would keep each agent's last answer cached and deliver it again on
		// the next Start, and keep the interval ticking.
		shareReplay({ bufferSize: 1, refCount: true }),
	);

	return {
		handle,
		observations$: state$.pipe(
			map((state) => state.outbox),
			filter((outbox): outbox is string => outbox !== undefined),
		),
		readState: () => firstValueFrom(state$),
		sendCommand: (nodeId, command) => {
			commands$.next({ nodeId, command });
			own$.next({
				kind: 'commandSent',
				nodeId,
				command: command.kind,
			});
		},
		endTurn: () => {
			own$.next({ kind: 'turnEnded' });
		},
	};
};
