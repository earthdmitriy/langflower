import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

export type BackgroundTaskStatus = 'running' | 'finished';

export type BackgroundTaskSnapshot = {
	readonly taskId: string;
	readonly command: string;
	readonly status: BackgroundTaskStatus;
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly killed: boolean;
};

export type BackgroundTaskSpawnInput = {
	readonly command: string;
	readonly cwd: string;
};

export type BackgroundTaskSpawnOutcome =
	| {
			readonly kind: 'finished';
			readonly taskId: string;
			readonly exitCode: number | null;
			readonly stdout: string;
			readonly stderr: string;
	  }
	| {
			readonly kind: 'running';
			readonly taskId: string;
			readonly stdout: string;
			readonly stderr: string;
	  };

export type BackgroundTaskKillResult = 'killed' | 'unknown' | 'finished';

/**
 * In-memory registry of background shell commands of one Langflower
 * instance. Nothing here is written to project files.
 */
export type BackgroundTaskRegistry = {
	readonly spawn: (
		input: BackgroundTaskSpawnInput,
	) => Promise<BackgroundTaskSpawnOutcome>;
	readonly check: (taskId: string) => BackgroundTaskSnapshot | undefined;
	/** Every registered task, including ones that finished later. */
	readonly list: () => readonly BackgroundTaskSnapshot[];
	readonly kill: (taskId: string) => Promise<BackgroundTaskKillResult>;
	readonly killAll: () => Promise<void>;
};

export type CreateBackgroundTaskRegistryOptions = {
	/**
	 * How long `spawn` waits before deciding the task is still running.
	 * Default 500 ms (the harness contract; shorter is for tests).
	 */
	readonly waitMs?: number;
};

const DEFAULT_WAIT_MS = 500;
const KILL_WAIT_MS = 5000;
const MULTILINE_ERROR =
	'background_task spawn accepts a single-line command only: the system shell silently truncates multi-line commands, so nothing was started. Put the steps in a script file and run that.';

type TrackedState = {
	stdout: string;
	stderr: string;
	settled: boolean;
	exitCode: number | null;
	killed: boolean;
	error: Error | undefined;
};

type Entry = {
	readonly taskId: string;
	readonly command: string;
	readonly child: ChildProcess;
	readonly state: TrackedState;
	readonly exited: Promise<void>;
};

/** Resolve true when `promise` settles within `ms`; clears the timer either way. */
const settlesWithin = (promise: Promise<void>, ms: number): Promise<boolean> =>
	new Promise((resolve) => {
		let finished = false;
		const timer = setTimeout(() => {
			if (!finished) {
				finished = true;
				resolve(false);
			}
		}, ms);
		void promise.then(() => {
			if (!finished) {
				finished = true;
				clearTimeout(timer);
				resolve(true);
			}
		});
	});

/**
 * `shell: true` spawns a shell, so killing the child alone leaves the
 * commands it started alive. Kill the whole process tree and wait for
 * `taskkill` (Windows) to finish.
 */
const killProcessTree = (child: ChildProcess): Promise<void> => {
	const pid = child.pid;

	if (pid === undefined) {
		return Promise.resolve();
	}

	if (process.platform === 'win32') {
		return new Promise((resolve) => {
			let done = false;
			const finish = (): void => {
				if (done) {
					return;
				}
				done = true;
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(finish, KILL_WAIT_MS);
			try {
				const killer = spawn(
					'taskkill',
					['/PID', String(pid), '/T', '/F'],
					{
						stdio: 'ignore',
						windowsHide: true,
					},
				);
				killer.once('error', finish);
				killer.once('close', finish);
			} catch {
				finish();
			}
		});
	}

	try {
		// `detached: true` made the child a process-group leader.
		process.kill(-pid, 'SIGKILL');
	} catch {
		try {
			child.kill('SIGKILL');
		} catch {
			// Already gone.
		}
	}

	return Promise.resolve();
};

/**
 * Synchronous last-resort tree kill for `process` exit: async `taskkill`
 * cannot be awaited from an `exit` listener.
 */
const killProcessTreeSync = (child: ChildProcess): void => {
	const pid = child.pid;

	if (pid === undefined) {
		return;
	}

	if (process.platform === 'win32') {
		try {
			spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
				stdio: 'ignore',
				windowsHide: true,
			});
		} catch {
			try {
				child.kill();
			} catch {
				// Already gone.
			}
		}
		return;
	}

	try {
		process.kill(-pid, 'SIGKILL');
	} catch {
		try {
			child.kill('SIGKILL');
		} catch {
			// Already gone.
		}
	}
};

