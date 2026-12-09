import { runShellCommand } from '@langflower/tools/run-shell-command';
import { stripVTControlCharacters } from 'node:util';
import { bufferTime, mergeMap, Observable, type OperatorFunction } from 'rxjs';

/** Output goes to the work log in batches, so a chatty command stays cheap. */
const PROGRESS_EVERY_MS = 500;
const PROGRESS_MAX_CHARS = 4_000;
/** The end of the output, where tools print their failures and summaries. */
const TAIL_MAX_CHARS = 8_000;

export type CommandEvent =
	| { readonly kind: 'output'; readonly text: string }
	| {
			readonly kind: 'exit';
			readonly exitCode: number | null;
			readonly stdout: string;
			/** The last stdout and stderr, as printed, without color codes. */
			readonly tail: string;
	  };

const ENDS_WITH_OPERATOR = /(&&|\|\||\|)$/;

/**
 * The `command` field as one shell line. Each line is a step: a line that
 * does not end with `&&`, `||` or `|` is chained to the next with `&&`, so
 * a failing step stops the rest (`cmd.exe` would run only the first line).
 */
export const toShellLine = (text: string): string =>
	text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.reduce(
			(command, line) =>
				command.length === 0
					? line
					: ENDS_WITH_OPERATOR.test(command)
						? `${command} ${line}`
						: `${command} && ${line}`,
			'',
		);

/**
 * Runs `command` once from `cwd`: its output as printed, then the exit.
 * Unsubscribing before the exit (Steer, a new trigger, or Stop) kills the
 * process tree.
 */
export const runCommand$ = (
	command: string,
	cwd: string,
): Observable<CommandEvent> =>
	new Observable<CommandEvent>((subscriber) => {
		const controller = new AbortController();
		let tail = '';

		runShellCommand(command, {
			cwd,
			signal: controller.signal,
			onOutput: (text) => {
				tail = (tail + text).slice(-TAIL_MAX_CHARS);
				subscriber.next({ kind: 'output', text });
			},
		}).then(
			(result) => {
				subscriber.next({
					kind: 'exit',
					exitCode: result.exitCode,
					stdout: result.stdout,
					tail: stripVTControlCharacters(tail).trim(),
				});
				subscriber.complete();
			},
			(error: unknown) => {
				if (!controller.signal.aborted) {
					subscriber.error(error);
				}
			},
		);

		return () => {
			controller.abort(new Error('Command stopped.'));
		};
	});

/** One batch of events: its output as one `output` chunk, then the exit. */
export const batchOutput: OperatorFunction<CommandEvent, CommandEvent> = (
	events$,
) =>
	events$.pipe(
		bufferTime(PROGRESS_EVERY_MS),
		mergeMap((batch): readonly CommandEvent[] => {
			const text = stripVTControlCharacters(
				batch
					.map((event) => (event.kind === 'output' ? event.text : ''))
					.join(''),
			).slice(-PROGRESS_MAX_CHARS);

			return [
				...(text.length > 0 ? [{ kind: 'output' as const, text }] : []),
				...batch.filter((event) => event.kind === 'exit'),
			];
		}),
	);

/** The failure text for a non-zero exit. */
export const failureText = (exitCode: number | null, tail: string): string =>
	[`Command failed (exit ${String(exitCode)}).`, tail]
		.filter((part) => part.length > 0)
		.join('\n');
