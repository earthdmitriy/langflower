import { defineReactiveNode } from '@langflower/node-sdk';
import {
	filter,
	map,
	mergeMap,
	of,
	startWith,
	switchMap,
	throwError,
} from 'rxjs';
import {
	batchOutput,
	failureText,
	runCommand$,
	toShellLine,
	type CommandEvent,
} from '../command-events.js';

type CliEvent =
	| { readonly kind: 'progress'; readonly text: string }
	| { readonly kind: 'output'; readonly stdout: string };

/** Exit 0 → stdout on `output`; any other exit is the node's error. */
const toCliEvent = (event: CommandEvent) =>
	event.kind === 'output'
		? of<CliEvent>({ kind: 'progress', text: event.text })
		: event.exitCode === 0
			? of<CliEvent>({ kind: 'output', stdout: event.stdout.trimEnd() })
			: throwError(
					() => new Error(failureText(event.exitCode, event.tail)),
				);

/**
 * Runs the command on Start, and again on each `run` value. A newer run
 * stops the one in flight. A failure is the node's error, not a value.
 */
export const cliNode = defineReactiveNode({
	type: 'common-cli',
	displayName: 'CLI',
	category: 'CLI',
	description: `
Runs **command** in the project folder and sends its standard output on
**output**. **progress** streams the output to the work log. A failure
(exit code other than 0) stops the node with the end of the output.

Runs on Start; pulse **run** to run it again. Write one step per line, or
chain them with \`&&\`: a failing step stops the rest. To branch on a
failure instead, use **CLI Gate**.

Typical uses:
- Feed \`git diff\` or a build log to an agent
- Run a script before the next stage
`.trim(),
	uiSchema: [] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const command = makeInput<string>('command', {
			name: 'command',
			wireType: 'string',
			inline: 'text-multiline',
			required: true,
			defaultValue: '',
			description:
				'Shell command run from the project folder (`sh`, or `cmd.exe` on Windows). One step per line, or chained with `&&`.',
		});
		const run = makeInput<unknown>('run', {
			name: 'run',
			dynamic: true,
			defaultValue: null,
			description: 'Each value runs the command again.',
		});

		const event$ = combineInputs(
			[command, run, ctx],
			([commandText, _run, ec]) => ({
				line: toShellLine(String(commandText ?? '')),
				projectDir: String(ec.projectDir ?? ''),
			}),
		).pipeValue(
			switchMap(({ line, projectDir }) =>
				line.length === 0
					? throwError(() => new Error('CLI requires a command.'))
					: runCommand$(line, projectDir).pipe(
							batchOutput,
							mergeMap(toCliEvent),
							startWith<CliEvent>({
								kind: 'progress',
								text: `$ ${line}\n`,
							}),
						),
			),
		);

		const output$ = event$.pipeValue(
			filter((event) => event.kind === 'output'),
			map((event) => event.stdout),
		);
		const progress$ = event$.pipeValue(
			filter((event) => event.kind === 'progress'),
			map((event) => event.text),
		);

		return {
			inputs: [command, run],
			outputs: [
				configureOutput('output', output$, {
					wireType: 'string',
					description:
						'Standard output of the command, when it exits with 0.',
				}),
				configureOutput('progress', progress$, {
					wireType: 'string',
					description: 'Live output of the command for the work log.',
					feed: { role: 'progress', streaming: true },
				}),
			],
		};
	},
});
