import { defineReactiveNode } from '@langflower/node-sdk';
import {
	filter,
	map,
	merge,
	startWith,
	switchMap,
	take,
	takeWhile,
	throwError,
} from 'rxjs';
import {
	batchOutput,
	failureText,
	runCommand$,
	toShellLine,
	type CommandEvent,
} from '../command-events.js';

type GateEvent =
	| { readonly kind: 'progress'; readonly text: string }
	| { readonly kind: 'ok'; readonly trigger: unknown }
	| { readonly kind: 'fail'; readonly detail: string };

const toGateEvent = (event: CommandEvent, trigger: unknown): GateEvent => {
	if (event.kind === 'output') {
		return { kind: 'progress', text: event.text };
	}
	return event.exitCode === 0
		? { kind: 'ok', trigger }
		: { kind: 'fail', detail: failureText(event.exitCode, event.tail) };
};

/**
 * Each `trigger` runs the command once. Exit 0 passes `trigger` on `ok`;
 * any other exit sends the end of the output on `fail`. A Steer sent while
 * it runs kills the command and is sent on `fail` instead.
 *
 * Each pass ends on its first verdict (`takeWhile`): Steer is read with
 * `take(1)` inside the pass, so a Steer applies to the current pass only.
 */
export const cliGateNode = defineReactiveNode({
	type: 'common-cli-gate',
	displayName: 'CLI Gate',
	category: 'CLI',
	description: `
Each **trigger** runs **command** in the project folder. Exit 0 passes
**trigger** on **ok**; a failure sends the end of the output on **fail**.
**progress** streams the output to the work log.

Write one step per line, or chain them with \`&&\`: a failing step stops
the rest. While it runs, **Steer** stops it and sends your text on **fail**.

Typical uses:
- Hold an agent's answer until typecheck and tests pass
- Send the failure back to the agent's **feedback**
`.trim(),
	uiSchema: [] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const trigger = makeInput<unknown>('trigger', {
			name: 'trigger',
			dynamic: true,
			required: true,
			defaultValue: null,
			description:
				'Each value runs the command. Passed on to `ok` when it succeeds.',
		});
		const command = makeInput<string>('command', {
			name: 'command',
			wireType: 'string',
			inline: 'text-multiline',
			required: true,
			defaultValue: '',
			description:
				'Shell command run from the project folder (`sh`, or `cmd.exe` on Windows). One step per line, or chained with `&&`.',
		});
		const steer = makeInput<string>('steer', {
			name: 'steer',
			wireType: 'string',
			hidden: true,
			description:
				'Composer box: stop the running command and send this text on `fail`.',
			hitl: {
				title: 'Steer',
				kind: 'textarea',
				placeholder:
					'Change is obviously wrong? Stop the command and tell the agent what to fix.',
				submitLabel: 'Send to agent',
				closeOnOutput: true,
			},
		});

		const event$ = combineInputs(
			[trigger, command, ctx],
			([triggerValue, commandText, ec]) => ({
				trigger: triggerValue,
				line: toShellLine(String(commandText ?? '')),
				projectDir: String(ec.projectDir ?? ''),
			}),
		).pipeValue(
			switchMap(({ trigger: triggerValue, line, projectDir }) => {
				if (line.length === 0) {
					return throwError(
						() => new Error('CLI Gate requires a command.'),
					);
				}
				const run$ = runCommand$(line, projectDir).pipe(
					batchOutput,
					map((event) => toGateEvent(event, triggerValue)),
					startWith<GateEvent>({
						kind: 'progress',
						text: `$ ${line}\n`,
					}),
				);
				const steer$ = steer.value$.pipe(
					take(1),
					map((detail): GateEvent => ({ kind: 'fail', detail })),
				);
				return merge(run$, steer$).pipe(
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
			map((event) => event.trigger),
		);
		const fail$ = event$.pipeValue(
			filter((event) => event.kind === 'fail'),
			map((event) => event.detail),
		);

		return {
			inputs: [trigger, command, steer],
			outputs: [
				configureOutput('ok', ok$, {
					inferTypeFrom: trigger,
					description:
						'`trigger`, when the command exits with 0. Silent otherwise.',
				}),
				configureOutput('fail', fail$, {
					wireType: 'string',
					description:
						'The exit code and the end of the output when the command fails, or the Steer text. Silent when it passes.',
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
