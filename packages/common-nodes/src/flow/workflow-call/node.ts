import {
	defineReactiveNode,
	TOOL_HANDLE_WIRE_TYPE,
	type CapabilityWorkflowCall,
	type ToolHandle,
	type ToolHandlerContext,
	type WorkflowCallFinish,
	type WorkflowCallOutcome,
} from '@langflower/node-sdk';
import { statefulObservable } from '@rx-evo/stateful-observable';
import {
	concatMap,
	filter,
	finalize,
	map,
	Observable,
	of,
	Subject,
	switchMap,
} from 'rxjs';
import type { ChatCompletionUserTurn } from '../../ai/features/chat-completion-stream.js';
import { coerceChatUserTurn } from '../../hitl/coerce-user-turn.js';
import { slugToolId } from '../../tools/slug-tool-id.js';

const DEFAULT_NAME = 'Workflow call';
const NO_WORKFLOW_TEXT = 'Error: Workflow call has no workflowId set.';
const EMPTY_TASK_TEXT = 'Error: Workflow call requires a non-empty task.';

/** What one call needs from the node's settings. */
type CallTarget = {
	readonly workflowId: string;
	readonly keepSession: boolean;
	readonly callWorkflow: CapabilityWorkflowCall;
};

/** How a wire call ended: an outcome, or why it never started. */
type WireSettled =
	| {
			readonly kind: 'outcome';
			readonly workflowId: string;
			readonly outcome: WorkflowCallOutcome;
	  }
	| { readonly kind: 'error'; readonly text: string };

/** A call aborted while it waits in the queue never starts. */
const STOPPED_IN_QUEUE: WorkflowCallOutcome = {
	status: 'stopped',
	result: 'The call was stopped.',
	usage: [],
	elapsedMs: 0,
};

const abortSignalOf = (ctx: ToolHandlerContext): AbortSignal | undefined =>
	'signal' in ctx && ctx.signal instanceof AbortSignal
		? ctx.signal
		: undefined;

const buildDescription = (workflowId: string, description: string): string => {
	const text = description.trim();

	return text.length > 0
		? text
		: `Run the saved workflow «${workflowId}» on a task and return its result.`;
};

const gateList = (outcome: WorkflowCallOutcome): string =>
	(outcome.gates ?? []).map((gate) => gate.label).join(', ');

/**
 * What the calling agent reads, and what a wire call puts on `error`. A
 * gate, a failure or a refusal is an `Error:` line; usage is not here (it
 * is cost, not context).
 */
const workflowCallToolText = (
	workflowId: string,
	outcome: WorkflowCallOutcome,
): string => {
	const notes = [
		...(outcome.asks ?? []).map(
			(ask) =>
				`ask_user was answered for the workflow (no person): ${ask}`,
		),
		...(outcome.denied ?? []).map(
			(denial) =>
				`Tool ${denial.toolId} was denied in the workflow: ${denial.summary}`,
		),
	];
	const withNotes = (text: string): string =>
		notes.length === 0 ? text : `${text}\n\n${notes.join('\n')}`;

	switch (outcome.status) {
		case 'finished':
			return withNotes(outcome.result);
		case 'needs-input':
			return withNotes(
				outcome.sessionLabel !== undefined
					? `Error: workflow ${workflowId} stopped at ${gateList(outcome)}, which needs a person. Session ${outcome.sessionLabel} is kept; open it to continue.`
					: `Error: workflow ${workflowId} stopped at ${gateList(outcome)}, which needs a person. It ran without a session, so it cannot be continued.`,
			);
		case 'stopped':
			return `Error: workflow ${workflowId} was stopped before it finished.`;
		case 'refused':
			return `Error: ${outcome.result}`;
		case 'failed':
		case 'timeout':
			return withNotes(
				`Error: workflow ${workflowId} failed: ${outcome.result}`,
			);
	}
};

const usageText = (outcome: WorkflowCallOutcome): string =>
	outcome.usage
		.map(
			(record) =>
				`${record.model} ${String(record.inputTokens ?? '?')} in / ${String(record.outputTokens ?? '?')} out`,
		)
		.join(', ');

/** The `progress` line when a call ends: how, how long, what it cost. */
const settleLine = (workflowId: string, outcome: WorkflowCallOutcome): string =>
	[
		`${workflowId}: ${outcome.status}`,
		`${(outcome.elapsedMs / 1000).toFixed(1)}s`,
		...(outcome.usage.length > 0 ? [usageText(outcome)] : []),
	].join(' · ');

