import { defineReactiveNode } from '@langflower/node-sdk';
import { spawn, type ChildProcess } from 'node:child_process';
import {
	EMPTY,
	map,
	mergeMap,
	Observable,
	of,
	race,
	switchMap,
	take,
} from 'rxjs';

type TestRun = { readonly exitCode: number; readonly stderr: string };

/**
 * `shell: true` spawns a shell, so `child.kill()` would stop only the
 * shell and leave `npm` and the test runner running. Kill the whole tree.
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

/**
 * Runs `npm run test` once. Unsubscribing before it exits (Steer, a new
 * trigger, or Stop) kills the process tree.
 */
const runNpmTest = (projectDir: string): Observable<TestRun> =>
	new Observable<TestRun>((subscriber) => {
		const child = spawn('npm run test', {
			cwd: projectDir,
			shell: true,
			windowsHide: true,
			detached: process.platform !== 'win32',
		});
		let stderr = '';
		let exited = false;

		child.stderr?.on('data', (chunk: Buffer | string) => {
			stderr += String(chunk);
			if (stderr.length > 8_000) {
				stderr = stderr.slice(0, 8_000);
			}
		});
		child.on('error', (error) => {
			exited = true;
			subscriber.error(error);
		});
		child.on('close', (code) => {
			exited = true;
			subscriber.next({ exitCode: code ?? 1, stderr });
			subscriber.complete();
		});

		return () => {
			if (!exited) {
				killProcessTree(child);
			}
		};
	});

type GateResult =
	{ readonly ok: true } | { readonly ok: false; readonly detail: string };

const testResult = (run: TestRun): GateResult => {
	if (run.exitCode === 0) {
		return { ok: true };
	}
	const detail =
		run.stderr.trim().length > 0
			? run.stderr.trim()
			: `npm run test failed (exit ${String(run.exitCode)})`;
	return { ok: false, detail };
};

/**
 * Hard QA gate: runs `npm run test` in `ctx.projectDir`.
 * Pass → emit on `ok`. Fail → emit on `fail` (independent ports).
 *
 * While the tests run, the composer shows a **Steer** box for this node.
 * When the change is obviously wrong, the human writes an instruction
 * there instead of waiting for the tests: the run is killed and the text
 * is emitted on `fail`, the same port that feeds the agent. `closeOnOutput`
 * closes the Steer box when the tests finish on their own.
 *
 * `fail` is agent feedback. Filter test and formatter output to
 * failures (names, diffs, error lines) before it is emitted. Passing
 * suites and progress bloat the next turn. A length cap is not that
 * filter.
 *
 * `defineReactiveNode` is required here: `defineNode` cannot emit on one
 * output and stay silent on the other.
 *
 * Shell is not on the public ExecutionContext yet — this seed uses
 * `child_process` directly. Prefer Caps / host APIs when they ship.
 */
export default defineReactiveNode({
	type: 'my-review-gate',
	displayName: 'Review Gate (npm test)',
	category: 'Logic',
	description:
		'Runs `npm run test` in the project root; emits on `ok` or `fail`. Steer skips the run and sends your instruction on `fail`.',
	uiSchema: [] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const trigger = makeInput<unknown>('trigger', {
			name: 'trigger',
			dynamic: true,
			required: true,
			defaultValue: null,
			description: 'Emit to run `npm run test`.',
		});
		const steer = makeInput<string>('steer', {
			name: 'steer',
			wireType: 'string',
			hidden: true,
			hitl: {
				title: 'Steer',
				kind: 'textarea',
				placeholder:
					'Change is obviously wrong? Skip the tests and tell the agent what to fix.',
				submitLabel: 'Send to agent',
				closeOnOutput: true,
			},
		});

		// One gate pass per trigger. A new trigger cancels a stale run.
		const result$ = combineInputs([trigger, ctx], ([_trigger, ec]) => ({
			projectDir: String(ec.projectDir ?? ''),
		})).pipeValue(
			switchMap(({ projectDir }): Observable<GateResult> => {
				if (projectDir.length === 0) {
					throw new Error('Review Gate requires ctx.projectDir.');
				}
				// Whichever comes first wins; `race` unsubscribes the loser,
				// so Steer kills the running tests.
				return race(
					runNpmTest(projectDir).pipe(map(testResult)),
					steer.value$.pipe(
						take(1),
						map((text): GateResult => ({
							ok: false,
							detail: text,
						})),
					),
				);
			}),
		);

		const ok$ = result$.pipeValue(
			mergeMap((result) => (result.ok ? of(true) : EMPTY)),
		);
		const fail$ = result$.pipeValue(
			mergeMap((result) => (result.ok ? EMPTY : of(result.detail))),
		);

		return {
			inputs: [trigger, steer],
			outputs: [
				configureOutput('ok', ok$, {
					wireType: 'boolean',
					description: 'Emits `true` when `npm run test` exits 0.',
				}),
				configureOutput('fail', fail$, {
					wireType: 'string',
					description:
						'Emits failure detail when `npm run test` exits non-zero, or the Steer instruction.',
				}),
			],
		};
	},
});
