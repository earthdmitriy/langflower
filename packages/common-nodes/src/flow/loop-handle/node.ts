import {
	defineReactiveNode,
	TOOL_HANDLE_WIRE_TYPE,
	type ToolHandle,
	type ToolHandlerContext,
} from '@langflower/node-sdk';
import { statefulObservable } from '@rx-evo/stateful-observable';
import { concatMap, finalize, Observable, Subject, take } from 'rxjs';
import { slugToolId } from '../../tools/slug-tool-id.js';
import { skipSyncReplay } from '../skip-sync-replay.js';

const DEFAULT_NAME = 'Loop handle';
const STOPPED_TEXT = 'Error: Loop handle was stopped before it answered.';
const ABORTED_TEXT = 'Error: Tool aborted.';
const EMPTY_TASK_TEXT = 'Error: Loop handle requires a non-empty task.';

type Call = {
	readonly task: string;
	/** Settles the tool promise once; later calls are ignored. */
	readonly settle: (text: string) => void;
};

const stringifyResult = (value: unknown): string => {
	if (typeof value === 'string') {
		return value;
	}

	try {
		return JSON.stringify(value) ?? '';
	} catch {
		return String(value);
	}
};

const abortSignalOf = (ctx: ToolHandlerContext): AbortSignal | undefined =>
	'signal' in ctx && ctx.signal instanceof AbortSignal
		? ctx.signal
		: undefined;

const buildDescription = (name: string, description: string): string => {
	const text = description.trim();

	return text.length > 0
		? text
		: `Run the «${name}» pipeline on a task and return its result.`;
};

/**
 * Call/return boundary on the canvas (epic 52). A parent agent calls the
 * `tool` output as a tool. Each call emits the task on `task`, runs whatever
 * the author drew between `task` and `taskResult`, and returns the first
 * value that arrives on `taskResult` as the tool result.
 *
 * One call is in flight at a time. `taskResult` is a turn input (merge, with
 * a default), so it never gates start: the chain only runs after a call.
 */
export const loopHandleNode = defineReactiveNode({
	type: 'common-loop-handle',
	displayName: 'Loop handle',
	category: 'Flow',
	description: `
A call/return boundary. Wire **tool** into an agent's **tools**. When the agent calls it, the call is emitted on **task**.

Draw any chain between **task** and **taskResult**: agents, review gates, test gates, branches. The first value that reaches **taskResult** is returned to the caller.

Deliver exactly one value per call. Join parallel branches before **taskResult** with a node that waits for all of them.
`.trim(),
	// Own work-log card: the first frame closes the caller's visit.
	feedVisitBoundary: true,
	uiSchema: [] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const name = makeInput<string>('name', {
			name: 'name',
			description: 'The tool name the calling agent sees.',
			wireType: 'string',
			inline: 'text',
			defaultValue: DEFAULT_NAME,
		});
		const description = makeInput<string>('description', {
			name: 'description',
			description:
				'Tells the calling agent what this pipeline does and what to put in the task.',
			wireType: 'string',
			inline: 'text-multiline',
			defaultValue: '',
		});
		const taskResult = makeInput<string>('taskResult', {
			name: 'taskResult',
			description:
				'Wire the end of the chain here. The first value after a call is its result.',
			wireType: 'string',
			multi: 'merge',
			defaultValue: '',
			feed: { role: 'result' },
		});

		const calls$ = new Subject<Call>();
		const pending = new Set<Call>();

		const settleAll = (text: string): void => {
			for (const call of [...pending]) {
				call.settle(text);
			}
		};

		const runCall = (call: Call): Observable<string> =>
			new Observable<string>((subscriber) => {
				// Listen before emitting so a synchronous chain is not missed.
				// Replayed values belong to the previous call.
				const waiting = skipSyncReplay(taskResult.value$)
					.pipe(take(1))
					.subscribe((value) => {
						call.settle(stringifyResult(value));
						subscriber.complete();
					});
				subscriber.next(call.task);

				return () => {
					waiting.unsubscribe();
					call.settle(STOPPED_TEXT);
				};
			});

		const task$ = statefulObservable({
			input: calls$.pipe(
				finalize(() => {
					settleAll(STOPPED_TEXT);
				}),
			),
			mapOperator: concatMap,
			loader: runCall,
		});

		const enqueue = (
			args: Readonly<Record<string, unknown>>,
			toolCtx: ToolHandlerContext,
		): Promise<string> => {
			const task = typeof args['task'] === 'string' ? args['task'] : '';

			if (task.trim().length === 0) {
				return Promise.resolve(EMPTY_TASK_TEXT);
			}

			return new Promise<string>((resolve) => {
				let settled = false;
				const call: Call = {
					task,
					settle: (text) => {
						if (settled) {
							return;
						}

						settled = true;
						pending.delete(call);
						resolve(text);
					},
				};

				pending.add(call);
				abortSignalOf(toolCtx)?.addEventListener(
					'abort',
					() => {
						call.settle(ABORTED_TEXT);
					},
					{ once: true },
				);
				calls$.next(call);
			});
		};

		const tool$ = combineInputs(
			[name, description, ctx],
			([nameValue, descriptionValue, ec]): readonly ToolHandle[] => {
				const toolName =
					nameValue.trim().length > 0
						? nameValue.trim()
						: DEFAULT_NAME;

				return [
					{
						toolId: slugToolId(toolName, ec.nodeId, 'loop_handle'),
						name: toolName,
						description: buildDescription(
							toolName,
							descriptionValue,
						),
						inputSchema: {
							type: 'object',
							properties: {
								task: {
									type: 'string',
									description:
										'What to do, with everything the pipeline needs to know.',
								},
							},
							required: ['task'],
							additionalProperties: false,
						},
						longRunning: true,
						invoke: enqueue,
					},
				];
			},
		);

		return {
			inputs: [name, description, taskResult],
			outputs: [
				configureOutput('tool', tool$, {
					name: 'tool',
					description:
						'The callable pipeline. Wire it into the `tools` input of the agent that may call it.',
					wireType: TOOL_HANDLE_WIRE_TYPE,
				}),
				configureOutput('task', task$, {
					name: 'task',
					description:
						'One emission per call. Wire it into the start of the chain.',
					wireType: 'string',
					feed: { role: 'progress' },
				}),
				// Keeps `taskResult` pulled. Without a subscriber on it the chain
				// is never demanded, so nothing subscribes to `task` and a call
				// would wait forever (see REACTIVITY: sampled-input dependency).
				configureOutput('result', taskResult, {
					name: 'result',
					description:
						'Passthrough of taskResult. Hidden; it only keeps the chain pulled.',
					wireType: 'string',
					hidden: true,
					feed: { role: 'none' },
				}),
			],
		};
	},
});