/** The Finish of a wire call that finished; `undefined` otherwise. */
const finishOf = (settled: WireSettled): WorkflowCallFinish | undefined =>
	settled.kind === 'outcome' && settled.outcome.status === 'finished'
		? settled.outcome.finish
		: undefined;

/**
 * Call another saved workflow (epic 57). Tool face: a parent agent calls
 * `tool` with a task. Wire face: each value on `task` is one call; the
 * Finish value comes out on `result`, a failure on `error`. Either way the
 * task goes into the workflow's Chat Input and the workflow runs in its own
 * runtime and session. Both faces share one queue.
 */
export const workflowCallNode = defineReactiveNode({
	type: 'common-workflow-call',
	displayName: 'Workflow call',
	category: 'Flow',
	description: `
Call another saved workflow. Wire **tool** into an agent's **tools**, or send a **task** on the wire. The task goes into the workflow's Chat Input; its first Finish value is returned (**result**). A review gate inside ends the call and names the session to open.
`.trim(),
	requires: ['workflowCall'] as const,
	// Own work-log card: the first frame closes the caller's visit.
	feedVisitBoundary: true,
	uiSchema: [] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const workflowId = makeInput<string>('workflowId', {
			name: 'workflowId',
			description: 'Workflow id to call.',
			wireType: 'string',
			inline: 'text',
			defaultValue: '',
		});
		const name = makeInput<string>('name', {
			name: 'name',
			description: 'The tool name the calling agent sees.',
			wireType: 'string',
			inline: 'text',
			defaultValue: DEFAULT_NAME,
		});
		const description = makeInput<string>('description', {
			name: 'description',
			description: 'What the workflow does and what to put in the task.',
			wireType: 'string',
			inline: 'text-multiline',
			defaultValue: '',
		});
		const keepSession = makeInput<boolean>('keepSession', {
			name: 'keepSession',
			description: 'Keep each call as a session you can open.',
			wireType: 'boolean',
			inline: 'boolean',
			defaultValue: true,
		});
		// A turn input: it never gates start, and each value is one call.
		const task = makeInput<string | ChatCompletionUserTurn>('task', {
			name: 'task',
			description: 'Each value is one call.',
			wireType: ['string', 'user-turn'],
			defaultValue: '',
		});

		const lines$ = new Subject<string>();
		const progress$ = statefulObservable({
			input: lines$,
			mapOperator: concatMap,
			loader: (line: string) => of(line),
		});
		// One call at a time over both faces, in call order, like Loop handle.
		let queue: Promise<unknown> = Promise.resolve();
		// Calls in flight. Teardown (Stop) aborts them even when the caller
		// passed no signal (Tool invoke), so no inner run outlives the run.
		const running = new Set<AbortController>();

		const enqueue = (
			target: CallTarget,
			taskText: string,
			controller: AbortController,
		): Promise<WorkflowCallOutcome> => {
			running.add(controller);
			const run = queue.then(async () => {
				if (controller.signal.aborted) {
					return STOPPED_IN_QUEUE;
				}
				const outcome = await target.callWorkflow({
					workflowId: target.workflowId,
					task: taskText,
					keepSession: target.keepSession,
					signal: controller.signal,
					onStarted: (started) => {
						lines$.next(
							`${target.workflowId}: started${started.sessionLabel !== undefined ? ` · session ${started.sessionLabel}` : ''}`,
						);
					},
				});
				lines$.next(settleLine(target.workflowId, outcome));
				return outcome;
			});
			queue = run.catch(() => undefined);
			const done = (): void => {
				running.delete(controller);
			};
			void run.then(done, done);
			return run;
		};

		/** One wire call. Unsubscribing (Stop, new settings) aborts it. */
		const wireCall = (
			target: CallTarget,
			taskText: string,
		): Observable<WireSettled> =>
			new Observable<WireSettled>((subscriber) => {
				const controller = new AbortController();
				const settle = (settled: WireSettled): void => {
					subscriber.next(settled);
					subscriber.complete();
				};
				void enqueue(target, taskText, controller).then(
					(outcome) => {
						settle({
							kind: 'outcome',
							workflowId: target.workflowId,
							outcome,
						});
					},
					(error: unknown) => {
						settle({
							kind: 'error',
							text: `Error: workflow ${target.workflowId} failed: ${String(error)}`,
						});
					},
				);

				return () => {
					controller.abort();
				};
			});

		const tool$ = combineInputs(
			[workflowId, name, description, keepSession, ctx],
			([
				workflowIdValue,
				nameValue,
				descriptionValue,
				keepSessionValue,
				ec,
			]): readonly ToolHandle[] => {
				const target = workflowIdValue.trim();
				const toolName =
					nameValue.trim().length > 0
						? nameValue.trim()
						: DEFAULT_NAME;

				const invoke = (
					args: Readonly<Record<string, unknown>>,
					toolCtx: ToolHandlerContext,
				): Promise<string> => {
					const taskText =
						typeof args['task'] === 'string' ? args['task'] : '';
					if (target.length === 0) {
						return Promise.resolve(NO_WORKFLOW_TEXT);
					}
					if (taskText.trim().length === 0) {
						return Promise.resolve(EMPTY_TASK_TEXT);
					}

					const controller = new AbortController();
					abortSignalOf(toolCtx)?.addEventListener(
						'abort',
						() => {
							controller.abort();
						},
						{ once: true },
					);
					return enqueue(
						{
							workflowId: target,
							keepSession: keepSessionValue,
							callWorkflow: ec.callWorkflow,
						},
						taskText,
						controller,
					).then((outcome) => workflowCallToolText(target, outcome));
				};

				return [
					{
						toolId: slugToolId(
							toolName,
							ec.nodeId,
							'workflow_call',
						),
						name: toolName,
						description: buildDescription(target, descriptionValue),
						inputSchema: {
							type: 'object',
							properties: {
								task: {
									type: 'string',
									description:
										'What to do, with everything the workflow needs to know.',
								},
							},
							required: ['task'],
							additionalProperties: false,
						},
						longRunning: true,
						invoke,
					},
				];
			},
		).pipeValue(
			finalize(() => {
				for (const controller of running) {
					controller.abort();
				}
			}),
		);

		// Settings start the wire face; each `task` value after that is one
		// call (the feedback-turn pattern: no withLatestFrom).
		const wire$ = combineInputs(
			[workflowId, keepSession, ctx],
			([workflowIdValue, keepSessionValue, ec]): CallTarget => ({
				workflowId: workflowIdValue.trim(),
				keepSession: keepSessionValue,
				callWorkflow: ec.callWorkflow,
			}),
		).pipeValue(
			switchMap((target) =>
				task.value$.pipe(
					map((value) => coerceChatUserTurn(value).text),
					// The default (nothing sent yet) is no call.
					filter((text) => text.trim().length > 0),
					concatMap((text): Observable<WireSettled> =>
						target.workflowId.length === 0
							? of({ kind: 'error', text: NO_WORKFLOW_TEXT })
							: wireCall(target, text),
					),
				),
			),
		);
		const result$ = wire$.pipeValue(
			map(finishOf),
			filter((finish) => finish !== undefined),
			map((finish) => finish.value),
		);
		const finish$ = wire$.pipeValue(
			map(finishOf),
			filter((finish) => finish !== undefined),
			map((finish) => finish.label),
		);
		const error$ = wire$.pipeValue(
			filter((settled) => finishOf(settled) === undefined),
			map((settled) =>
				settled.kind === 'error'
					? settled.text
					: workflowCallToolText(settled.workflowId, settled.outcome),
			),
		);

		return {
			inputs: [workflowId, name, description, keepSession, task],
			outputs: [
				configureOutput('tool', tool$, {
					name: 'tool',
					description: 'Wire into the `tools` input of an agent.',
					wireType: TOOL_HANDLE_WIRE_TYPE,
				}),
				configureOutput('progress', progress$, {
					name: 'progress',
					description:
						'Call start and end lines (status, time, tokens).',
					wireType: 'string',
					feed: { role: 'progress' },
				}),
				configureOutput('result', result$, {
					name: 'result',
					description: 'The Finish value of a wire call, as is.',
					wireType: 'any',
					feed: { role: 'result' },
				}),
				configureOutput('finish', finish$, {
					name: 'finish',
					description: 'Which Finish fired: its label, else its id.',
					wireType: 'string',
					feed: { role: 'none' },
				}),
				configureOutput('error', error$, {
					name: 'error',
					description: 'Why a wire call did not finish.',
					wireType: 'string',
				}),
			],
		};
	},
});
