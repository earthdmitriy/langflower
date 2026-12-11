import {
	defineReactiveNode,
	TOOL_HANDLE_WIRE_TYPE,
	type CapabilityWorkflowCall,
	type HeldWorkflowCall,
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
const EMPTY_TASK_TEXT =
	'Error: Workflow call needs a task, or a call to continue with a reply.';
const CALL_RESTART_SENTENCE =
	'The call was stopped. Call again with a new task to start a fresh session; this session is not resumed.';
const withoutSteerPause = (text: string): string =>
	text
		.replace(
			/(?:Retry budget exhausted; )?paused for Steer or Resume\.?/gi,
			'',
		)
		.replace(/\s{2,}/g, ' ')
		.replace(/\s+\./g, '.')
		.trim();

const isSteerPause = (text: string): boolean =>
	/paused for Steer or Resume/i.test(text);

/** What one call needs from the node's settings. */
type CallTarget = {
	readonly workflowId: string;
	readonly keepSession: boolean;
	readonly callWorkflow: CapabilityWorkflowCall;
	/** The agent that invoked a tool-face call. A wire has none. */
	readonly callerNodeId?: string;
	/**
	 * Unused. The called workflow's own wire is its Langflower Tools bus.
	 */
	readonly langflowerTools: boolean;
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

/**
 * A held call waits for the calling agent to answer an inner `ask_user`:
 * list each question with the exact arguments that answer it.
 */
const heldCallText = (
	workflowId: string,
	callId: string,
	outcome: WorkflowCallOutcome,
): string =>
	[
		`Workflow ${workflowId} (call "${callId}"): ${outcome.result}`,
		'Answer it yourself (call ask_user first if a person should weigh in), then call this tool again:',
		...(outcome.questions ?? []).flatMap((question) => [
			'',
			`Agent ${question.nodeId} asks: ${question.question}`,
			`- { "call": "${callId}", "node": "${question.nodeId}", "answer": "<your answer>" }`,
		]),
	].join('\n');

const stringArg = (
	args: Readonly<Record<string, unknown>>,
	key: string,
): string | undefined => {
	const value = args[key];
	return typeof value === 'string' ? value : undefined;
};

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
		...(outcome.approved ?? []).map(
			(label) =>
				`Review gate ${label} was approved automatically (a called workflow has no person for it).`,
		),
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
	const stopped = (kind: 'failed' | 'stalled', reason: string): string => {
		const detail = reason.endsWith('.') ? reason : `${reason}.`;
		return `Error: workflow ${workflowId} ${kind}: ${detail} ${CALL_RESTART_SENTENCE}`;
	};

	switch (outcome.status) {
		case 'finished':
			return withNotes(outcome.result);
		case 'needs-input':
			return withNotes(
				`Error: workflow ${workflowId} waits for input: ${outcome.result}`,
			);
		case 'stopped':
			return `Error: workflow ${workflowId} was stopped before it finished.`;
		case 'refused':
			return `Error: ${outcome.result}`;
		case 'stalled':
			return stopped('stalled', outcome.result);
		case 'failed':
			if (isSteerPause(outcome.result)) {
				return stopped('failed', withoutSteerPause(outcome.result));
			}
			return withNotes(
				`Error: workflow ${workflowId} failed: ${outcome.result}`,
			);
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
 * `tool` with a task; a call that waits on an inner `ask_user` is held,
 * and the agent continues it with an answer. Inner review gates are
 * approved. Wire face: each value on `task` is one call; the
 * Finish value comes out on `result`, a failure on `error`. Either way the
 * task goes into the workflow's Chat Input and the workflow runs in its own
 * runtime and session. Both faces share one queue.
 */
export const workflowCallNode = defineReactiveNode({
	type: 'common-workflow-call',
	displayName: 'Workflow call',
	category: 'Flow',
	description: `
Call another saved workflow. Wire **tool** into an agent's **tools**, or send a **task** on the wire. The task goes into the workflow's Chat Input; its first Finish value is returned (**result**). Review gates inside are approved automatically. Through **tool**, the calling agent answers an ask_user inside.
`.trim(),
	requires: ['workflowCall', 'liveTools'] as const,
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

		// Calls that wait for the calling agent's decision, by call id.
		const held = new Map<string, HeldWorkflowCall>();
		let heldCount = 0;

		const enqueue = (
			workflowIdValue: string,
			controller: AbortController,
			call: (signal: AbortSignal) => Promise<WorkflowCallOutcome>,
		): Promise<WorkflowCallOutcome> => {
			running.add(controller);
			const run = queue.then(async () => {
				if (controller.signal.aborted) {
					return STOPPED_IN_QUEUE;
				}
				const outcome = await call(controller.signal);
				lines$.next(settleLine(workflowIdValue, outcome));
				return outcome;
			});
			queue = run.catch(() => undefined);
			const done = (): void => {
				running.delete(controller);
			};
			void run.then(done, done);
			return run;
		};

		/** Start one call of `target` with `taskText`. */
		const startCall =
			(
				target: CallTarget,
				taskText: string,
				onHold?: (call: HeldWorkflowCall) => void,
			) =>
			(signal: AbortSignal): Promise<WorkflowCallOutcome> =>
				target.callWorkflow({
					workflowId: target.workflowId,
					task: taskText,
					keepSession: target.keepSession,
					...(target.callerNodeId !== undefined
						? { callerNodeId: target.callerNodeId }
						: {}),
					signal,
					onStarted: (started) => {
						lines$.next(
							`${target.workflowId}: started${started.sessionLabel !== undefined ? ` · session ${started.sessionLabel}` : ''}`,
						);
					},
					onProgress: (line) => {
						lines$.next(line);
					},
					...(onHold !== undefined ? { onHold } : {}),
				});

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
				void enqueue(
					target.workflowId,
					controller,
					startCall(target, taskText),
				).then(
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
					const taskText = stringArg(args, 'task') ?? '';
					const callId = (stringArg(args, 'call') ?? '').trim();
					if (target.length === 0) {
						return Promise.resolve(NO_WORKFLOW_TEXT);
					}
					if (callId.length === 0 && taskText.trim().length === 0) {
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

					if (callId.length > 0) {
						const call = held.get(callId);
						const nodeId = (stringArg(args, 'node') ?? '').trim();
						const answer = (stringArg(args, 'answer') ?? '').trim();
						if (call === undefined) {
							const waiting = [...held.keys()].join(', ');
							return Promise.resolve(
								`Error: no call "${callId}" waits for an answer. Waiting: ${waiting.length > 0 ? waiting : '(none)'}.`,
							);
						}
						if (nodeId.length === 0 || answer.length === 0) {
							return Promise.resolve(
								`Error: continue call "${callId}" with the node that asks and your answer.`,
							);
						}
						return enqueue(target, controller, (signal) =>
							call.reply({ nodeId, text: answer }, signal),
						).then((outcome) => {
							if (outcome.status === 'needs-input') {
								return heldCallText(target, callId, outcome);
							}
							held.delete(callId);
							return workflowCallToolText(target, outcome);
						});
					}

					let heldCall: HeldWorkflowCall | undefined;
					const callerNodeId = toolCtx.nodeId ?? ec.nodeId;
					return enqueue(
						target,
						controller,
						startCall(
							{
								workflowId: target,
								keepSession: keepSessionValue,
								callWorkflow: ec.callWorkflow,
								langflowerTools: false,
								...(callerNodeId !== undefined
									? { callerNodeId }
									: {}),
							},
							taskText,
							(call) => {
								heldCall = call;
							},
						),
					).then((outcome) => {
						if (heldCall === undefined) {
							return workflowCallToolText(target, outcome);
						}
						heldCount += 1;
						const id = `call-${String(heldCount)}`;
						held.set(id, heldCall);
						return heldCallText(target, id, outcome);
					});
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
										'Start a call: what to do, with everything the workflow needs to know.',
								},
								call: {
									type: 'string',
									description:
										'Continue a call that waits for an answer (its id from the earlier result).',
								},
								node: {
									type: 'string',
									description:
										'With call: the node whose question you answer.',
								},
								answer: {
									type: 'string',
									description: 'With call: your answer.',
								},
							},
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
				for (const call of held.values()) {
					void call.close();
				}
				held.clear();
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
				// A wire has no calling agent, so nothing consents for it.
				langflowerTools: false,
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
