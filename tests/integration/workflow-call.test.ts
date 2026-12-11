import fs from 'node:fs/promises';
import path from 'node:path';
import {
	NO_PERSON_ANSWER,
	runWorkflowCall,
	type WorkflowCallRequest,
} from '@langflower/server/workflow-call';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
	writeWorkflowDocument,
} from './helpers/temp-project.js';
import { toolLogText } from './helpers/tool-log-text.js';
import {
	agentChatLoop,
	agentParent,
	agentReviewFinish,
	agentToFinish,
	retryingAgent,
	slowChild,
	wireParent,
} from './helpers/scenarios/workflow-call.js';
import {
	chatInputNode,
	savePayload,
	scenarioMetadata,
	toolPermissionsFromEnabledIds,
} from './helpers/workflow-scenario-builders.js';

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
			agentToFinish('call-suspend', [
				{ error: 'Cannot compact history: scripted failure' },
			]),
		);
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
		const glitch = { error: 'opaque glitch' };
		const recovery = { retryBaseDelayMs: 1, maxTransientRetries: 12 };
		await writeWorkflowDocument(projectDir, slowChild());
		await writeWorkflowDocument(
			projectDir,
			retryingAgent(
				'call-retry-streak',
				Array.from({ length: 9 }, () => glitch),
				recovery,
			),
		);
		await writeWorkflowDocument(
			projectDir,
			retryingAgent(
				'call-retry-tool',
				[
					// Three failures stay inside the stall window. The read
					// must clear the streak: two more failures after it would
					// otherwise be the notice that crosses stallMs.
					...Array.from({ length: 3 }, () => glitch),
					{
						toolCalls: [
							{
								name: 'read',
								arguments: { path: 'README.md' },
							},
						],
					},
					...Array.from({ length: 2 }, () => glitch),
					{ text: 'recovered after tool' },
				],
				recovery,
				{ read: 'allow' },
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

	it('fails when an agent pauses for Steer or Resume, since no one can give them', async () => {
		const startedAt = Date.now();
		const outcome = await call('call-suspend');

		expect(outcome.status).toBe('failed');
		expect(outcome.result).toMatch(
			/^agent: ⚠ .*Cannot compact history: scripted failure.*Paused for Steer or Resume\.$/,
		);
		expect(Date.now() - startedAt).toBeLessThan(10_000);
	}, 30_000);

	it('stalls a silent child instead of waiting out its work', async () => {
		const startedAt = Date.now();
		const outcome = await call('slow-child', { stallMs: 300 });

		expect(outcome.status).toBe('stalled');
		expect(outcome.result).toBe('No progress from the called workflow.');
		expect(Date.now() - startedAt).toBeLessThan(2_000);
	}, 15_000);

	it('stalls a retry streak that outlasts the window with no tool or answer', async () => {
		const outcome = await call('call-retry-streak', { stallMs: 50 });

		expect(outcome.status).toBe('stalled');
		expect(outcome.result).toMatch(/opaque glitch/);
		expect(outcome.result).not.toMatch(/No progress/);
		expect(outcome.result).not.toMatch(/Paused for Steer/);
	}, 15_000);

	it('keeps going when a completed tool resets the retry streak', async () => {
		const outcome = await call('call-retry-tool', { stallMs: 50 });

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('recovered after tool');
	}, 15_000);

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

describe('workflow call node (tool face)', () => {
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
	const sessionFiles = async (workflowId: string): Promise<string[]> =>
		fs
			.readdir(sessionsDir(projectDir, workflowId))
			.then((files) => files.filter((file) => file.endsWith('.json')))
			.catch(() => []);
	/** The results of `tool` an agent read, from its session feed. */
	const toolResults = async (
		workflowId: string,
		sessionLabel: string,
		tool = 'child',
	): Promise<string[]> => {
		const feed = await fs.readFile(
			path.join(
				sessionsDir(projectDir, workflowId),
				`${sessionLabel}.feed.jsonl`,
			),
			'utf8',
		);
		return feed
			.split('\n')
			.filter((line) => line.startsWith('['))
			.map((line): unknown => JSON.parse(line))
			.flatMap((frame) =>
				Array.isArray(frame) &&
				frame[2] === 'toolLog' &&
				typeof frame[3] === 'object' &&
				frame[3] !== null &&
				'value' in frame[3]
					? [toolLogText(frame[3].value)]
					: [],
			)
			.filter((text) => text.startsWith(`← ${tool}: `))
			.map((text) => text.slice(`← ${tool}: `.length));
	};

	beforeAll(async () => {
		projectDir = await createTempProject();
		await writeWorkflowDocument(
			projectDir,
			agentToFinish('child', [{ text: 'child answer' }]),
		);
		await writeWorkflowDocument(projectDir, agentReviewFinish());
		await writeWorkflowDocument(projectDir, slowChild());
		await writeWorkflowDocument(projectDir, agentParent('parent', 'child'));
		await writeWorkflowDocument(
			projectDir,
			agentToFinish('call-suspend', [
				{ error: 'Cannot compact history: scripted failure' },
			]),
		);
		await writeWorkflowDocument(
			projectDir,
			agentParent('suspend-parent', 'call-suspend'),
		);
		await writeWorkflowDocument(projectDir, agentParent('self', 'self'));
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
				{ text: 'child used the answer' },
			]),
		);
		await writeWorkflowDocument(
			projectDir,
			agentParent('gate-parent', 'call-review'),
		);
		await writeWorkflowDocument(
			projectDir,
			agentParent('ask-parent', 'call-ask', [
				{ task: 'Do the child task' },
				{ call: 'call-1', node: 'agent', answer: 'notes.md' },
				{ call: 'call-1', node: 'agent', answer: 'again' },
			]),
		);
		await writeWorkflowDocument(
			projectDir,
			agentParent('slow-parent', 'slow-child'),
		);
	});

	afterAll(async () => {
		await removeTempProject(projectDir);
	});

	it('tells the parent to start a fresh task when the child pauses for Steer', async () => {
		const outcome = await call('suspend-parent');

		expect(outcome.status).toBe('finished');
		const [text] = await toolResults(
			'suspend-parent',
			String(outcome.sessionLabel),
		);
		expect(text).toMatch(/Cannot compact history: scripted failure/);
		expect(text).toMatch(/Call again with a new task/);
		expect(text).not.toMatch(/paused for Steer/i);
	}, 30_000);

	it('returns the called workflow’s Finish value and keeps its session', async () => {
		const outcome = await call('parent');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('parent done');
		expect(
			await toolResults('parent', String(outcome.sessionLabel)),
		).toEqual(['child answer']);
		expect(await sessionFiles('child')).toHaveLength(1);
	}, 30_000);

	it('refuses a workflow that calls itself', async () => {
		const outcome = await call('self');

		expect(outcome.status).toBe('finished');
		expect(await toolResults('self', String(outcome.sessionLabel))).toEqual(
			['Error: self → self calls itself.'],
		);
	}, 30_000);

	it('approves a review gate inside and returns the Finish value', async () => {
		const outcome = await call('gate-parent');

		expect(outcome.status).toBe('finished');
		expect(
			await toolResults('gate-parent', String(outcome.sessionLabel)),
		).toEqual([
			'draft answer\n\nReview gate Review was approved automatically (a called workflow has no person for it).',
		]);
	}, 40_000);

	it('passes an inner ask_user to the agent and its answer back', async () => {
		const outcome = await call('ask-parent');

		expect(outcome.status).toBe('finished');
		const [held, finished, late] = await toolResults(
			'ask-parent',
			String(outcome.sessionLabel),
		);
		expect(held).toContain('Agent agent asks: Which file?');
		expect(held).toContain(
			'- { "call": "call-1", "node": "agent", "answer": "<your answer>" }',
		);
		expect(finished).toBe('child used the answer');
		// The call ended, so it can no longer be continued.
		expect(late).toBe(
			'Error: no call "call-1" waits for an answer. Waiting: (none).',
		);
		const [childSession] = await sessionFiles('call-ask');
		expect(
			await toolResults(
				'call-ask',
				String(childSession).replace(/\.json$/, ''),
				'ask_user',
			),
		).toEqual(['notes.md']);
	}, 40_000);

	it('stops the inner run when the caller stops', async () => {
		const stop = new AbortController();
		const pending = call('slow-parent', { signal: stop.signal });
		await expect
			.poll(() => sessionFiles('slow-child'), { timeout: 10_000 })
			.toHaveLength(1);
		const stoppedAt = Date.now();
		stop.abort();
		const outcome = await pending;

		expect(outcome.status).toBe('stopped');
		// Well before the child's 5 s delay would have ended.
		expect(Date.now() - stoppedAt).toBeLessThan(3000);
	}, 30_000);
});

