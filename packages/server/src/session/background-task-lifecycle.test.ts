import { resolveWorkflowNodeDefinition } from '@langflower/common-nodes';
import type { WorkflowLoadedPayload } from '@langflower/shared/types/langflower-workflow.js';
import { createBackgroundTaskRegistry } from '@langflower/tools/create-project-harness';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunProgressAccumulator } from '../checkpoint/run-progress-accumulator.js';
import { indexClient } from '../bridge/client-index.js';
import type {
	LangflowerBridge,
	LangflowerClient,
} from '../bridge/langflower-bridge.types.js';
import { wireRunnerHandlers } from '../bridge/wire-runner-handlers.js';
import { wireWorkflowHandlers } from '../bridge/wire-workflow-handlers.js';
import type { ServerContext } from '../server-context.js';
import {
	createWorkflowSession,
	selectWorkflowSession,
} from '../workflow-sessions/workflow-session-actions.js';
import { WorkflowSessionAutosave } from '../workflow-sessions/workflow-session-autosave.js';
import { WorkflowSessionStore } from '../workflow-sessions/workflow-session-store.js';
import { WorkflowService } from '../workflow/workflow.service.js';
import type { ResolveNodeDefinition } from '../workflow/workflow-document.js';
import { LangflowerSession } from './langflower-session.js';

const resolveDefinition: ResolveNodeDefinition = resolveWorkflowNodeDefinition;

const document = (workflowId: string): WorkflowLoadedPayload => ({
	workflowId,
	metadata: {
		name: workflowId,
		createdAt: '2026-10-14T00:00:00.000Z',
		updatedAt: '2026-10-14T00:00:00.000Z',
	},
	graph: {
		viewport: { x: 0, y: 0, scale: 1 },
		nodes: [
			{
				id: 'string-1',
				type: 'common-string',
				params: {},
				inputs: { value: workflowId },
				ui: { position: { x: 0, y: 0 } },
			},
		],
		edges: [],
	},
});

const nodeCommand = (script: string): string =>
	`node -e "${script.replaceAll('"', '\\"')}"`;

const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const runningTaskIds = (session: LangflowerSession): readonly string[] =>
	session.backgroundTasks
		.list()
		.filter((task) => task.status === 'running')
		.map((task) => task.taskId);

/** Spawn a long-lived node process and return its task id and process pid. */
const spawnLongTask = async (
	session: LangflowerSession,
	projectDir: string,
): Promise<{ readonly taskId: string; readonly pid: number }> => {
	const outcome = await session.backgroundTasks.spawn({
		command: nodeCommand(
			"process.stdout.write('pid=' + String(process.pid)); setInterval(() => {}, 1000)",
		),
		cwd: projectDir,
	});
	expect(outcome.kind).toBe('running');
	if (outcome.kind !== 'running') {
		throw new Error('expected a running background task');
	}

	let pid: number | undefined;
	await vi.waitFor(() => {
		const match = /pid=(\d+)/.exec(
			session.backgroundTasks.check(outcome.taskId)?.stdout ?? '',
		);
		expect(match).not.toBeNull();
		pid = Number(match?.[1]);
		expect(isAlive(pid)).toBe(true);
	});

	return { taskId: outcome.taskId, pid: pid as number };
};

const bridgeProxy = (): {
	readonly bridge: LangflowerBridge;
	readonly subject: (name: string) => Subject<unknown>;
} => {
	const subjects = new Map<string, Subject<unknown>>();
	const bridge = new Proxy(
		{},
		{
			get: (_target, property) => {
				if (typeof property !== 'string') {
					return undefined;
				}

				const existing = subjects.get(property);

				if (existing !== undefined) {
					return existing;
				}

				const created = new Subject<unknown>();
				subjects.set(property, created);
				return created;
			},
		},
	) as unknown as LangflowerBridge;

	return {
		bridge,
		subject: (name: string) => {
			const existing = subjects.get(name);
			if (existing !== undefined) {
				return existing;
			}
			const created = new Subject<unknown>();
			subjects.set(name, created);
			return created;
		},
	};
};

