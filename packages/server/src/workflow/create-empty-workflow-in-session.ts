import type { WorkflowLoadedPayload } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import { activateWorkflowInSession } from './activate-workflow-in-session.js';
import { allocateWorkflowId } from './workflow-id.js';
import {
	DEFAULT_WORKFLOW_VIEWPORT,
	type ResolveNodeDefinition,
} from './workflow-document.js';
import type { WorkflowService } from './workflow.service.js';

export const createEmptyWorkflowInSession = async (
	session: LangflowerSession,
	workflowService: WorkflowService,
	resolveDefinition: ResolveNodeDefinition,
): Promise<boolean> => {
	if (session.isGraphLocked()) {
		return false;
	}

	const catalog = await workflowService.list();
	const workflowId = allocateWorkflowId(
		'untitled',
		catalog.map((entry) => entry.workflowId),
	);
	const now = new Date().toISOString();

	const document: WorkflowLoadedPayload = {
		workflowId,
		metadata: {
			name: 'Untitled',
			createdAt: now,
			updatedAt: now,
		},
		graph: {
			viewport: DEFAULT_WORKFLOW_VIEWPORT,
			nodes: [],
			edges: [],
		},
	};

	const activated = activateWorkflowInSession(
		session,
		document,
		{ dirty: true },
		resolveDefinition,
	);

	if (!activated.ok) {
		return false;
	}

	session.pendingPreviousId = undefined;

	return true;
};