const startTracked = (
	command: string,
	cwd: string,
): {
	readonly child: ChildProcess;
	readonly state: TrackedState;
	readonly exited: Promise<void>;
} => {
	let resolveExited: () => void = () => undefined;
	const exited = new Promise<void>((resolve) => {
		resolveExited = resolve;
	});
	const state: TrackedState = {
		stdout: '',
		stderr: '',
		settled: false,
		exitCode: null,
		killed: false,
		error: undefined,
	};
	const child = spawn(command, {
		cwd,
		shell: true,
		windowsHide: true,
		detached: process.platform !== 'win32',
		stdio: ['ignore', 'pipe', 'pipe'],
	});

	child.stdout?.setEncoding('utf8');
	child.stderr?.setEncoding('utf8');
	child.stdout?.on('data', (chunk: string) => {
		state.stdout += chunk;
	});
	child.stderr?.on('data', (chunk: string) => {
		state.stderr += chunk;
	});
	child.once('error', (error) => {
		if (state.settled) {
			return;
		}
		state.error = error;
		state.settled = true;
		resolveExited();
	});
	child.once('close', (code) => {
		state.exitCode = code;
		state.settled = true;
		resolveExited();
	});

	return { child, state, exited };
};

const snapshotOf = (entry: Entry): BackgroundTaskSnapshot => ({
	taskId: entry.taskId,
	command: entry.command,
	status: entry.state.settled ? 'finished' : 'running',
	exitCode: entry.state.exitCode,
	stdout: entry.state.stdout,
	stderr: entry.state.stderr,
	killed: entry.state.killed,
});

const stopEntry = async (entry: Entry): Promise<void> => {
	if (entry.state.settled) {
		return;
	}

	entry.state.killed = true;
	await killProcessTree(entry.child);

	if (!(await settlesWithin(entry.exited, KILL_WAIT_MS))) {
		// The tree killer did not produce a close event (or failed): stop
		// the direct handle as a last resort before reporting.
		try {
			entry.child.kill('SIGKILL');
		} catch {
			// Already gone.
		}
		await settlesWithin(entry.exited, 1000);
	}
};

export const createBackgroundTaskRegistry = (
	options: CreateBackgroundTaskRegistryOptions = {},
): BackgroundTaskRegistry => {
	const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
	const tasks = new Map<string, Entry>();
	let nextId = 0;
	let exitHookRegistered = false;

	const runningEntries = (): readonly Entry[] =>
		[...tasks.values()].filter((entry) => !entry.state.settled);

	const syncExitHook = (): void => {
		const needed = runningEntries().length > 0;

		if (needed && !exitHookRegistered) {
			process.once('exit', onProcessExit);
			exitHookRegistered = true;
		} else if (!needed && exitHookRegistered) {
			process.removeListener('exit', onProcessExit);
			exitHookRegistered = false;
		}
	};

	const onProcessExit = (): void => {
		for (const entry of runningEntries()) {
			entry.state.killed = true;
			killProcessTreeSync(entry.child);
		}
	};

	const spawnTask = async (
		input: BackgroundTaskSpawnInput,
	): Promise<BackgroundTaskSpawnOutcome> => {
		const command = input.command;

		if (command.trim().length === 0) {
			throw new Error(
				'background_task spawn requires a non-empty string argument «command».',
			);
		}

		if (/[\r\n]/.test(command)) {
			throw new Error(MULTILINE_ERROR);
		}

		nextId += 1;
		const taskId = `bg-${String(nextId)}`;
		const { child, state, exited } = startTracked(command, input.cwd);

		if (state.settled && state.error !== undefined) {
			throw state.error;
		}

		const exitedInWindow = await settlesWithin(exited, waitMs);

		if (state.error !== undefined) {
			throw state.error;
		}

		if (exitedInWindow || state.settled) {
			// Fast-finishing tasks return their result directly and are
			// never registered, so they never appear in `list`.
			return {
				kind: 'finished',
				taskId,
				exitCode: state.exitCode,
				stdout: state.stdout,
				stderr: state.stderr,
			};
		}

		tasks.set(taskId, { taskId, command, child, state, exited });
		syncExitHook();
		void exited.then(() => {
			syncExitHook();
		});

		return {
			kind: 'running',
			taskId,
			stdout: state.stdout,
			stderr: state.stderr,
		};
	};

	const check = (taskId: string): BackgroundTaskSnapshot | undefined => {
		const entry = tasks.get(taskId);

		return entry === undefined ? undefined : snapshotOf(entry);
	};

	const list = (): readonly BackgroundTaskSnapshot[] =>
		[...tasks.values()].map(snapshotOf);

	const kill = async (taskId: string): Promise<BackgroundTaskKillResult> => {
		const entry = tasks.get(taskId);

		if (entry === undefined) {
			return 'unknown';
		}

		if (entry.state.settled) {
			return 'finished';
		}

		await stopEntry(entry);
		syncExitHook();

		return 'killed';
	};

	const killAll = async (): Promise<void> => {
		await Promise.all(runningEntries().map(stopEntry));
		syncExitHook();
	};

	return {
		spawn: spawnTask,
		check,
		list,
		kill,
		killAll,
	};
};
