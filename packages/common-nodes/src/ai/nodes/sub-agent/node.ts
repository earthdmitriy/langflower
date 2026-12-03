import { LLM_PORT_DESCRIPTIONS } from '../../features/llm-session/llm-port-descriptions.js';
import type {
	ChatCompletionMessage,
	CreateChatCompletionStream,
} from '../../features/chat-completion-stream.js';
import {
	defineLlmNode,
	isLlmUsageRecord,
	isSteerControlPayload,
	toLlmRecoveryPortValue,
	toLlmUsagePortValue,
	type LlmUsageRecord,
} from '@langflower/node-sdk/llm';
import {
	TOOL_HANDLE_WIRE_TYPE,
	type NodeStateHook,
	type NodeStateJson,
	type ToolHandle,
	type ToolHandlerContext,
} from '@langflower/node-sdk';
import {
	readUsageOnlyState,
	usageLogToJson,
} from '../../features/llm-session/usage-state.js';
import { randomUUID } from 'node:crypto';
import {
	catchError,
	concat,
	concatMap,
	defer,
	filter,
	firstValueFrom,
	map,
	merge,
	mergeMap,
	Observable,
	of,
	Subject,
	take,
	tap,
	TimeoutError,
} from 'rxjs';
import { statefulObservable } from '@rx-evo/stateful-observable';
import { llmPanelUiSchema } from '../../features/ui-schema/llm-panel-ui-schema.js';
import { insertReasoningEffortAfterModel } from '../../features/ui-schema/llm-reasoning-effort-ui-schema.js';
import { llmCompactionUiSchema } from '../../features/ui-schema/llm-compaction-ui-schema.js';
import { llmRecoveryUiSchema } from '../../features/ui-schema/llm-recovery-ui-schema.js';
import { toolLogPortValue } from '../../features/llm-loop/run-llm-loop.js';
import { slugToolId } from '../../../tools/slug-tool-id.js';
import {
	assembleLlmAgentInventoryContext,
	appendToolInventory,
	demuxByKind,
	withForeman,
	withTurnActivity,
	type LlmAgentInventoryContext,
} from '../../features/llm-session/llm-session-shell.js';
import {
	briefingEvents,
	createForemanAttachments,
	foremanIdentityOf,
} from '../../features/foreman-link/attach-foreman.js';
import {
	runAgentLoop,
	type ToolLoopChunk,
} from '../../features/llm-loop/run-agent-loop.js';
import {
	createScriptedFactory,
	parseScriptedTurns,
	type ScriptedTurn,
} from '../../features/scripted-chat-completion-stream.js';

type InvokeTurn = {
	readonly requestId: string;
	readonly task: string;
	readonly skillId: string;
};

type SubAgentChunk =
	| ToolLoopChunk
	| {
			readonly kind: 'invokeDone';
			readonly requestId: string;
			readonly text: string;
	  };

type SubAgentContext = LlmAgentInventoryContext & {
	readonly factory: CreateChatCompletionStream;
	readonly scriptedTurns: readonly ScriptedTurn[] | undefined;
	readonly nodeId: string;
	readonly displayName: string;
	readonly inspectorDescription: string;
	readonly skillIds: readonly string[];
};

const normalizeSkillIds = (raw: unknown): readonly string[] => {
	if (!Array.isArray(raw)) {
		return [];
	}

	return raw
		.map((entry) => String(entry ?? '').trim())
		.filter((entry) => entry.length > 0);
};

const formatSpecialistHandleName = (displayName: string): string =>
	`${displayName}(subagent)`;

const formatSpawnUserContent = (task: string, skillId: string): string => {
	if (skillId.length === 0) {
		return task;
	}

	return `[skill:${skillId}]\n${task}`;
};

/** Starting point for the author; also what an unset param means. */
const DEFAULT_DESCRIPTION =
	'General-purpose specialist. Use it for a self-contained task, such as research, analysis or a scoped change, that would otherwise fill your own context.';

const buildSpecialistDescription = (
	name: string,
	description: string,
	skillIds: readonly string[],
): string => {
	const usage = [
		`${name} is a canvas Sub-Agent — a separate specialist agent, not a regular tool (not files, shell, or MCP).`,
		'Call this tool to delegate a task; the specialist runs its own model and tools and returns a text result.',
		'Do not try to do this specialist work yourself when this tool is the right owner.',
		...(skillIds.length > 0 ? [`Skills: ${skillIds.join(', ')}.`] : []),
		'Required argument: task — the assignment for this Sub-Agent.',
	].join(' ');

	// What it is good for comes first: the caller picks a specialist by it.
	return [description.trim(), usage]
		.filter((part) => part.length > 0)
		.join('\n\n');
};

