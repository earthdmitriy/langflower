import { defineReactiveNode } from '@langflower/node-sdk';
import { stripVTControlCharacters } from 'node:util';
import { bufferTime, filter, map, mergeMap, Observable } from 'rxjs';
import {
	runAllowlistedNpmResult,
	type NpmScriptName,
} from './lib/run-npm-script.ts';

const FORMAT_STEP = 'format' as const satisfies NpmScriptName;

const GATE_STEPS = [
	'typecheck',
	'test',
] as const satisfies readonly NpmScriptName[];

/** Progress goes to the work log in batches, so a chatty run stays cheap. */
const PROGRESS_EVERY_MS = 500;
const PROGRESS_MAX_CHARS = 4_000;

type GateEvent =
	| { readonly kind: 'progress'; readonly text: string }
	| { readonly kind: 'ok'; readonly trigger: unknown }
	| { readonly kind: 'fail'; readonly detail: string };

/** Runs the steps in order: their output as it is printed, then the verdict. */
const runGate = (projectDir: string, trigger: unknown): Observable<GateEvent> =>
	new Observable<GateEvent>((subscriber) => {
		const progress = (text: string): void => {
			subscriber.next({ kind: 'progress', text });
		};
		const run = async (): Promise<GateEvent | undefined> => {
			for (const script of [FORMAT_STEP, ...GATE_STEPS]) {
				// Stop ended the run: do not start the next step.
				if (subscriber.closed) {
					return undefined;
				}
				progress(`$ npm run ${script}\n`);
				const step = await runAllowlistedNpmResult(
					script,
					projectDir,
					progress,
				);
				if (script !== FORMAT_STEP && !step.ok) {
					return { kind: 'fail', detail: step.text };
				}
			}

			return { kind: 'ok', trigger };
		};

		run().then(
			(verdict) => {
				if (verdict !== undefined) {
					subscriber.next(verdict);
				}
				subscriber.complete();
			},
			(error: unknown) => subscriber.error(error),
		);
	});

/** One batch: its output as one progress chunk, then the verdict. */
const joinProgress = (batch: readonly GateEvent[]): readonly GateEvent[] => {
	const text = stripVTControlCharacters(
		batch
			.map((event) => (event.kind === 'progress' ? event.text : ''))
			.join(''),
	).slice(-PROGRESS_MAX_CHARS);

	return [
		...(text.length > 0 ? [{ kind: 'progress' as const, text }] : []),
		...batch.filter((event) => event.kind !== 'progress'),
	];
};

/**
 * Graph QA gate: `format` (rewrites, never fails the gate) → `typecheck`
 * (no emit) → `test`. Typecheck/test failure skips later steps. `ok`
 * passthroughs `trigger`; `fail` is stripped command text. `progress` streams
 * the live output to the work log; do not wire it to an agent.
 *
 * `defineReactiveNode` is required so we can emit on one output and stay
 * silent on the other.
 */
export default defineReactiveNode({
	type: 'lf-review-gate',
	displayName: 'LF Review Gate',
	category: 'Logic',
	description: `
Runs \`npm run format\` (rewrites files; formatter findings do not fail
the gate), then \`npm run typecheck\`, then \`npm run test\`. Stops on the
first typecheck or test failure.

Typical uses:
- Block the next stage until types and tests are green
- Feed the first typecheck/test failure into an agent or Preview
`.trim(),
	uiSchema: [] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const trigger = makeInput<unknown>('trigger', {
			name: 'trigger',
			dynamic: true,
			required: true,
			defaultValue: null,
			description:
				'Emit to run format → typecheck → test. Passed through on `ok`.',
		});

		const event$ = combineInputs([trigger, ctx], ([triggerValue, ec]) => ({
			trigger: triggerValue,
			projectDir: String(ec.projectDir ?? ''),
		})).pipeValue(
			mergeMap(({ trigger: triggerValue, projectDir }) =>
				runGate(projectDir, triggerValue).pipe(
					bufferTime(PROGRESS_EVERY_MS),
					mergeMap(joinProgress),
				),
			),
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
			inputs: [trigger],
			outputs: [
				configureOutput('ok', ok$, {
					inferTypeFrom: trigger,
					description:
						'Passthrough of `trigger` when typecheck and test pass (after format).',
				}),
				configureOutput('fail', fail$, {
					wireType: 'string',
					description:
						'Stripped failure from the first failing typecheck or test step. Silent when the gate passes.',
				}),
				configureOutput('progress', progress$, {
					wireType: 'string',
					description: 'Live output of each step for the work log.',
					feed: { role: 'progress', streaming: true },
				}),
			],
		};
	},
});
