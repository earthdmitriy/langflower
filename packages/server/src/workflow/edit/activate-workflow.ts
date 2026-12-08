import {
	resolveWorkflow,
	workflowArgument,
	type WorkflowToolDeps,
} from './edit-workflow.js';

export type ActivateWorkflowPlan =
	| {
			readonly ok: true;
			readonly workflowId: string;
			readonly name: string;
			readonly alreadyOpen: boolean;
	  }
	| { readonly ok: false; readonly text: string };

/**
 * Decide whether an agent's `activate_workflow({ workflow })` can run.
 *
 * Pure checks, no session writes: the workflow arg must be a string id or
 * name (or `"current"` / omitted — `{ create }` is refused; create first with
 * `edit_workflow`); an unbound-dirty outgoing workflow is refused, naming it;
 * the target file must load without repair, so every graph mistake reaches
 * the agent (dropped node/edge ids) while it can still fix them with
 * `edit_workflow` and retry. An already-open target is allowed — the switch
 * stops the run and opens a fresh session from the saved file.
 */
export const planWorkflowActivation = async (
	deps: WorkflowToolDeps,
	argument: unknown,
): Promise<ActivateWorkflowPlan> => {
	const workflow = workflowArgument(argument);
	if (
		typeof workflow === 'object' &&
		workflow !== null &&
		'create' in (workflow as Record<string, unknown>)
	) {
		return {
			ok: false,
			text: 'Nothing changed.\nCreate the workflow first with edit_workflow({ "create": "Name" }), then activate it by id or name.',
		};
	}

	if (typeof workflow !== 'string' && workflow !== undefined) {
		return {
			ok: false,
			text: 'Nothing changed.\n"workflow" must be a workflow id or name, or "current".',
		};
	}

	const resolved = await resolveWorkflow(deps, workflow);

	if (!resolved.ok) {
		return { ok: false, text: `Nothing changed.\n${resolved.message}` };
	}

	const target = resolved.workflow;
	const session = deps.session;

	// Unbound-dirty outgoing edits: refuse instead of saving or discarding
	// them. The agent is still running and can react to the named workflow.
	if (
		session.binding.kind === 'workflow' &&
		session.currentStatus === 'dirty'
	) {
		const outgoingName =
			session.activeWorkflow?.metadata.name ?? 'the open workflow';
		return {
			ok: false,
			text: `Nothing changed.\nSave or discard the edits to "${outgoingName}" before switching workflows.`,
		};
	}

	const workflowId = target.document.workflowId;
	const loaded = await deps.workflowService.load({ workflowId });

	if (!loaded.ok) {
		return {
			ok: false,
			text: `Nothing changed.\nCannot load workflow "${target.document.metadata.name}": ${loaded.message}`,
		};
	}

	if (
		loaded.repaired ||
		loaded.droppedNodeIds.length > 0 ||
		loaded.droppedEdgeIds.length > 0
	) {
		const dropped = [
			...(loaded.droppedNodeIds.length > 0
				? [`nodes: ${loaded.droppedNodeIds.join(', ')}`]
				: []),
			...(loaded.droppedEdgeIds.length > 0
				? [`edges: ${loaded.droppedEdgeIds.join(', ')}`]
				: []),
		].join('; ');
		return {
			ok: false,
			text: `Nothing changed.\nWorkflow "${target.document.metadata.name}" needs repair before activation (${dropped}). Fix with edit_workflow and retry.`,
		};
	}

	return {
		ok: true,
		workflowId,
		name: target.document.metadata.name,
		alreadyOpen: session.activeWorkflow?.workflowId === workflowId,
	};
};
