import type {
	RunId,
	RuntimeNodeStates,
	RuntimeRunnerApi,
	RuntimeSeedPortValue,
} from '@langflower/runtime';
import type { RunnerStartFailedPayload } from '@langflower/shared/types/langflower-config.js';
import type { RunProgressAccumulator } from '../checkpoint/run-progress-accumulator.js';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import {
	prepareInterruptedResume,
	stripInterruptedContinue,
} from './interrupted-run.js';
import { planParkedRecovery } from './parked-recovery.js';
import {
	ensureSessionForRun,
	type WorkflowSessionActionResult,
} from './workflow-session-actions.js';
import type { WorkflowSessionAutosave } from './workflow-session-autosave.js';
import {
	beginSessionFeedRun,
	logWorkflowSessionRestoreFailures,
} from './workflow-session-run.js';
import type { WorkflowSessionStore } from './workflow-session-store.js';

type Seeds = Record<string, ReadonlyArray<RuntimeSeedPortValue>>;

/** What a start did: started, or why not (`refused`: the runner said no). */
type SeededRunResult =
	| { readonly ok: true; readonly runId: RunId }
	| ({ readonly ok: false } & RunnerStartFailedPayload)
	| { readonly ok: false; readonly code: 'refused' };

type BeginSeededRunArgs = {
	readonly resolvedRunId: RunId;
	readonly clientSeeds?: Readonly<Seeds> | undefined;
	readonly start: (
		seeds: Seeds,
		runId: RunId,
		nodeStates?: RuntimeNodeStates,
	) => RunId | false;
	/** Same turn as `start()`, so the start fact precedes port telemetry. */
	readonly announce: (runId: RunId) => void;
};

type PushIntoSessionArgs = Parameters<RuntimeRunnerApi['pushIntoInput']>[0];

export type SessionRunStarterDeps = {
	readonly session: LangflowerSession;
	readonly context: Pick<
		ServerContext,
		'workflowService' | 'resolveDefinition'
	>;
	readonly store: WorkflowSessionStore;
	readonly autosave: WorkflowSessionAutosave;
	readonly progress: RunProgressAccumulator;
	/**
	 * `true`: a run with no session tab opens one first (the UI's Run).
	 * `false`: the run stays unbound and nothing is written.
	 */
	readonly bindSession: boolean;
	/** Run config, MCP servers and one context seed per node. */
	readonly seedLiveContext: (runId: RunId) => Promise<Seeds>;
	/** A session was opened for this run. */
	readonly onSessionBound?: () => Promise<void>;
	/** Opening the session failed. */
	readonly onSessionFailed?: (
		failure: Extract<WorkflowSessionActionResult, { readonly ok: false }>,
	) => void;
};

export type SessionRunStarter = {
	/** A start is in progress or the run is active. */
	readonly isBusy: () => boolean;
	/**
	 * Hold the exclusive start token across `task`, so a second start
	 * cannot dispose the winner's MCP servers or roll back its state.
	 * `task` calls `markStarted` once the runner took the run; otherwise the
	 * status returns to idle when the token is released.
	 */
	readonly hold: <T>(
		task: (markStarted: () => void) => Promise<T>,
	) => Promise<T>;
	/** Open a session when needed, seed contexts, and start. */
	readonly begin: (args: BeginSeededRunArgs) => Promise<SeededRunResult>;
	/**
	 * Push one value into a node input. While idle this first starts the run:
	 * a reply to a gate the restored session shows as waiting recovers that
	 * run (see `planParkedRecovery`); anything else cold-starts the node's
	 * part of the graph. `undefined` result: the run was already active.
	 */
	readonly push: (
		payload: PushIntoSessionArgs,
		announce: (runId: RunId) => void,
	) => Promise<SeededRunResult | undefined>;
};

const mergeSeeds = (...parts: ReadonlyArray<Readonly<Seeds> | undefined>) => {
	const result: Seeds = {};

	for (const part of parts) {
		if (!part) {
			continue;
		}

		for (const [nodeId, seeds] of Object.entries(part)) {
			result[nodeId] = [...(result[nodeId] ?? []), ...seeds];
		}
	}

	return result;
};

/**
 * The one way a run of a {@link LangflowerSession} starts: the UI bridge and
 * a headless workflow call both go through it.
 */