describe('workflow call node (wire face)', () => {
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
			agentToFinish('child', [{ text: 'child answer' }]),
		);
		await writeWorkflowDocument(projectDir, agentReviewFinish());
		await writeWorkflowDocument(projectDir, slowChild());
		await writeWorkflowDocument(
			projectDir,
			wireParent('result-parent', 'child', 'result'),
		);
		await writeWorkflowDocument(
			projectDir,
			wireParent('finish-parent', 'child', 'finish'),
		);
		await writeWorkflowDocument(
			projectDir,
			wireParent('gate-parent', 'call-review', 'result'),
		);
		await writeWorkflowDocument(projectDir, agentChatLoop());
		await writeWorkflowDocument(
			projectDir,
			wireParent('chat-parent', 'call-chat', 'error'),
		);
		await writeWorkflowDocument(
			projectDir,
			wireParent('slow-parent', 'slow-child', 'result'),
		);
	});

	afterAll(async () => {
		await removeTempProject(projectDir);
	});

	it('puts the called workflow’s Finish value on `result`', async () => {
		const outcome = await call('result-parent');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('child answer');
	}, 30_000);

	it('names the Finish that fired on `finish`', async () => {
		const outcome = await call('finish-parent');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('Finish');
		expect(outcome.finish).toMatchObject({
			nodeId: 'done',
			label: 'Finish',
		});
	}, 30_000);

	it('approves a review gate inside and puts the Finish value on `result`', async () => {
		const outcome = await call('gate-parent');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('draft answer');
	}, 30_000);

	it('fails a call whose gate has no Approve, on `error`', async () => {
		const outcome = await call('chat-parent');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe(
			'Error: workflow call-chat failed: Chat Loop needs a person to reply, and a called workflow has none. Only gates with an Approve button are approved for it.',
		);
	}, 30_000);

	it('stops the inner run when the caller stops', async () => {
		const stop = new AbortController();
		const pending = call('slow-parent', { signal: stop.signal });
		await expect
			.poll(
				() =>
					fs
						.readdir(sessionsDir(projectDir, 'slow-child'))
						.then((files) =>
							files.filter((file) => file.endsWith('.json')),
						)
						.catch(() => []),
				{ timeout: 10_000 },
			)
			.toHaveLength(1);
		const stoppedAt = Date.now();
		stop.abort();
		const outcome = await pending;

		expect(outcome.status).toBe('stopped');
		expect(Date.now() - stoppedAt).toBeLessThan(3000);
	}, 30_000);
});
