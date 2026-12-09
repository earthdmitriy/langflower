import { defineReactiveNode } from '@langflower/node-sdk';
import { spawn, type ChildProcess } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import {
	bufferTime,
	filter,
	map,
	merge,
	mergeMap,
	Observable,
	startWith,
	switchMap,
	take,
	takeWhile,
} from 'rxjs';

const TEST_COMMAND = 'npm run test';

/** Progress goes to the work log in batches, so a chatty run stays cheap. */
const PROGRESS_EVERY_MS = 500;
const PROGRESS_MAX_CHARS = 4_000;

type RunEvent =
	| { readonly kind: 'output'; readonly text: string }
	| {
			readonly kind: 'exit';
			readonly exitCode: number;
			readonly stderr: string;
	  };

type GateEvent =
	| { readonly kind: 'progress'; readonly text: string }
	| { readonly kind: 'ok' }
	| { readonly kind: 'fail'; readonly detail: string };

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
 * Runs `npm run test` once: its output as it is printed, then the exit.
 * Unsubscribing before it exits (Steer, a new trigger, or Stop) kills the
 * process tree.
 */
const runNpmTest = (projectDir: string): Observable<RunEvent> =>
	new Observable<RunEvent>((subscriber) => {
		const child = spawn(TEST_COMMAND, {
			cwd: projectDir,
			shell: true,
			windowsHide: true,
			detached: process.platform !== 'win32',
		});
		let stderr = '';
		let exited = false;

		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (text: string) => {
			subscriber.next({ kind: 'output', text });
		});
		child.stderr.on('data', (text: string) => {
			stderr = (stderr + text).slice(0, 8_000);
			subscriber.next({ kind: 'output', text });
		});
		child.on('error', (error) => {
			exited = true;
			subscriber.error(error);
		});
		child.on('close', (code) => {
			exited = true;
			subscriber.next({ kind: 'exit', exitCode: code ?? 1, stderr });
			subscriber.complete();
		});

		return () => {
			if (!exited) {
				killProcessTree(child);
			}
		};
	});

const verdict = (exitCode: number, stderr: string): GateEvent =>
	exitCode === 0
		? { kind: 'ok' }
		: {
				kind: 'fail',
				detail:
					stderr.trim() ||
					`${TEST_COMMAND} failed (exit ${String(exitCode)})`,
			};

/** One batch of run events: its output as one progress chunk, then the exit. */
const toGateEvents = (batch: readonly RunEvent[]): readonly GateEvent[] => {
	const text = stripVTControlCharacters(
		batch
			.map((event) => (event.kind === 'output' ? event.text : ''))
			.join(''),
	).slice(-PROGRESS_MAX_CHARS);

	return [
		...(text.length > 0 ? [{ kind: 'progress' as const, text }] : []),
		...batch.flatMap((event) =>
			event.kind === 'exit'
				? [verdict(event.exitCode, event.stderr)]
				: [],
		),
	];
};

/**
 * Hard QA gate: runs `npm run test` in `ctx.projectDir`.
 * Pass → emit on `ok`. Fail → emit on `fail` (independent ports).
 *
 * `progress` streams the test output to the work log while the run lasts.
 * Without it the human sees nothing for minutes. It is for the human only:
 * do not wire it to an agent.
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
		const event$ = combineInputs([trigger, ctx], ([_trigger, ec]) => ({
			projectDir: String(ec.projectDir ?? ''),
		})).pipeValue(
			switchMap(({ projectDir }): Observable<GateEvent> => {
				if (projectDir.length === 0) {
					throw new Error('Review Gate requires ctx.projectDir.');
				}
				const tests$ = runNpmTest(projectDir).pipe(
					bufferTime(PROGRESS_EVERY_MS),
					mergeMap(toGateEvents),
					startWith<GateEvent>({
						kind: 'progress',
						text: `$ ${TEST_COMMAND}\n`,
					}),
				);
				const steer$ = steer.value$.pipe(
					take(1),
					map((detail): GateEvent => ({ kind: 'fail', detail })),
				);
				// The first verdict ends both, so Steer kills the running
				// tests. (`race` would let the first progress line win.)
				return merge(tests$, steer$).pipe(
					takeWhile((event) => event.kind === 'progress', true),
				);
			}),
		);

		const progress$ = event$.pipeValue(
			filter((event) => event.kind === 'progress'),
			map((event) => event.text),
		);
		const ok$ = event$.pipeValue(
			filter((event) => event.kind === 'ok'),
			switchMap(() => trigger.value$.pipe(take(1))),
		);
		const fail$ = event$.pipeValue(
			filter((event) => event.kind === 'fail'),
			map((event) => event.detail),
		);

		return {
			inputs: [trigger, steer],
			outputs: [
				configureOutput('ok', ok$, {
					wireType: 'dynamic',
					inferTypeFrom: trigger,
					description: 'Emits `true` when `npm run test` exits 0.',
				}),
				configureOutput('fail', fail$, {
					wireType: 'string',
					description:
						'Emits failure detail when `npm run test` exits non-zero, or the Steer instruction.',
				}),
				configureOutput('progress', progress$, {
					wireType: 'string',
					description: 'Live test output for the work log.',
					feed: { role: 'progress', streaming: true },
				}),
			],
		};
	},
});
