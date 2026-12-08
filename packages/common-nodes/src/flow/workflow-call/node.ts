import {
	defineReactiveNode,
	TOOL_HANDLE_WIRE_TYPE,
	type ToolHandle,
	type ToolHandlerContext,
	type WorkflowCallOutcome,
} from '@langflower/node-sdk';
import { statefulObservable } from '@rx-evo/stateful-observable';
import { concatMap, finalize, of, Subject } from 'rxjs';
import { slugToolId } from '../../tools/slug-tool-id.js';

const DEFAULT_NAME = 'Workflow call';
const NO_WORKFLOW_TEXT = 'Error: Workflow call has no workflowId set.';
const EMPTY_TASK_TEXT = 'Error: Workflow call requires a non-empty task.';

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
 * What the calling agent reads. A gate, a failure or a refusal is an
 * `Error:` line; usage is not here (it is cost, not context).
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

/**
 * Call another saved workflow as a tool (epic 57, tool face). A parent agent
 * calls `tool` with a task; the task goes into the workflow's Chat Input,
 * the workflow runs in its own runtime and session, and its first Finish
 * value is the tool result.
 */
export const workflowCallNode = defineReactiveNode({
	type: 'common-workflow-call',
	displayName: 'Workflow call',
	category: 'Flow',
	description: `
Call another saved workflow as a tool. Wire **tool** into an agent's **tools**. The task goes into the workflow's Chat Input; its first Finish value is returned. A review gate inside ends the call and names the session to open.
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

		const lines$ = new Subject<string>();
		const progress$ = statefulObservable({
			input: lines$,
			mapOperator: concatMap,
			loader: (line: string) => of(line),
		});
		// One call at a time, in call order, like Loop handle.
		let queue: Promise<unknown> = Promise.resolve();
		// Calls in flight. Teardown (Stop) aborts them even when the caller
		// passed no signal (Tool invoke), so no inner run outlives the run.
		const running = new Set<AbortController>();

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
					const task =
						typeof args['task'] === 'string' ? args['task'] : '';
					if (target.length === 0) {
						return Promise.resolve(NO_WORKFLOW_TEXT);
					}
					if (task.trim().length === 0) {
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
					running.add(controller);
					const run = queue.then(async () => {
						const outcome = await ec.callWorkflow({
							workflowId: target,
							task,
							keepSession: keepSessionValue,
							signal: controller.signal,
							onStarted: (started) => {
								lines$.next(
									`${target}: started${started.sessionLabel !== undefined ? ` · session ${started.sessionLabel}` : ''}`,
								);
							},
						});
						lines$.next(settleLine(target, outcome));
						return workflowCallToolText(target, outcome);
					});
					queue = run.catch(() => undefined);
					const done = (): void => {
						running.delete(controller);
					};
					void run.then(done, done);
					return run;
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

		return {
			inputs: [workflowId, name, description, keepSession],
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
			],
		};
	},
});
