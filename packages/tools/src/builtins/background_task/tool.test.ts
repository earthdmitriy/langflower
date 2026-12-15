import { describe, expect, it, vi } from 'vitest';
import {
	createBackgroundTaskRegistry,
	createProjectHarness,
	type BackgroundTaskRegistry,
} from '../../create-project-harness.js';
import { isToolAlwaysDenied } from '../../permission.js';
import { BACKGROUND_TASK_MODES, backgroundTaskTool } from './tool.js';

const nodeCommand = (script: string): string =>
	`node -e "${script.replaceAll('"', '\\"')}"`;

const allowTask: Readonly<Record<string, unknown>> = {
	background_task: { '*': 'allow' },
};

const harnessWith = (
	backgroundTasks: BackgroundTaskRegistry,
	permission: Readonly<Record<string, unknown>> = allowTask,
) =>
	createProjectHarness({
		projectRoot: process.cwd(),
		backgroundTasks,
		permission: permission as never,
	});

describe('background_task tool schema', () => {
	it('declares required mode enum and per-mode arguments', () => {
		const schema = backgroundTaskTool.registration.inputSchema as {
			readonly type: string;
			readonly required: readonly string[];
			readonly additionalProperties: boolean;
			readonly properties: Readonly<
				Record<string, Record<string, unknown>>
			>;
		};

		expect(backgroundTaskTool.id).toBe('background_task');
		expect(backgroundTaskTool.registration.toolId).toBe('background_task');
		expect(schema.type).toBe('object');
		expect(schema.required).toEqual(['mode']);
		expect(schema.additionalProperties).toBe(false);
		expect(schema.properties.mode?.enum).toEqual([
			...BACKGROUND_TASK_MODES,
		]);
		expect(schema.properties.mode?.enum).toEqual([
			'spawn',
			'check',
			'list',
			'kill',
		]);
		expect(schema.properties.command?.type).toBe('string');
		expect(schema.properties.task_id?.type).toBe('string');
		expect(schema.properties.clamp?.type).toBe('integer');
		expect(schema.properties.clamp?.default).toBe(5000);
	});
});

