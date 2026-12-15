import { asNumber, asString } from '../args.js';
import type { BuiltinTool, HandlerContext } from '../types.js';

export const BACKGROUND_TASK_MODES = [
	'spawn',
	'check',
	'list',
	'kill',
] as const;

type BackgroundTaskMode = (typeof BACKGROUND_TASK_MODES)[number];

const DEFAULT_CLAMP = 5000;

const isMode = (value: string): value is BackgroundTaskMode =>
	(BACKGROUND_TASK_MODES as readonly string[]).includes(value);

const formatStream = (
	label: 'stdout' | 'stderr',
	text: string,
	clamp: number,
): string => {
	if (text.length === 0) {
		return `${label}: (empty)`;
	}

	if (text.length <= clamp) {
		return `${label}:\n${text}`;
	}

	const dropped = text.length - clamp;
	const tail = text.slice(text.length - clamp);

	return `${label}: (truncated: ${String(dropped)} chars dropped)\n${tail}`;
};

const statusLine = (status: {
	readonly status: 'running' | 'finished';
	readonly exitCode: number | null;
	readonly killed?: boolean;
}): string => {
	if (status.status === 'running') {
		return 'status: running';
	}

	const killed = status.killed === true ? ', killed' : '';
	return `status: finished (exit ${String(status.exitCode ?? 'null')}${killed})`;
};

const requireTaskId = (
	args: Readonly<Record<string, unknown>>,
	mode: 'check' | 'kill',
): string => {
	const taskId = asString(args, 'task_id');

	if (taskId === undefined || taskId.trim().length === 0) {
		throw new Error(
			`background_task ${mode} requires string argument «task_id».`,
		);
	}

	return taskId;
};

const readClamp = (args: Readonly<Record<string, unknown>>): number => {
	if (args.clamp === undefined) {
		return DEFAULT_CLAMP;
	}

	const clamp = asNumber(args, 'clamp');

	if (clamp === undefined || !Number.isInteger(clamp) || clamp < 1) {
		throw new Error(
			'background_task «clamp» must be a positive integer (default 5000).',
		);
	}

	return clamp;
};

const hostOf = (ctx: HandlerContext) => {
	const host = ctx.backgroundTasks;

	if (host === undefined) {
		throw new Error(
			'background_task requires a live background task host. No backgroundTasks host is bound on this harness.',
		);
	}

	return host;
};

const invoke = async (
	ctx: HandlerContext,
	args: Readonly<Record<string, unknown>>,
): Promise<string> => {
	const rawMode = asString(args, 'mode');

	if (rawMode === undefined || !isMode(rawMode)) {
		throw new Error(
			`background_task requires string argument «mode»: ${BACKGROUND_TASK_MODES.join(', ')}.`,
		);
	}

	const host = hostOf(ctx);

	if (rawMode === 'spawn') {
		const command = asString(args, 'command');

		if (command === undefined || command.trim().length === 0) {
			throw new Error(
				'background_task spawn requires string argument «command».',
			);
		}

		const outcome = await host.spawn({
			command,
			cwd: ctx.projectRoot,
		});

		if (outcome.kind === 'finished') {
			return [
				`task_id: ${outcome.taskId}`,
				statusLine({
					status: 'finished',
					exitCode: outcome.exitCode,
				}),
				formatStream('stdout', outcome.stdout, DEFAULT_CLAMP),
				formatStream('stderr', outcome.stderr, DEFAULT_CLAMP),
			].join('\n');
		}

		return [
			`task_id: ${outcome.taskId}`,
			'status: running',
			formatStream('stdout', outcome.stdout, DEFAULT_CLAMP),
			formatStream('stderr', outcome.stderr, DEFAULT_CLAMP),
		].join('\n');
	}

	if (rawMode === 'check') {
		const taskId = requireTaskId(args, 'check');
		const clamp = readClamp(args);
		const snapshot = host.check(taskId);

		if (snapshot === undefined) {
			return `Unknown background task «${taskId}»: no registered task has that id in this instance. A task that finished within the 0.5 s spawn window is never registered.`;
		}

		return [
			`task_id: ${snapshot.taskId}`,
			`command: ${snapshot.command}`,
			statusLine(snapshot),
			formatStream('stdout', snapshot.stdout, clamp),
			formatStream('stderr', snapshot.stderr, clamp),
		].join('\n');
	}

	if (rawMode === 'list') {
		const running = host.list().filter((task) => task.status === 'running');

		if (running.length === 0) {
			return 'No running background tasks.';
		}

		return [
			'running background tasks:',
			...running.map(
				(task) =>
					`task_id: ${task.taskId}  status: ${task.status}  command: ${task.command}`,
			),
		].join('\n');
	}

	const taskId = requireTaskId(args, 'kill');
	const result = await host.kill(taskId);

	if (result === 'unknown') {
		return `Unknown background task «${taskId}»: no registered task has that id in this instance. A task that finished within the 0.5 s spawn window is never registered.`;
	}

	if (result === 'finished') {
		return `Background task «${taskId}» has already finished; nothing to kill.`;
	}

	return `Killed background task «${taskId}».`;
};

export const backgroundTaskTool = {
	id: 'background_task',
	registration: {
		toolId: 'background_task',
		name: 'background_task',
		description:
			'Run a long-running shell command in the project folder without blocking the turn. Required «mode»: spawn (run command and wait 0.5 s: if still running, return partial output and a task_id — the task is registered and can be checked or killed; if it finishes inside that 0.5 s window, return its full result — exit status, stdout, stderr — at once and do NOT register it, so its task_id is unknown to check/kill and never appears in list), check (status plus tail of stdout/stderr for a registered task_id; optional clamp, default 5000), list (tasks running right now only; finished or killed tasks are not listed but stay checkable by the task_id spawn returned), kill (stop a registered task and its process tree; an already-finished task reports there is nothing to kill). An unknown task_id (including one from a spawn that finished in the window) returns an «Unknown background task» message, not a crash. Default permission deny. Killed on Stop, workflow/session switch, and instance close. Shell commands run with the user rights, same as bash.',
		inputSchema: {
			type: 'object',
			properties: {
				mode: {
					type: 'string',
					enum: [...BACKGROUND_TASK_MODES],
					description:
						'spawn: start a command and wait 0.5 s (registered only if still running); check: read a registered task status and output tail; list: only tasks running right now; kill: stop a registered task.',
				},
				command: {
					type: 'string',
					description:
						'spawn only: single-line shell command to run in the project folder.',
				},
				task_id: {
					type: 'string',
					description:
						'check / kill: task_id from a spawn that returned while still running (a spawn that already finished in the window has no registered task to check).',
				},
				clamp: {
					type: 'integer',
					minimum: 1,
					default: DEFAULT_CLAMP,
					description:
						'check only: return the last this many characters of each stream (default 5000).',
				},
			},
			required: ['mode'],
			additionalProperties: false,
		},
	},
	invoke,
} as const satisfies BuiltinTool<'background_task'>;
