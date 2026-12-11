import type { WorkflowSavePayload } from '@langflower/shared/types/langflower-workflow.js';
import {
	chatInputNode,
	chatLoopNode,
	delayNode,
	edge,
	fakeLlmNode,
	finishNode,
	hitlReviewGateNode,
	savePayload,
	scenarioMetadata,
} from '../workflow-scenario-builders.js';

/** Chat Input → agent → Finish, the agent scripted with `turns`. */
export const agentToFinish = (
	workflowId: string,
	turns: readonly unknown[],
	toolPermissions?: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>,
	tokenDelayMs = 0,
): WorkflowSavePayload =>
	savePayload(
		workflowId,
		scenarioMetadata(workflowId),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			fakeLlmNode(
				'agent',
				{ x: 280, y: 0 },
				{
					tokenDelayMs,
					rolePreset: 'custom',
					maxIterations: 4,
					scriptedToolTurns: turns,
					...(toolPermissions !== undefined
						? { toolPermissions }
						: {}),
				},
			),
			finishNode('done', { x: 560, y: 0 }),
		],
		[
			edge('e-goal', 'goal', 'text', 'agent', 'userPrompt'),
			edge('e-done', 'agent', 'response', 'done', 'value'),
		],
	);

/**
 * Chat Input → agent → Finish. Recovery timing is set so a retry streak can
 * outlast a short stall window without a silent gap that long.
 */
export const retryingAgent = (
	workflowId: string,
	turns: readonly unknown[],
	recovery: {
		readonly retryBaseDelayMs: number;
		readonly maxTransientRetries: number;
	},
	toolPermissions?: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>,
): WorkflowSavePayload =>
	savePayload(
		workflowId,
		scenarioMetadata(workflowId),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			fakeLlmNode(
				'agent',
				{ x: 280, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					maxIterations: 24,
					scriptedToolTurns: turns,
					retryBaseDelayMs: recovery.retryBaseDelayMs,
					maxTransientRetries: recovery.maxTransientRetries,
					...(toolPermissions !== undefined
						? { toolPermissions }
						: {}),
				},
			),
			finishNode('done', { x: 560, y: 0 }),
		],
		[
			edge('e-goal', 'goal', 'text', 'agent', 'userPrompt'),
			edge('e-done', 'agent', 'response', 'done', 'value'),
		],
	);

/** Chat Input → agent → review gate → Finish; changes go back to the agent. */
export const agentReviewFinish = (): WorkflowSavePayload =>
	savePayload(
		'call-review',
		scenarioMetadata('call-review'),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			fakeLlmNode(
				'agent',
				{ x: 280, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					maxFeedbackTurns: 2,
					scriptedToolTurns: [{ text: 'draft answer' }],
				},
			),
			hitlReviewGateNode('review', { x: 560, y: 0 }),
			finishNode('done', { x: 840, y: 0 }),
		],
		[
			edge('e-goal', 'goal', 'text', 'agent', 'userPrompt'),
			edge('e-review', 'agent', 'response', 'review', 'result'),
			edge('e-feedback', 'review', 'feedback', 'agent', 'feedback'),
			edge('e-done', 'review', 'response', 'done', 'value'),
		],
	);

/** Chat Input → agent ⇄ Chat Loop → Finish: a gate with no Approve. */
export const agentChatLoop = (): WorkflowSavePayload =>
	savePayload(
		'call-chat',
		scenarioMetadata('call-chat'),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			fakeLlmNode(
				'agent',
				{ x: 280, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					scriptedToolTurns: [{ text: 'hello' }],
				},
			),
			chatLoopNode('chat', { x: 560, y: 0 }),
			finishNode('done', { x: 840, y: 0 }),
		],
		[
			edge('e-goal', 'goal', 'text', 'agent', 'userPrompt'),
			edge('e-chat', 'agent', 'response', 'chat', 'result'),
			edge('e-feedback', 'chat', 'feedback', 'agent', 'feedback'),
			edge('e-done', 'chat', 'text', 'done', 'value'),
		],
	);

/** A `common-workflow-call` handle named `child`. */
const workflowCallNode = (id: string, workflowId: string) => ({
	id,
	type: 'common-workflow-call',
	params: {},
	inputs: { workflowId, name: 'child' },
	ui: { position: { x: 280, y: 200 }, label: 'Workflow call' },
});

/**
 * An agent that calls `childId` through a handle with each of `calls` in
 * turn (one tool call per turn), then answers `parent done`.
 */
export const agentParent = (
	workflowId: string,
	childId: string,
	calls: readonly Readonly<Record<string, string>>[] = [
		{ task: 'Do the child task' },
	],
): WorkflowSavePayload =>
	savePayload(
		workflowId,
		scenarioMetadata(workflowId),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			fakeLlmNode(
				'agent',
				{ x: 280, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					maxIterations: calls.length + 3,
					scriptedToolTurns: [
						...calls.map((args) => ({
							toolCalls: [{ name: 'child', arguments: args }],
						})),
						{ text: 'parent done' },
					],
				},
			),
			workflowCallNode('handle', childId),
			finishNode('done', { x: 560, y: 0 }),
		],
		[
			edge('e-goal', 'goal', 'text', 'agent', 'userPrompt'),
			edge('e-tool', 'handle', 'tool', 'agent', 'tools'),
			edge('e-done', 'agent', 'response', 'done', 'value'),
		],
	);

/**
 * Chat Input → Workflow call `task` (wire face); `port` of the call goes to
 * Finish.
 */
export const wireParent = (
	workflowId: string,
	childId: string,
	port: 'result' | 'finish' | 'error',
): WorkflowSavePayload =>
	savePayload(
		workflowId,
		scenarioMetadata(workflowId),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			workflowCallNode('call', childId),
			finishNode('done', { x: 560, y: 0 }),
		],
		[
			edge('e-goal', 'goal', 'message', 'call', 'task'),
			edge('e-done', 'call', port, 'done', 'value'),
		],
	);

/** Chat Input → Delay (5 s) → Finish: a child slow enough to stop. */
export const slowChild = (): WorkflowSavePayload =>
	savePayload(
		'slow-child',
		scenarioMetadata('slow-child'),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			delayNode('wait', 5000, { x: 280, y: 0 }),
			finishNode('done', { x: 560, y: 0 }),
		],
		[
			edge('e-goal', 'goal', 'text', 'wait', 'value'),
			edge('e-done', 'wait', 'value', 'done', 'value'),
		],
	);

/** Registered pair for the WS bridge test: an agent calls a child workflow. */
export const workflowCallChildWorkflow = (): WorkflowSavePayload =>
	agentToFinish('workflow-call-child', [{ text: 'child answer' }]);

export const workflowCallParentWorkflow = (): WorkflowSavePayload =>
	agentParent('workflow-call-parent', 'workflow-call-child');