const buildSpecialistInputSchema = (skillIds: readonly string[]): object => {
	const properties: Record<string, object> = {
		task: {
			type: 'string',
			description: 'Task to delegate to this Sub-Agent specialist',
		},
	};

	if (skillIds.length > 0) {
		properties.skillId = {
			type: 'string',
			enum: [...skillIds],
			description:
				'Optional skill announced by this Sub-Agent Inspector selector',
		};
	}

	return {
		type: 'object',
		properties,
		required: ['task'],
	};
};

const resolveTurnFactory = (
	context: SubAgentContext,
): CreateChatCompletionStream => {
	if (context.scriptedTurns !== undefined) {
		return createScriptedFactory(context.scriptedTurns);
	}

	return context.factory;
};

const chatConfigError = (
	providerId: string,
	model: string,
	scripted: boolean,
): string | undefined => {
	if (scripted) {
		return undefined;
	}

	if (providerId.trim().length === 0) {
		return 'Error: Provider is required for Sub-Agent chat';
	}

	if (model.trim().length === 0) {
		return 'Error: Model is required for Sub-Agent chat';
	}

	return undefined;
};

const EMPTY_INVOKE_RESULT = 'Error: Sub-Agent returned no content';

const finalizeInvokeText = (
	responseText: string,
	lastDraft: string,
	lastReasoning: string,
): string => {
	if (responseText.trim().length > 0) {
		return responseText;
	}

	if (lastDraft.trim().length > 0) {
		return lastDraft;
	}

	if (lastReasoning.trim().length > 0) {
		return lastReasoning;
	}

	return EMPTY_INVOKE_RESULT;
};

const seedInvokeHistory = (
	history: readonly ChatCompletionMessage[],
	context: SubAgentContext,
): readonly ChatCompletionMessage[] => {
	const system: ChatCompletionMessage = {
		role: 'system',
		content: appendToolInventory(
			context.effectiveSystemPrompt,
			context.getTools?.() ?? context.tools,
		),
	};

	if (history.length === 0) {
		return [system];
	}

	if (history[0]?.role === 'system') {
		return [system, ...history.slice(1)];
	}

	return [system, ...history];
};

const reduceInvokeHistory = (
	history: readonly ChatCompletionMessage[],
	chunk: SubAgentChunk,
): readonly ChatCompletionMessage[] => {
	if (chunk.kind === 'historySync') {
		return [...chunk.messages];
	}

	if (chunk.kind === 'invokeDone' && chunk.text.trim().length > 0) {
		return [...history, { role: 'assistant', content: chunk.text }];
	}

	return history;
};

const runSubAgentTurn = (
	context: SubAgentContext,
	turn: InvokeTurn,
	history: readonly ChatCompletionMessage[],
): Observable<SubAgentChunk> => {
	const fail = (text: string): Observable<SubAgentChunk> =>
		of(
			{ kind: 'response' as const, text },
			{
				kind: 'invokeDone' as const,
				requestId: turn.requestId,
				text,
			},
		);

	const scripted = context.scriptedTurns !== undefined;
	const factory = resolveTurnFactory(context);

	const configError = chatConfigError(
		context.providerId,
		context.model,
		scripted,
	);
	if (configError !== undefined) {
		return fail(configError);
	}

	const userContent = formatSpawnUserContent(turn.task, turn.skillId);
	let lastDraft = '';
	let lastReasoning = '';

	return concat(
		of({
			kind: 'historySync' as const,
			messages: [
				...history,
				{
					role: 'user' as const,
					content: userContent,
				},
			],
		}),
		runAgentLoop({
			factory,
			providerId: scripted
				? context.providerId.trim() || 'scripted'
				: context.providerId,
			model: scripted
				? context.model.trim() || 'scripted'
				: context.model,
			messages: [...history, { role: 'user', content: userContent }],
			tools: context.tools,
			...(context.getTools !== undefined
				? { getTools: context.getTools }
				: {}),
			toolCtx: context.toolCtx,
			maxIterations: context.maxIterations,
			compaction: context.compaction,
			recovery: context.recovery,
			...(context.reasoningEffort !== undefined
				? { reasoningEffort: context.reasoningEffort }
				: {}),
			...(context.requestPermission !== undefined
				? { requestPermission: context.requestPermission }
				: {}),
			...(context.steerControl$ !== undefined
				? { steerControl$: context.steerControl$ }
				: {}),
			...(context.foreman !== undefined
				? { foreman: context.foreman }
				: {}),
			...(context.handover !== undefined
				? { handover: context.handover }
				: {}),
		}).pipe(
			mergeMap((chunk): Observable<SubAgentChunk> => {
				if (chunk.kind === 'reasoning' && chunk.text.length > 0) {
					lastReasoning += chunk.text;
				}

				if (chunk.kind === 'draftResponse' && chunk.text.length > 0) {
					lastDraft += chunk.text;
				}

				if (chunk.kind !== 'response') {
					return of(chunk);
				}

				const text = finalizeInvokeText(
					chunk.text,
					lastDraft,
					lastReasoning,
				);

				return of(
					{ kind: 'response' as const, text },
					{
						kind: 'invokeDone' as const,
						requestId: turn.requestId,
						text,
					},
				);
			}),
			catchError((error: unknown) => {
				const text =
					error instanceof Error
						? `Error: ${error.message}`
						: 'Error: Sub-Agent turn failed.';
				return fail(text);
			}),
		),
	);
};

