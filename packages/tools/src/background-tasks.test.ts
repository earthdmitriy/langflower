import { describe, expect, it, vi } from 'vitest';
import { createBackgroundTaskRegistry } from './background-tasks.js';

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

describe('createBackgroundTaskRegistry', { timeout: 30_000 }, () => {
	it('returns a fast-finishing task directly and never registers it', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 500 });
		const outcome = await registry.spawn({
			command: nodeCommand(
				"process.stdout.write('out'); process.stderr.write('err'); process.exit(3)",
			),
			cwd: process.cwd(),
		});

		expect(outcome).toMatchObject({
			kind: 'finished',
			exitCode: 3,
			stdout: 'out',
			stderr: 'err',
		});
		expect(outcome.taskId).toMatch(/^bg-\d+$/);
		expect(registry.list()).toEqual([]);
		expect(registry.check(outcome.taskId)).toBeUndefined();
		expect(await registry.kill(outcome.taskId)).toBe('unknown');
	});

	it('registers a long task, captures streams separately, and lists it while running', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 300 });
		const outcome = await registry.spawn({
			command: nodeCommand(
				"process.stdout.write('hello-out'); process.stderr.write('hello-err'); setInterval(() => {}, 1000)",
			),
			cwd: process.cwd(),
		});

		expect(outcome.kind).toBe('running');
		if (outcome.kind !== 'running') {
			return;
		}
		const snapshot = registry.check(outcome.taskId);
		expect(snapshot).toBeDefined();
		expect(snapshot?.status).toBe('running');
		expect(snapshot?.command).toContain('hello-out');
		expect(snapshot?.stdout).toContain('hello-out');
		expect(snapshot?.stderr).toContain('hello-err');
		expect(snapshot?.stdout).not.toContain('hello-err');
		expect(
			registry
				.list()
				.map((task) => ({ id: task.taskId, status: task.status })),
		).toEqual([{ id: outcome.taskId, status: 'running' }]);

		expect(await registry.kill(outcome.taskId)).toBe('killed');
		await vi.waitFor(() => {
			expect(registry.check(outcome.taskId)?.status).toBe('finished');
		});
		expect(registry.check(outcome.taskId)?.killed).toBe(true);
		expect(
			registry.list().filter((task) => task.status === 'running'),
		).toEqual([]);
	});

	it('kill on a finished task reports finished and unknown ids report unknown', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 300 });
		const outcome = await registry.spawn({
			command: nodeCommand('setInterval(() => {}, 1000)'),
			cwd: process.cwd(),
		});
		expect(outcome.kind).toBe('running');

		expect(await registry.kill('bg-does-not-exist')).toBe('unknown');
		expect(await registry.kill(outcome.taskId)).toBe('killed');
		await vi.waitFor(() => {
			expect(registry.check(outcome.taskId)?.status).toBe('finished');
		});
		expect(await registry.kill(outcome.taskId)).toBe('finished');
	});

	it('kill terminates the whole child process tree (not only the shell)', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 500 });
		const outcome = await registry.spawn({
			command: nodeCommand(
				"const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); process.stdout.write('child=' + String(child.pid)); setInterval(() => {}, 1000)",
			),
			cwd: process.cwd(),
		});
		expect(outcome.kind).toBe('running');
		if (outcome.kind !== 'running') {
			return;
		}

		let childPid: number | undefined;
		await vi.waitFor(
			() => {
				const match = /child=(\d+)/.exec(
					registry.check(outcome.taskId)?.stdout ?? '',
				);
				expect(match).not.toBeNull();
				childPid = Number(match?.[1]);
				expect(isAlive(childPid)).toBe(true);
			},
			{ timeout: 4000 },
		);

		expect(await registry.kill(outcome.taskId)).toBe('killed');
		expect(childPid).toBeDefined();
		await vi.waitFor(
			() => {
				expect(isAlive(childPid as number)).toBe(false);
			},
			{ timeout: 5000 },
		);
	});

	it('killAll terminates every running task', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 300 });
		const first = await registry.spawn({
			command: nodeCommand('setInterval(() => {}, 1000)'),
			cwd: process.cwd(),
		});
		const second = await registry.spawn({
			command: nodeCommand('setInterval(() => {}, 1000)'),
			cwd: process.cwd(),
		});
		expect(first.kind).toBe('running');
		expect(second.kind).toBe('running');

		await registry.killAll();

		expect(
			registry.list().filter((task) => task.status === 'running'),
		).toEqual([]);
		expect(registry.check(first.taskId)?.status).toBe('finished');
		expect(registry.check(second.taskId)?.status).toBe('finished');
	});

	it('refuses a multi-line command loudly instead of truncating it', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 100 });

		await expect(
			registry.spawn({
				command: 'echo first\necho second',
				cwd: process.cwd(),
			}),
		).rejects.toThrow(/single-line command/i);
		expect(registry.list()).toEqual([]);
	});
});
