import { rememberOpenWorkflow } from '@langflower/shared/instance-files.js';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import { resetSessionExecutionFeed } from '../session/reset-session-execution-feed.js';
import { loadWorkflowIntoSession } from '../workflow/load-workflow-into-session.js';
import {
	createWorkflowSession,
	leaveWorkflowSession,
	type WorkflowSessionActionDeps,
} from '../workflow-sessions/workflow-session-actions.js';
import { readWorkflowSessionSnapshots } from '../workflow-sessions/workflow-session-snapshots.js';
import { bridgeEmit } from './bridge-outbound.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';

export type ActivateWorkflowSwitchDeps = {
	readonly bridge: LangflowerBridge;
	readonly session: LangflowerSession;
	readonly context: Pick<
		ServerContext,
		| 'workflowService'
		| 'resolveDefinition'
		| 'langflowerConfigService'
		| 'projectDir'
		| 'instanceId'
	>;
	readonly sessionDeps: WorkflowSessionActionDeps;
	/** Stop a running (or parked HITL) run — same body as the interrupt handler. */
	readonly stopRun: () => Promise<void>;
};

/**
 * The agent's `activate_workflow` switch, server-side mirror of the topbar
 * stop-then-load path (`settle-parked-run.ts` + browser workflow load).
 * Runs AFTER the tool result returned to the agent (scheduled with
 * `setTimeout(…, 0)` from the RPC case — awaiting the settle of its own run
 * inside the handler would deadlock).
 *
 * Sequence: stop the run → leave the bound session (flush autosave, reload
 * the outgoing saved file) → load the target into the session → create a
 * FRESH session from the saved file → remember it as current → broadcast
 * every slice to all tabs in `syncAfterWorkflowMutation` order. There is no
 * browser requester on this path, so load failures / repairs broadcast
 * instead of unicasting (see BRIDGE.md).
 */
export const runWorkflowActivationSwitch = async (
	deps: ActivateWorkflowSwitchDeps,
	workflowId: string,
): Promise<void> => {
	const { bridge, session, context, sessionDeps } = deps;

	// 1. Stop the run (only when one runs; parked HITL counts as running).
	if (session.runnerStatus === 'running') {
		await deps.stopRun();
	}

	// Switching workflow kills every background task (no orphans).
	await session.killBackgroundTasks();

	// 2. Leave the bound session: flushes autosave, unbinds, reloads the
	// outgoing saved file. Never saves or discards unbound edits — the plan
	// refused those before this ran.
	const left = await leaveWorkflowSession(sessionDeps);

	if (!left.ok) {
		bridgeEmit(bridge, 'workflowSession.action.failed', {
			code: left.code,
			message: left.message,
		});
		return;
	}

	// 3. Load the target workflow into the session.
	const loaded = await loadWorkflowIntoSession(
		session,
		context.workflowService,
		workflowId,
		context.resolveDefinition,
	);

	if (!loaded.ok) {
		bridgeEmit(bridge, 'workflow.load.failed', {
			workflowId,
			code: loaded.code,
			message: loaded.message,
		});
		await syncAllTabs(deps);
		return;
	}

	session.savedWorkflowDocument = session.activeWorkflow;
	await rememberOpenWorkflow(
		context.projectDir,
		context.instanceId,
		workflowId,
	);

	// Safety net: the plan precheck should have refused repair-needed files.
	if (loaded.repaired) {
		bridgeEmit(bridge, 'workflow.load.repaired', {
			workflowId,
			droppedNodeIds: loaded.droppedNodeIds,
			droppedEdgeIds: loaded.droppedEdgeIds,
			message: `Loaded with ${loaded.droppedNodeIds.length} node(s) / ${loaded.droppedEdgeIds.length} edge(s) removed (invalid). Save to keep.`,
		});
	}

	// 4. Fresh session from the saved file (never binds an existing one).
	const created = await createWorkflowSession(sessionDeps);

	if (!created.ok) {
		bridgeEmit(bridge, 'workflowSession.action.failed', {
			code: created.code,
			message: created.message,
		});
		await syncAllTabs(deps);
		return;
	}

	// 5. Remember the open workflow for the next server start.
	await context.langflowerConfigService.setCurrentWorkflowId(workflowId);

	// 6. Every tab follows, in syncAfterWorkflowMutation order.
	await syncAllTabs(deps);
};

const syncAllTabs = async (deps: ActivateWorkflowSwitchDeps): Promise<void> => {
	const { bridge, session, context, sessionDeps } = deps;

	resetSessionExecutionFeed(session);

	const hadSelection = session.selectedNodeId !== null;
	session.selectedNodeId = null;
	if (hadSelection) {
		bridgeEmit(bridge, 'editor.nodeSelected', { node: null });
	}

	bridgeEmit(bridge, 'workflow.current.snapshot', {
		activeWorkflow: session.activeWorkflow,
		currentStatus: { status: session.currentStatus },
	});

	const snapshots = await readWorkflowSessionSnapshots(
		session,
		sessionDeps.store,
	);
	bridgeEmit(bridge, 'workflowSession.list.snapshot', snapshots.list);
	bridgeEmit(bridge, 'workflowSession.current.snapshot', snapshots.current);

	// Catalog refresh: tabs see files the agent wrote without reconnecting.
	bridgeEmit(bridge, 'workflow.list.snapshot', {
		workflows: [...(await context.workflowService.list())],
	});
	bridgeEmit(bridge, 'executionFeed.snapshot', session.buildExecutionFeed());
};
