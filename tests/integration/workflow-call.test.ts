import fs from 'node:fs/promises';
import path from 'node:path';
import {
	NO_PERSON_ANSWER,
	runWorkflowCall,
	type WorkflowCallRequest,
} from '@langflower/server/workflow-call';
import type { WorkflowSavePayload } from '@langflower/shared/types/langflower-workflow.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
	writeWorkflowDocument,
} from './helpers/temp-project.js';
import {
	chatInputNode,
	edge,
	fakeLlmNode,
	finishNode,
	hitlReviewGateNode,
	savePayload,
	scenarioMetadata,
	toolPermissionsFromEnabledIds,
} from './helpers/workflow-scenario-builders.js';

/** Chat Input → agent → Finish, the agent scripted with `turns`. */
const agentToFinish = (
	workflowId: string,
	turns: readonly unknown[],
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

/** Chat Input → agent → review gate → Finish; changes go back to the agent. */
const agentReviewFinish = (): WorkflowSavePayload =>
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

const sessionsDir = (projectDir: string, workflowId: string): string =>
	path.join(projectDir, '.langflower', 'sessions', workflowId);

const exists = (target: string): Promise<boolean> =>
	fs.access(target).then(
		() => true,
		() => false,
	);

describe('workflow call (headless engine behind `langflower run`)', () => {
	let projectDir: string;
	const call = (
		workflowId: string,
		overrides: Partial<WorkflowCallRequest> = {},
	) =>
		runWorkflowCall({
			projectDir,
			workflowId,
			input: { kind: 'task', text: 'Do the task' },
			keepSession: true,
			allowTools: [],
			timeoutMs: 20_000,
			quietMs: 300,
			...overrides,
		});

	beforeAll(async () => {
		projectDir = await createTempProject();
		await writeWorkflowDocument(
			projectDir,
			agentToFinish('call-finish', [{ text: 'final answer' }]),
		);
		await writeWorkflowDocument(
			projectDir,
			agentToFinish('call-no-session', [{ text: 'quiet answer' }]),
		);
		await writeWorkflowDocument(projectDir, agentReviewFinish());
		await writeWorkflowDocument(
			projectDir,
			agentToFinish('call-ask', [
				{
					toolCalls: [
						{
							name: 'ask_user',
							arguments: { question: 'Which file?' },
						},
					],
				},
				{ text: 'decided myself' },
			]),
		);
		const writeTurns = [
			{
				toolCalls: [
					{
						name: 'write',
						arguments: { path: 'out.md', content: 'hello' },
					},
				],
			},
			{ text: 'after write' },
		];
		const askWrite = {
			...toolPermissionsFromEnabledIds(['write']),
			write: 'ask' as const,
		};
		await writeWorkflowDocument(
			projectDir,
			agentToFinish('call-deny', writeTurns, askWrite),
		);
		await writeWorkflowDocument(
			projectDir,
			agentToFinish('call-allow', writeTurns, askWrite),
		);
		await writeWorkflowDocument(
			projectDir,
			savePayload(
				'call-no-finish',
				scenarioMetadata('call-no-finish'),
				[chatInputNode('goal', { x: 0, y: 0 })],
				[],
			),
		);
	});

	afterAll(async () => {
		await removeTempProject(projectDir);
	});

	it('runs the task to Finish and keeps a session', async () => {
		const outcome = await call('call-finish');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('final answer');
		expect(outcome.sessionId).toBeDefined();
		expect(outcome.sessionLabel).toMatch(/ #1$/);
		expect(
			await exists(
				path.join(
					sessionsDir(projectDir, 'call-finish'),
					`${String(outcome.sessionLabel)}.json`,
				),
			),
		).toBe(true);
	}, 30_000);

	it('writes nothing without a session', async () => {
		const outcome = await call('call-no-session', { keepSession: false });

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('quiet answer');
		expect(outcome.sessionId).toBeUndefined();
		expect(await exists(sessionsDir(projectDir, 'call-no-session'))).toBe(
			false,
		);
	}, 30_000);

	it('exits at a waiting review gate and continues it with a reply', async () => {
		const first = await call('call-review');

		expect(first.status).toBe('needs-input');
		expect(first.gates).toEqual([
			expect.objectContaining({
				nodeId: 'review',
				question: 'draft answer',
				replies: expect.arrayContaining([
					expect.objectContaining({
						portId: 'approve',
						kind: 'button',
					}),
					expect.objectContaining({
						portId: 'requestChanges',
						kind: 'textarea',
					}),
				]),
			}),
		]);
		expect(first.sessionId).toBeDefined();

		const second = await call('call-review', {
			input: {
				kind: 'reply',
				sessionId: String(first.sessionId),
				nodeId: 'review',
				portId: 'approve',
			},
		});

		expect(second.status).toBe('finished');
		expect(second.result).toBe('draft answer');
		expect(second.sessionId).toBe(first.sessionId);
	}, 40_000);

	it('answers ask_user for the agent and lists the question', async () => {
		const outcome = await call('call-ask');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('decided myself');
		expect(outcome.asks).toEqual(['Which file?']);
		expect(NO_PERSON_ANSWER).toContain('No person is available');
	}, 30_000);

	it('denies a permission ask unless the tool is allowed', async () => {
		const denied = await call('call-deny');

		expect(denied.status).toBe('finished');
		expect(denied.denied).toEqual([
			expect.objectContaining({ nodeId: 'agent', toolId: 'write' }),
		]);
		expect(await exists(path.join(projectDir, 'out.md'))).toBe(false);

		const allowed = await call('call-allow', { allowTools: ['write'] });

		expect(allowed.status).toBe('finished');
		expect(allowed.denied).toBeUndefined();
		expect(await exists(path.join(projectDir, 'out.md'))).toBe(true);
	}, 40_000);

	it('refuses an unknown workflow, a workflow with no Finish, and a reply without a session', async () => {
		const unknown = await call('nope');
		expect(unknown.status).toBe('refused');
		expect(unknown.result).toContain('call-finish');

		const noFinish = await call('call-no-finish');
		expect(noFinish.status).toBe('refused');
		expect(noFinish.result).toContain('no Finish');

		const replyNoSession = await call('call-finish', {
			keepSession: false,
			input: {
				kind: 'reply',
				sessionId: 'x',
				nodeId: 'review',
				portId: 'approve',
			},
		});
		expect(replyNoSession.status).toBe('refused');
	}, 30_000);
});