describe('background_task builtin', { timeout: 30_000 }, () => {
	it('is default-deny and allow via the permission table does not loosen bash', async () => {
		expect(isToolAlwaysDenied(undefined, 'background_task')).toBe(true);

		const registry = createBackgroundTaskRegistry({ waitMs: 50 });
		const defaultHarness = createProjectHarness({
			projectRoot: process.cwd(),
			backgroundTasks: registry,
		});
		const denied = await defaultHarness.invoke({
			toolId: 'background_task',
			args: { mode: 'list' },
		});
		expect(denied.ok).toBe(false);
		expect(denied.text).toMatch(/Permission denied/i);

		const allowed = harnessWith(registry, {
			background_task: { '*': 'allow' },
			bash: 'deny',
		});
		const listed = await allowed.invoke({
			toolId: 'background_task',
			args: { mode: 'list' },
		});
		expect(listed).toEqual({
			ok: true,
			text: 'No running background tasks.',
		});

		const bash = await allowed.invoke({
			toolId: 'bash',
			args: { command: 'echo hi' },
		});
		expect(bash.ok).toBe(false);
		expect(bash.text).toMatch(/Permission denied/i);
	});

	it('spawn of a quick command returns task_id and output and is not listed', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 500 });
		const harness = harnessWith(registry);
		const spawned = await harness.invoke({
			toolId: 'background_task',
			args: {
				mode: 'spawn',
				command: nodeCommand(
					"process.stdout.write('quick-out'); process.stderr.write('quick-err')",
				),
			},
		});

		expect(spawned.ok).toBe(true);
		expect(spawned.text).toMatch(/task_id: bg-\d+/);
		expect(spawned.text).toMatch(/status: finished \(exit 0\)/);
		expect(spawned.text).toMatch(/stdout:\nquick-out/);
		expect(spawned.text).toMatch(/stderr:\nquick-err/);

		const list = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'list' },
		});
		expect(list).toEqual({
			ok: true,
			text: 'No running background tasks.',
		});
		const id = /task_id: (bg-\d+)/.exec(spawned.text)?.[1] ?? '';
		const checked = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'check', task_id: id },
		});
		expect(checked.ok).toBe(true);
		expect(checked.text).toMatch(/Unknown background task/i);
	});

	it('spawn of a long command registers it and list shows it', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 250 });
		const harness = harnessWith(registry);
		const spawned = await harness.invoke({
			toolId: 'background_task',
			args: {
				mode: 'spawn',
				command: nodeCommand('setInterval(() => {}, 1000)'),
			},
		});

		expect(spawned.ok).toBe(true);
		expect(spawned.text).toMatch(/task_id: bg-\d+/);
		expect(spawned.text).toMatch(/status: running/);

		const list = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'list' },
		});
		expect(list.ok).toBe(true);
		expect(list.text).toMatch(/task_id: bg-\d+\s+status: running/);
		expect(list.text).toContain('setInterval');

		const id = /task_id: (bg-\d+)/.exec(spawned.text)?.[1] ?? '';
		const killed = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'kill', task_id: id },
		});
		expect(killed).toEqual({
			ok: true,
			text: `Killed background task «${id}».`,
		});
	});

	it('check clamps each labeled stream to the tail and reports dropped chars', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 500 });
		const harness = harnessWith(registry);
		const spawned = await harness.invoke({
			toolId: 'background_task',
			args: {
				mode: 'spawn',
				command: nodeCommand(
					"process.stdout.write('O'.repeat(20)); process.stderr.write('E'.repeat(20)); setInterval(() => {}, 1000)",
				),
			},
		});
		expect(spawned.ok).toBe(true);
		const id = /task_id: (bg-\d+)/.exec(spawned.text)?.[1] ?? '';

		await vi.waitFor(async () => {
			const checked = await harness.invoke({
				toolId: 'background_task',
				args: { mode: 'check', task_id: id, clamp: 5 },
			});
			expect(checked.ok).toBe(true);
			expect(checked.text).toMatch(
				/stdout: \(truncated: 15 chars dropped\)\nOOOOO/,
			);
			expect(checked.text).toMatch(
				/stderr: \(truncated: 15 chars dropped\)\nEEEEE/,
			);
		});

		const defaultClamp = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'check', task_id: id },
		});
		expect(defaultClamp.ok).toBe(true);
		expect(defaultClamp.text).toContain('O'.repeat(20));
		expect(defaultClamp.text).not.toMatch(/truncated/);

		await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'kill', task_id: id },
		});
	});

	it('check reports a finished registered task with its exit code and drops it from list', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 200 });
		const harness = harnessWith(registry);
		const spawned = await harness.invoke({
			toolId: 'background_task',
			args: {
				mode: 'spawn',
				command: nodeCommand(
					"setTimeout(() => { process.stdout.write('late-done'); process.exit(4); }, 600)",
				),
			},
		});
		expect(spawned.ok).toBe(true);
		const id = /task_id: (bg-\d+)/.exec(spawned.text)?.[1] ?? '';
		expect(spawned.text).toMatch(/status: running/);

		await vi.waitFor(
			async () => {
				const checked = await harness.invoke({
					toolId: 'background_task',
					args: { mode: 'check', task_id: id },
				});
				expect(checked.ok).toBe(true);
				expect(checked.text).toMatch(/status: finished \(exit 4\)/);
				expect(checked.text).toMatch(/stdout:\nlate-done/);
			},
			{ timeout: 4000 },
		);

		const list = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'list' },
		});
		expect(list).toEqual({
			ok: true,
			text: 'No running background tasks.',
		});

		const killed = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'kill', task_id: id },
		});
		expect(killed.ok).toBe(true);
		expect(killed.text).toMatch(/already finished/i);
	});

	it('unknown task ids on check and kill return text, not a thrown error', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 50 });
		const harness = harnessWith(registry);

		const checked = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'check', task_id: 'bg-unknown' },
		});
		expect(checked.ok).toBe(true);
		expect(checked.text).toMatch(/Unknown background task «bg-unknown»/i);

		const killed = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'kill', task_id: 'bg-unknown' },
		});
		expect(killed.ok).toBe(true);
		expect(killed.text).toMatch(/Unknown background task «bg-unknown»/i);
	});

	it('validates per-mode arguments', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 50 });
		const harness = harnessWith(registry);

		const badMode = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'nope' },
		});
		expect(badMode.ok).toBe(false);
		expect(badMode.text).toMatch(/requires string argument «mode»/);

		const noCommand = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'spawn' },
		});
		expect(noCommand.ok).toBe(false);
		expect(noCommand.text).toMatch(/requires string argument «command»/);

		const noTaskCheck = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'check' },
		});
		expect(noTaskCheck.ok).toBe(false);
		expect(noTaskCheck.text).toMatch(/requires string argument «task_id»/);

		const noTaskKill = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'kill' },
		});
		expect(noTaskKill.ok).toBe(false);
		expect(noTaskKill.text).toMatch(/requires string argument «task_id»/);

		const badClamp = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'check', task_id: 'bg-1', clamp: 0 },
		});
		expect(badClamp.ok).toBe(false);
		expect(badClamp.text).toMatch(/positive integer/i);
	});

	it('rejects multi-line spawn text instead of running a truncated command', async () => {
		const registry = createBackgroundTaskRegistry({ waitMs: 50 });
		const harness = harnessWith(registry);
		const result = await harness.invoke({
			toolId: 'background_task',
			args: { mode: 'spawn', command: 'echo one\necho two' },
		});
		expect(result.ok).toBe(false);
		expect(result.text).toMatch(/single-line command/i);
	});
});
