import {
	isPortTelemetry,
	isRuntimeDone,
	type RuntimeRunnerEvent,
} from '@langflower/runtime';
import { Subscription } from 'rxjs';
import { resolveCheckpointBoundary } from '../checkpoint/resolve-checkpoint-boundary.js';
import { RunProgressAccumulator } from '../checkpoint/run-progress-accumulator.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import type { ResolveNodeDefinition } from '../workflow/workflow-document.js';
import { WorkflowSessionAutosave } from './workflow-session-autosave.js';
import {
	appendWorkflowSessionPoint,
	applyWorkflowSessionNodeState,
	createWorkflowSessionHeadFlush,
	isNonStreamingPortEvent,
} from './workflow-session-run.js';
import type { WorkflowSessionStore } from './workflow-session-store.js';

export type SessionRunRecorderDeps = {
	readonly session: LangflowerSession;
	readonly store: WorkflowSessionStore;
	readonly resolveDefinition: ResolveNodeDefinition;
	/** A point was appended to the bound session file. */
	readonly onPointAppended?: () => Promise<void>;
};

export type SessionRunRecorder = {
	readonly progress: RunProgressAccumulator;
	readonly autosave: WorkflowSessionAutosave;
	/** Write the session head now (stop, switch, close). */
	readonly flushHead: () => Promise<void>;
	/** Record one runner event: point boundary, then head flush schedule. */
	readonly record: (event: RuntimeRunnerEvent) => void;
	/** Stop recording and wait for every write in flight. */
	readonly close: () => Promise<void>;
};

/**
 * What a run of a {@link LangflowerSession} writes to its bound session:
 * node state into the head, a point at each checkpoint boundary, and a
 * debounced head flush. Nothing is written while no session is bound.
 * The UI bridge and a headless workflow call both record through it.
 */
export const attachSessionRunRecorder = (
	deps: SessionRunRecorderDeps,
): SessionRunRecorder => {
	const { session, store, resolveDefinition } = deps;
	const progress = new RunProgressAccumulator();
	const autosave = new WorkflowSessionAutosave(session, store);
	session.attachWorkflowSessionAutosave(autosave);
	const headFlush = createWorkflowSessionHeadFlush(session, store, autosave);
	const pendingPointWrites = new Set<Promise<void>>();
	const subscription = new Subscription();

	subscription.add(
		session.runtime.runner.nodeState$.subscribe((event) => {
			applyWorkflowSessionNodeState(session, event);
		}),
	);

	const appendPoint = (
		event: RuntimeRunnerEvent,
	): Promise<void> | undefined => {
		const [, nodeId, portId] = isPortTelemetry(event) ? event : [];
		const boundary =
			isPortTelemetry(event) &&
			event[0] === 'out' &&
			typeof portId === 'string' &&
			session.activeWorkflow !== null
				? resolveCheckpointBoundary(
						session.activeWorkflow,
						String(nodeId),
						portId,
						resolveDefinition,
					)
				: undefined;

		const shouldAppend = progress.observe(
			event,
			boundary === undefined
				? undefined
				: boundary.label !== undefined
					? { label: boundary.label }
					: {},
		);

		const captured = shouldAppend ? progress.snapshot() : undefined;
		const pointWrite =
			captured === undefined
				? undefined
				: appendWorkflowSessionPoint(session, store, captured)
						.then(async (result) => {
							if (result.ok && result.appended) {
								await deps.onPointAppended?.();
							}
						})
						.catch((error: unknown) => {
							const message =
								error instanceof Error
									? error.message
									: String(error);
							process.stderr.write(
								`Langflower workflow session failed: code=WRITE_FAILED ${message}\n`,
							);
						});

		if (isRuntimeDone(event)) {
			progress.clearActive();
		}

		return pointWrite;
	};

	const record = (event: RuntimeRunnerEvent): void => {
		const pointWrite = appendPoint(event);

		if (pointWrite !== undefined) {
			pendingPointWrites.add(pointWrite);
			void pointWrite.finally(() => {
				pendingPointWrites.delete(pointWrite);
			});
		}

		if (isNonStreamingPortEvent(event)) {
			headFlush.schedule();
		}
	};

	const close = async (): Promise<void> => {
		subscription.unsubscribe();
		await headFlush.flushNow();
		await Promise.all(pendingPointWrites);
		await autosave.flush();
	};

	return {
		progress,
		autosave,
		flushHead: headFlush.flushNow,
		record,
		close,
	};
};