/** Wall-clock until the inner completes — not `timeout({ first })`, which
 *  is satisfied by `historySync` and would never abort a hung generator. */
const withInvokeDeadline = <T>(
	source: Observable<T>,
	timeoutMs: number,
): Observable<T> =>
	new Observable<T>((subscriber) => {
		const handle = setTimeout(() => {
			subscriber.error(new TimeoutError());
		}, timeoutMs);
		const inner = source.subscribe({
			next: (value) => {
				subscriber.next(value);
			},
			error: (err: unknown) => {
				clearTimeout(handle);
				subscriber.error(err);
			},
			complete: () => {
				clearTimeout(handle);
				subscriber.complete();
			},
		});
		return () => {
			clearTimeout(handle);
			inner.unsubscribe();
		};
	});

const parseInvokeTurn = (
	raw: unknown,
	skillIds: readonly string[],
):
	| { readonly ok: true; readonly turn: InvokeTurn }
	| { readonly ok: false; readonly text: string } => {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
		return {
			ok: false,
			text: 'Error: Sub-Agent invoke payload is invalid.',
		};
	}

	const record = raw as Readonly<Record<string, unknown>>;
	const requestId =
		typeof record.requestId === 'string' && record.requestId.length > 0
			? record.requestId
			: randomUUID();
	const task = typeof record.task === 'string' ? record.task.trim() : '';
	const skillId =
		typeof record.skillId === 'string' ? record.skillId.trim() : '';

	if (task.length === 0) {
		return {
			ok: false,
			text: 'Error: Sub-Agent requires a non-empty task.',
		};
	}

	if (skillId.length > 0 && !skillIds.includes(skillId)) {
		return {
			ok: false,
			text: `Error: Skill «${skillId}» is not announced by this Sub-Agent.`,
		};
	}

	return { ok: true, turn: { requestId, task, skillId } };
};

/**
 * Sub-Agent: ordinary OpenAI-compatible agent that announces one ToolHandle
 * on `subagent-registration`. Parent invoke runs this node's in-node loop.
 * @see docs/adr/README.md ADR-021
 */