describe('background task lifecycle', { timeout: 30_000 }, () => {
	let projectDir: string | undefined;
	let session: LangflowerSession | undefined;

	afterEach(async () => {
		session?.dispose();
		session = undefined;
		if (projectDir !== undefined) {
			await fs.rm(projectDir, { recursive: true, force: true });
			projectDir = undefined;
		}
	});

	it('hard Stop kills every background task process', async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-bg-stop-'));
		session = new LangflowerSession({
			backgroundTasks: createBackgroundTaskRegistry({ waitMs: 120 }),
		});
		const { bridge, subject } = bridgeProxy();
		const client = { id: 'c1' } as unknown as LangflowerClient;
		indexClient(bridge, client);
		const store = new WorkflowSessionStore(projectDir);
		const autosave = new WorkflowSessionAutosave(session, store);
		const progress = {
			clearActive: () => undefined,
		} as RunProgressAccumulator;
		const subscription = wireRunnerHandlers(
			bridge,
			{} as ServerContext,
			session,
			progress,
			store,
			autosave,
			async () => undefined,
		);

		const { pid } = await spawnLongTask(session, projectDir);
		subject('runner.interrupt.requested').next({
			clientId: 'c1',
			payload: 'cancel',
		});

		await vi.waitFor(
			() => {
				expect(runningTaskIds(session as LangflowerSession)).toEqual(
					[],
				);
				expect(isAlive(pid)).toBe(false);
			},
			{ timeout: 6000 },
		);
		subscription.unsubscribe();
	});

	it('switching workflow kills every background task process', async () => {
		projectDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'lf-bg-workflow-'),
		);
		const workflowService = new WorkflowService(
			projectDir,
			resolveDefinition,
		);
		await workflowService.save(document('demo'));
		await workflowService.save(document('other'));
		session = new LangflowerSession({
			backgroundTasks: createBackgroundTaskRegistry({ waitMs: 120 }),
		});
		session.activeWorkflow = document('demo');
		session.activeWorkflowId = 'demo';
		session.savedWorkflowDocument = document('demo');
		session.currentStatus = 'pristine';

		const { bridge, subject } = bridgeProxy();
		const client = { id: 'c1' } as unknown as LangflowerClient;
		indexClient(bridge, client);
		const store = new WorkflowSessionStore(projectDir);
		const autosave = new WorkflowSessionAutosave(session, store);
		const context = {
			projectDir,
			workflowService,
			resolveDefinition,
			langflowerConfigService: {
				setCurrentWorkflowId: async () => undefined,
			},
		} as unknown as ServerContext;
		const subscription = wireWorkflowHandlers(
			bridge,
			context,
			session,
			store,
			autosave,
		);

		const { pid } = await spawnLongTask(session, projectDir);
		subject('workflow.load.requested').next({
			clientId: 'c1',
			payload: { workflowId: 'other' },
		});

		await vi.waitFor(
			() => {
				expect(session?.activeWorkflowId).toBe('other');
				expect(runningTaskIds(session as LangflowerSession)).toEqual(
					[],
				);
				expect(isAlive(pid)).toBe(false);
			},
			{ timeout: 6000 },
		);
		subscription.unsubscribe();
	});

	it('switching workflow session kills every background task process', async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-bg-session-'));
		const workflowService = new WorkflowService(
			projectDir,
			resolveDefinition,
		);
		await workflowService.save(document('demo'));
		const store = new WorkflowSessionStore(projectDir);
		session = new LangflowerSession({
			backgroundTasks: createBackgroundTaskRegistry({ waitMs: 120 }),
		});
		const autosave = new WorkflowSessionAutosave(session, store);
		session.attachWorkflowSessionAutosave(autosave);
		session.activeWorkflow = document('demo');
		session.activeWorkflowId = 'demo';
		session.savedWorkflowDocument = document('demo');
		session.currentStatus = 'pristine';
		const deps = {
			session,
			store,
			workflowService,
			resolveDefinition,
			autosave,
			now: () => new Date(2026, 9, 14, 12, 0, 0),
		};

		const first = await createWorkflowSession(deps);
		expect(first.ok).toBe(true);
		const firstId =
			session.binding.kind === 'workflowSession'
				? session.binding.sessionId
				: '';
		const second = await createWorkflowSession(deps);
		expect(second.ok).toBe(true);
		const secondId =
			session.binding.kind === 'workflowSession'
				? session.binding.sessionId
				: '';
		expect(firstId).not.toBe(secondId);

		const selected = await selectWorkflowSession(deps, firstId);
		expect(selected.ok).toBe(true);
		const { pid } = await spawnLongTask(session, projectDir);
		expect(runningTaskIds(session)).toHaveLength(1);

		const switched = await selectWorkflowSession(deps, secondId);
		expect(switched.ok).toBe(true);
		await vi.waitFor(
			() => {
				expect(runningTaskIds(session as LangflowerSession)).toEqual(
					[],
				);
				expect(isAlive(pid)).toBe(false);
			},
			{ timeout: 6000 },
		);
	});

	it('closing the instance (session dispose) kills every background task process', async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-bg-close-'));
		session = new LangflowerSession({
			backgroundTasks: createBackgroundTaskRegistry({ waitMs: 120 }),
		});
		const { pid } = await spawnLongTask(session, projectDir);
		expect(runningTaskIds(session)).toHaveLength(1);

		session.dispose();
		const disposed = session;
		session = undefined;

		await vi.waitFor(
			() => {
				expect(runningTaskIds(disposed)).toEqual([]);
				expect(isAlive(pid)).toBe(false);
			},
			{ timeout: 6000 },
		);
	});
});
