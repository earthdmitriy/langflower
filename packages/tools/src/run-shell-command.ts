import { spawn, type ChildProcess } from 'node:child_process';

export type ShellCommandResult = {
	/** `null` when a signal ended the process. */
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
};

export type ShellCommandOptions = {
	readonly cwd: string;
	/** Abort kills the whole process tree and rejects with the abort reason. */
	readonly signal?: AbortSignal;
	/** Cap for each of `stdout` and `stderr` in the result. */
	readonly maxOutputChars?: number;
	/** Every chunk of stdout and stderr, as it is printed. */
	readonly onOutput?: (text: string) => void;
};

/**
 * `shell: true` spawns a shell, so killing the child would stop only the
 * shell and leave the commands it started running. Kill the whole tree.
 */
const killProcessTree = (child: ChildProcess): void => {
	if (child.pid === undefined) {
		return;
	}
	if (process.platform === 'win32') {
		spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
			windowsHide: true,
		});
		return;
	}
	try {
		// `detached: true` made the child a process-group leader.
		process.kill(-child.pid, 'SIGTERM');
	} catch {
		child.kill('SIGTERM');
	}
};

const abortError = (signal: AbortSignal | undefined): Error =>
	signal?.reason instanceof Error
		? signal.reason
		: new Error('The command was aborted.');

const appendCapped = (text: string, chunk: string, max: number): string =>
	text.length >= max ? text : (text + chunk).slice(0, max);

/**
 * Runs `command` in the system shell (`sh` on macOS and Linux, `cmd.exe` on
 * Windows) from `cwd`. A non-zero exit is a result, not a rejection; the
 * promise rejects only when the shell cannot start or `signal` aborts.
 */
export const runShellCommand = (
	command: string,
	options: ShellCommandOptions,
): Promise<ShellCommandResult> => {
	const maxOutputChars = options.maxOutputChars ?? 100_000;
	const signal = options.signal;

	return new Promise((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(abortError(signal));
			return;
		}

		const child = spawn(command, {
			cwd: options.cwd,
			shell: true,
			windowsHide: true,
			detached: process.platform !== 'win32',
		});
		let stdout = '';
		let stderr = '';
		const onAbort = (): void => {
			killProcessTree(child);
			reject(abortError(signal));
		};
		signal?.addEventListener('abort', onAbort, { once: true });

		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			stdout = appendCapped(stdout, chunk, maxOutputChars);
			options.onOutput?.(chunk);
		});
		child.stderr.on('data', (chunk: string) => {
			stderr = appendCapped(stderr, chunk, maxOutputChars);
			options.onOutput?.(chunk);
		});
		child.on('error', (error) => {
			signal?.removeEventListener('abort', onAbort);
			reject(error);
		});
		child.on('close', (code) => {
			signal?.removeEventListener('abort', onAbort);
			resolve({ exitCode: code, stdout, stderr });
		});
	});
};