export const createSessionRunStarter = (
	deps: SessionRunStarterDeps,
): SessionRunStarter => {
	const { session, store, autosave, progress } = deps;
	let startHeld = false;

	const isBusy = (): boolean =>
		startHeld || session.runnerStatus === 'running';

	const hold = async <T>(
		task: (markStarted: () => void) => Promise<T>,
	): Promise<T> => {
		startHeld = true;
		let started = false;

		try {
			return await task(() => {
				started = true;
			});
		} finally {
			startHeld = false;
			if (!started) {
				session.runnerStatus = 'idle';
				progress.clearActive();
			}
		}
	};

	const begin = async (
		args: BeginSeededRunArgs,
	): Promise<SeededRunResult> => {
		if (isBusy()) {
			return {
				ok: false,
				code: 'busy',
				message: 'A run is already starting or running.',
			};
		}

		return hold(async (markStarted) => {
			if (deps.bindSession) {
				const wasBound = session.binding.kind === 'workflowSession';
				const ensured = await ensureSessionForRun({
					session,
					store,
					workflowService: deps.context.workflowService,
					resolveDefinition: deps.context.resolveDefinition,
					autosave,
				});

				if (!ensured.ok) {
					deps.onSessionFailed?.(ensured);
					return {
						ok: false,
						code: 'session',
						message: ensured.message,
					};
				}

				if (!wasBound && session.binding.kind === 'workflowSession') {
					await deps.onSessionBound?.();
				}
			}

			session.runnerStatus = 'running';
			const contextSeeds = await deps.seedLiveContext(args.resolvedRunId);
			const initialPayload = mergeSeeds(contextSeeds, args.clientSeeds);
			if (session.activeWorkflow !== null) {
				progress.beginRun(args.resolvedRunId);
			}

			if (autosave.isDirty()) {
				await autosave.flush();
			}

			if (session.binding.kind === 'workflowSession') {
				await beginSessionFeedRun(session, store, args.resolvedRunId);
			}

			const nodeStates =
				session.binding.kind === 'workflowSession'
					? session.headNodeStates
					: undefined;
			const runId = args.start(
				initialPayload,
				args.resolvedRunId,
				nodeStates,
			);
			if (runId === false) {
				return { ok: false, code: 'refused' };
			}

			markStarted();
			session.boundFeedSnapshot = undefined;
			session.runId = runId;
			logWorkflowSessionRestoreFailures(session);
			args.announce(runId);
			return { ok: true, runId };
		});
	};

	const push = async (
		payload: PushIntoSessionArgs,
		announce: (runId: RunId) => void,
	): Promise<SeededRunResult | undefined> => {
		const wasIdle = session.runnerStatus !== 'running';
		let started: SeededRunResult | undefined;

		if (wasIdle) {
			const recovery = planParkedRecovery(
				session,
				deps.context.resolveDefinition,
				String(payload.nodeId),
			);
			const interrupted =
				recovery === undefined
					? prepareInterruptedResume(
							session,
							deps.context.resolveDefinition,
							{
								nodeId: String(payload.nodeId),
								portId: String(payload.portId),
								payload: payload.payload,
							},
						)
					: undefined;
			const resumed = recovery ?? interrupted;
			if (recovery !== undefined) {
				session.runtime.runner.seedEventLog(recovery.events);
				session.feedMarkerRunId = recovery.runId;
				session.feedPersistedEvents = recovery.events.length;
			}
			if (interrupted !== undefined) {
				session.runtime.runner.seedEventLog(interrupted.events);
				session.feedMarkerRunId = interrupted.runId;
				session.feedPersistedEvents = interrupted.events.length;
			}
			const resolvedRunId =
				resumed?.runId ?? (crypto.randomUUID() as RunId);
			started = await begin({
				resolvedRunId,
				...(resumed !== undefined
					? { clientSeeds: resumed.seeds }
					: {}),
				start: (seeds, id, nodeStates) =>
					resumed !== undefined
						? session.runtime.runner.resume({
								runId: id,
								completedNodeIds: [],
								outputSnapshots: {},
								initialPayload: seeds,
								...(nodeStates !== undefined
									? { nodeStates }
									: {}),
							})
						: session.runtime.runner.startNode(
								payload.nodeId,
								seeds,
								id,
								nodeStates === undefined
									? undefined
									: { nodeStates },
							),
				announce,
			});
			if (!started.ok) {
				if (interrupted !== undefined) {
					stripInterruptedContinue(session, String(payload.nodeId));
				}
				return started;
			}
			if (interrupted !== undefined) {
				stripInterruptedContinue(session, String(payload.nodeId));
				if (interrupted.deliver !== undefined) {
					session.runtime.runner.pushIntoInput({
						nodeId: payload.nodeId,
						portId: interrupted.deliver.portId,
						payload: interrupted.deliver.payload,
					});
				}
				return started;
			}
		}

		session.runtime.runner.pushIntoInput(payload);
		return started;
	};

	return { isBusy, hold, begin, push };
};