export const subAgentNode = defineLlmNode({
	type: 'common-sub-agent',
	displayName: 'Sub-Agent',
	category: 'AI',
	description: `
A specialist agent on the canvas. Wire it into a parent agent's **tools** so the parent can delegate a task.

The specialist streams in its own work-log card. Set its name and skills, and describe what it is good for: the parent agent reads that to choose a specialist.
`.trim(),
	// Own work-log card: the first frame closes the caller's visit.
	feedVisitBoundary: true,
	uiSchema: [
		{
			field: 'name',
			type: 'string',
			label: 'Name',
			default: 'Sub-Agent',
		},
		{
			field: 'description',
			type: 'text-multiline',
			label: 'Subagent description',
			default: DEFAULT_DESCRIPTION,
		},
		{
			field: 'skillIds',
			type: 'tool-id-list',
			label: 'Skills',
			optionsSource: 'langflower.skills',
		},
		...insertReasoningEffortAfterModel(llmPanelUiSchema),
		...llmCompactionUiSchema,
		...llmRecoveryUiSchema,
	] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }, inventory) {
		const { tools, steerControl, foreman } = inventory;
		const systemPrompt = makeInput<string>('systemPrompt', {
			name: 'systemPrompt',
			description: LLM_PORT_DESCRIPTIONS.systemPrompt,
			wireType: 'string',
			inline: 'text-multiline',
			defaultValue: '',
		});

		const invoke$ = new Subject<{
			readonly context: SubAgentContext;
			readonly turn: InvokeTurn;
		}>();
		let latestContext: SubAgentContext | undefined;
		// The only state this node keeps: its history is a tool call on the
		// parent transcript. Usage persists as it arrives, even if a run stops.
		let usageLog: readonly LlmUsageRecord[] = [];
		const persisted$ = new Subject<NodeStateJson>();
		const recordUsage = (record: LlmUsageRecord): void => {
			usageLog = [...usageLog, toLlmUsagePortValue(record)];
			persisted$.next({ usage: usageLogToJson(usageLog) });
		};
		const state: NodeStateHook = {
			persist$: persisted$.asObservable(),
			restore: (incoming) => {
				if (incoming === null) {
					usageLog = [];
					return { ok: true };
				}

				const stored = readUsageOnlyState(incoming);
				if (stored === undefined) {
					return {
						ok: false,
						message:
							'Node state must be { usage: LlmUsageRecord[] }',
					};
				}

				usageLog = stored;
				return { ok: true };
			},
		};
		let history: readonly ChatCompletionMessage[] = [];
		let invokeTail: Promise<void> = Promise.resolve();

		// Foreman link: attach once; `context$` / `cycle$` are read lazily.
		const foremanControl = createForemanAttachments({
			briefing$: defer(() => context$.value$.pipe(map(briefingEvents))),
			chunks$: defer(() => cycle$.value$),
		});

		const context$ = combineInputs(
			[systemPrompt, tools, foreman, ctx],
			([systemPromptValue, toolList, foremanValue, ec]) => {
				const base = withForeman(
					assembleLlmAgentInventoryContext(
						'',
						toolList,
						systemPromptValue,
						ec,
						{ controlTools: true },
					),
					foremanIdentityOf(foremanValue),
				);
				const name = String(ec.params.name ?? 'Sub-Agent').trim();
				const inspectorDescription = String(
					ec.params.description ?? DEFAULT_DESCRIPTION,
				);

				return {
					...base,
					maxFeedbackTurns: 0,
					steerControl$: merge(
						steerControl.value$.pipe(filter(isSteerControlPayload)),
						foremanControl(foremanValue, ec),
					),
					factory: ec.chat,
					scriptedTurns: parseScriptedTurns(
						(ec.params as Readonly<Record<string, unknown>>)[
							'scriptedToolTurns'
						],
					),
					nodeId: ec.nodeId,
					displayName: name.length > 0 ? name : 'Sub-Agent',
					inspectorDescription,
					skillIds: normalizeSkillIds(ec.params.skillIds),
				} satisfies SubAgentContext;
			},
		);

		// Loader input is invoke start, not the chunk Subject: wrapping
		// chunks$ would re-pending on every token (demux fans loading).
		const cycle$ = statefulObservable({
			input: invoke$,
			mapOperator: concatMap,
			loader: ({ context, turn }) => {
				history = seedInvokeHistory(history, context);
				const timeoutMs = context.recovery.subagentTimeoutMs;
				const failTimedOut = (text: string) =>
					of(
						{ kind: 'response' as const, text },
						{
							kind: 'invokeDone' as const,
							requestId: turn.requestId,
							text,
						},
					);
				const inner$ = runSubAgentTurn(context, turn, history).pipe(
					tap((chunk) => {
						history = reduceInvokeHistory(history, chunk);
						if (chunk.kind === 'usage' && isLlmUsageRecord(chunk)) {
							recordUsage(chunk);
						}
					}),
				);
				const observed = (turn$: Observable<SubAgentChunk>) =>
					withTurnActivity(
						context.foreman !== undefined,
						{ source: 'userPrompt', text: turn.task },
						turn$,
					);
				if (timeoutMs <= 0) {
					return observed(inner$);
				}

				return observed(
					withInvokeDeadline(inner$, timeoutMs).pipe(
						catchError((error: unknown) =>
							failTimedOut(
								error instanceof TimeoutError
									? `Error: Sub-Agent timed out after ${timeoutMs}ms.`
									: error instanceof Error
										? `Error: ${error.message}`
										: 'Error: Sub-Agent turn failed.',
							),
						),
					),
				);
			},
		});

		const enqueueInvoke = (
			announced: SubAgentContext,
			args: Readonly<Record<string, unknown>>,
			_toolCtx: ToolHandlerContext,
		): Promise<string> => {
			const context = latestContext ?? announced;
			const parsed = parseInvokeTurn(
				{ ...args, requestId: randomUUID() },
				announced.skillIds,
			);
			if (!parsed.ok) {
				return Promise.resolve(parsed.text);
			}

			const run = (): Promise<string> => {
				const result = firstValueFrom(
					cycle$.value$.pipe(
						filter(
							(
								chunk,
							): chunk is Extract<
								SubAgentChunk,
								{ kind: 'invokeDone' }
							> =>
								chunk.kind === 'invokeDone' &&
								chunk.requestId === parsed.turn.requestId,
						),
						map((chunk) => chunk.text),
						take(1),
					),
					{ defaultValue: EMPTY_INVOKE_RESULT },
				);
				invoke$.next({ context, turn: parsed.turn });
				return result;
			};

			const next = invokeTail.then(run, run);
			invokeTail = next.then(
				() => undefined,
				() => undefined,
			);
			return next;
		};

		const specialistTools$ = context$.pipeValue(
			tap((context) => {
				latestContext = context;
			}),
			map((context): readonly ToolHandle[] => {
				const handleName = formatSpecialistHandleName(
					context.displayName,
				);
				return [
					{
						toolId: slugToolId(
							handleName,
							context.nodeId,
							'subagent',
						),
						name: handleName,
						description: buildSpecialistDescription(
							handleName,
							context.inspectorDescription,
							context.skillIds,
						),
						inputSchema: buildSpecialistInputSchema(
							context.skillIds,
						),
						longRunning: true,
						invoke: (args, toolCtx) =>
							enqueueInvoke(context, args, toolCtx),
					},
				];
			}),
		);

		const reasoning$ = cycle$.pipeValue(
			demuxByKind(
				'reasoning',
				(chunk) =>
					(chunk as Extract<SubAgentChunk, { kind: 'reasoning' }>)
						.text,
			),
		);
		const draftResponse$ = cycle$.pipeValue(
			demuxByKind(
				'draftResponse',
				(chunk) =>
					(chunk as Extract<SubAgentChunk, { kind: 'draftResponse' }>)
						.text,
			),
		);
		const toolLog$ = cycle$.pipeValue(
			demuxByKind('toolLog', (chunk) =>
				toolLogPortValue(
					chunk as Extract<SubAgentChunk, { kind: 'toolLog' }>,
				),
			),
		);
		const recovery$ = cycle$.pipeValue(
			demuxByKind('recoveryNotice', (chunk) => {
				const notice = chunk as Extract<
					SubAgentChunk,
					{ kind: 'recoveryNotice' }
				>;
				return toLlmRecoveryPortValue(notice);
			}),
		);
		const usage$ = cycle$.pipeValue(
			demuxByKind('usage', (chunk) =>
				toLlmUsagePortValue(
					chunk as Extract<SubAgentChunk, { kind: 'usage' }>,
				),
			),
		);
		const response$ = cycle$.pipeValue(
			demuxByKind(
				'response',
				(chunk) =>
					(chunk as Extract<SubAgentChunk, { kind: 'response' }>)
						.text,
			),
		);

		return {
			inputs: [systemPrompt],
			outputs: [
				configureOutput('subagent-registration', specialistTools$, {
					name: 'subagent-registration',
					description:
						'Registers this Sub-Agent as a tool. Wire it into the `tools` input of the agent that may delegate tasks to it.',
					wireType: TOOL_HANDLE_WIRE_TYPE,
				}),
				configureOutput('reasoning', reasoning$, {
					description: LLM_PORT_DESCRIPTIONS.reasoning,
					wireType: 'string',
					feed: { role: 'reasoning', streaming: true },
				}),
				configureOutput('draftResponse', draftResponse$, {
					description: LLM_PORT_DESCRIPTIONS.draftResponse,
					wireType: 'string',
					feed: { role: 'draft', streaming: true },
				}),
				configureOutput('response', response$, {
					description:
						'The Sub-Agent result for its latest delegated task.',
					wireType: 'string',
					feed: { role: 'result' },
				}),
			],
			inventoryOutputs: {
				toolLog$,
				recovery$,
				usage$,
			},
			state,
		};
	},
});
