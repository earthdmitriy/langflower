import type { ToolHandle } from '@langflower/node-sdk';
import type { UISchemaGroup } from '@langflower/node-sdk/create-typed-ui-schema';
import {
	defineLlmNode,
	FOREMAN_HANDLE_WIRE_TYPE,
	isSteerControlPayload,
	toLlmRecoveryPortValue,
	toLlmUsagePortValue,
} from '@langflower/node-sdk/llm';
import {
	concat,
	defer,
	filter,
	map,
	merge,
	of,
	switchMap,
	tap,
	type Observable,
} from 'rxjs';
import type {
	ChatCompletionMessage,
	CreateChatCompletionStream,
} from '../../features/chat-completion-stream.js';
import {
	foremanPolicyInput,
	withForemanProtocol,
} from '../../features/foreman/foreman-prompts.js';
import {
	createForemanControlTools,
	isTurnSettled,
} from '../../features/foreman/foreman-control-tools.js';
import {
	createForemanRun,
	type ForemanRun,
} from '../../features/foreman/create-foreman-run.js';
import { toChatToolDefinitions } from '../../features/llm-loop/inventory-tool-round.js';
import {
	runLlmLoop,
	toolLogPortValue,
	type LlmLoopPolicy,
	type SharedLlmLoopChunk,
} from '../../features/llm-loop/run-llm-loop.js';
import { LLM_PORT_DESCRIPTIONS } from '../../features/llm-session/llm-port-descriptions.js';
import {
	briefingEvents,
	createForemanAttachments,
	foremanIdentityOf,
} from '../../features/foreman-link/attach-foreman.js';
import {
	appendToolInventory,
	assembleLlmAgentInventoryContext,
	createLlmSessionCycle$,
	demuxByKind,
	withForeman,
	withTurnActivity,
	type LlmAgentInventoryContext,
} from '../../features/llm-session/llm-session-shell.js';
import {
	HARNESS_BUILTIN_TOOL_IDS,
	LLM_CONTROL_TOOL_IDS,
	parseLlmRolePreset,
	type ToolPermissionsMap,
} from '../../features/llm-role-preset.js';
import {
	createScriptedFactory,
	parseScriptedTurns,
} from '../../features/scripted-chat-completion-stream.js';
import { llmCompactionUiSchema } from '../../features/ui-schema/llm-compaction-ui-schema.js';
import { llmPanelUiSchema } from '../../features/ui-schema/llm-panel-ui-schema.js';
import { insertReasoningEffortAfterModel } from '../../features/ui-schema/llm-reasoning-effort-ui-schema.js';
import { llmRecoveryUiSchema } from '../../features/ui-schema/llm-recovery-ui-schema.js';
import { promptText } from '../../features/prompt/prompt-text.js';

type ForemanChunk =
	SharedLlmLoopChunk | { readonly kind: 'response'; readonly text: string };

/** Per-run pieces that must exist once: the handle, fold, tools, script. */
type ForemanRunBundle = {
	readonly run: ForemanRun;
	readonly controlTools: readonly ToolHandle[];
	/** Set when `scriptedToolTurns` scripts this node (tests, demos). */
	readonly scripted?: CreateChatCompletionStream;
};

type ForemanContext = LlmAgentInventoryContext & {
	readonly factory: CreateChatCompletionStream;
	readonly bundle: ForemanRunBundle;
};

const DEFAULT_INTERVAL_SEC = 30;
const DEFAULT_MAX_ARG_CHARS = 200;
const DEFAULT_MAX_RESPONSE_CHARS = 4000;

const foremanGroup = {
	label: 'Oversight',
	order: 15,
} as const satisfies UISchemaGroup;

const positiveNumber = (value: unknown, fallback: number): number => {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** One model reply. Anything other than a leading "allow" refuses the command. */
const reviewShellCommand = async (
	factory: CreateChatCompletionStream,
	providerId: string,
	model: string,
	command: string,
): Promise<'allow' | 'deny'> => {
	if (providerId.trim().length === 0 || model.trim().length === 0) {
		return 'deny';
	}

	try {
		const stream = await factory({
			providerId,
			model,
			messages: [
				{
					role: 'system',
					content:
						'You review one shell command. Reply with exactly allow or deny.',
				},
				{ role: 'user', content: command },
			],
		});
		let text = '';

		for await (const chunk of stream) {
			if (chunk.kind === 'done') {
				text = chunk.text;
			}
		}

		return /^\s*allow\b/i.test(text) ? 'allow' : 'deny';
	} catch {
		return 'deny';
	}
};

/**
 * Starting permissions of a new Foreman: it can look, not change. The author
 * can open any of them in the inspector, as on any agent.
 */
const FOREMAN_TOOL_PERMISSIONS: ToolPermissionsMap = {
	...Object.fromEntries(
		[...HARNESS_BUILTIN_TOOL_IDS, ...LLM_CONTROL_TOOL_IDS].map((id) => [
			id,
			'deny' as const,
		]),
	),
	read: 'allow',
	glob: 'allow',
	grep: 'allow',
	ask_user: 'allow',
};

/** The last tool round: what was called and what came back. */
const lastToolRound = (
	messages: readonly ChatCompletionMessage[],
): {
	readonly tools: readonly string[];
	readonly results: readonly string[];
} => {
	const start = messages
		.map((message) => message.role)
		.lastIndexOf('assistant');
	const calls = messages[start];
	return {
		tools:
			calls?.role === 'assistant'
				? (calls.tool_calls ?? []).map((call) => call.name)
				: [],
		results: messages
			.slice(start + 1)
			.flatMap((message) =>
				message.role === 'tool' ? [message.content] : [],
			),
	};
};

/**
 * Ends the turn. `response` is always the last chunk, blank when the Foreman
 * had nothing to say: it settles the ports and closes the work-log card, and
 * the work log shows no bubble for a blank result. The history keeps every
 * control call with its result; without it the model sees only observations
 * and decides old answers again.
 */
const endTurn = (messages: readonly ChatCompletionMessage[], text: string) => ({
	kind: 'complete' as const,
	chunks: [
		{ kind: 'historySync' as const, messages },
		{ kind: 'response' as const, text },
	],
});

/**
 * A turn ends on plain text, on `wait()`, or as soon as the Foreman's commands
 * settled everything ({@link isTurnSettled}): the model is not called again
 * just to say it is done.
 */
const createForemanPolicy = (run: ForemanRun): LlmLoopPolicy<ForemanChunk> => ({
	decideCompletion: ({ state, text, toolCalls }) =>
		toolCalls.length > 0
			? { kind: 'run-tools', calls: toolCalls }
			: endTurn(
					[
						...state.roundCheckpoint,
						{
							role: 'assistant',
							content:
								text.trim().length > 0 ? text : 'No action.',
						},
					],
					text,
				),
	decideAfterTools: async (state) =>
		isTurnSettled(
			await run.readState(),
			lastToolRound(state.committedMessages),
		)
			? endTurn(state.committedMessages, '')
			: undefined,
	toolNotAllowedText: (toolName) =>
		`Tool «${toolName}» is not available to the Foreman.`,
	maxIterationsFailure: (maxIterations) => ({
		kind: 'complete',
		chunks: [
			{
				kind: 'toolLog',
				text: `Stopped after ${maxIterations} tool-loop iterations (maxIterations).`,
			},
			{ kind: 'response', text: 'Stopped (maxIterations).' },
		],
	}),
});

/**
 * One observation turn. The session does not put the first turn's input
 * into history, so the turn writes it there itself (`historySync`); later
 * turns already end with it.
 */
const runForemanTurn = (
	context: ForemanContext,
	observation: string,
	history: readonly ChatCompletionMessage[],
): Observable<ForemanChunk> => {
	if (
		context.bundle.scripted === undefined &&
		(context.providerId.trim().length === 0 ||
			context.model.trim().length === 0)
	) {
		throw new Error('Provider and model are required for the Foreman');
	}

	const last = history.at(-1);
	const messages: readonly ChatCompletionMessage[] =
		last?.role === 'user' && last.content === observation
			? history
			: [...history, { role: 'user', content: observation }];
	const tools = (): readonly ToolHandle[] => [
		...(context.getTools?.() ?? context.tools),
		...context.bundle.controlTools,
	];

	return concat(
		messages === history
			? of<ForemanChunk>()
			: of<ForemanChunk>({ kind: 'historySync', messages }),
		runLlmLoop<ForemanChunk>({
			factory: context.bundle.scripted ?? context.factory,
			providerId: context.providerId,
			model: context.model,
			messages,
			chatTools: [...toChatToolDefinitions(tools())],
			inventoryTools: tools(),
			getTools: tools,
			toolCtx: context.toolCtx,
			maxIterations: context.maxIterations,
			compaction: context.compaction,
			recovery: context.recovery,
			...(context.reasoningEffort !== undefined
				? { reasoningEffort: context.reasoningEffort }
				: {}),
			requestPermission: context.requestPermission,
			...(context.foreman !== undefined
				? { foreman: context.foreman }
				: {}),
			...(context.handover !== undefined
				? { handover: context.handover }
				: {}),
			...(context.steerControl$ !== undefined
				? { steerControl$: context.steerControl$ }
				: {}),
			policy: createForemanPolicy(context.bundle.run),
		}) as Observable<ForemanChunk>,
	).pipe(
		// Not on teardown: a stopped run must not start another observation.
		tap({
			complete: context.bundle.run.endTurn,
			error: context.bundle.run.endTurn,
		}),
	);
};

/**
 * Foreman: an agent that does no work of its own. Its `foreman` handle is
 * wired into the `foreman` input of the agents it watches; it gets their
 * activity as observation turns (on an interval, and at once when an agent
 * holds a final answer), and can pause, steer, resume, and accept them.
 * @see docs/reference/FOREMAN.md
 */
export const foremanNode = defineLlmNode({
	type: 'common-foreman',
	displayName: 'Foreman',
	category: 'AI',
	description: `
Watches the agents wired to its **foreman** output: pauses and steers them when they drift, and accepts or rejects each final answer. Does no work of its own.

Typical uses:
- Catch an agent that reports "done" without the tool calls to back it
- Keep a long-running agent on task without watching it yourself
`.trim(),
	uiSchema: [
		...insertReasoningEffortAfterModel(
			// The whole agent panel; only the tool permissions start differently.
			llmPanelUiSchema.map((item) =>
				item.field === 'toolPermissions'
					? { ...item, default: FOREMAN_TOOL_PERMISSIONS }
					: item,
			),
		),
		{
			field: 'intervalSec',
			group: foremanGroup,
			type: 'number',
			label: 'Observe every (seconds)',
			default: DEFAULT_INTERVAL_SEC,
			min: 1,
			max: 3600,
			step: 1,
		},
		{
			field: 'maxArgChars',
			group: foremanGroup,
			type: 'number',
			label: 'Tool argument characters shown',
			default: DEFAULT_MAX_ARG_CHARS,
			min: 20,
			max: 100000,
			step: 10,
		},
		{
			field: 'maxResponseChars',
			group: foremanGroup,
			type: 'number',
			label: 'Answer characters shown',
			default: DEFAULT_MAX_RESPONSE_CHARS,
			min: 100,
			max: 1000000,
			step: 100,
		},
		...llmCompactionUiSchema,
		...llmRecoveryUiSchema,
	] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }, inventory) {
		const { tools, steerControl, foreman } = inventory;
		const systemPrompt = makeInput<string>('systemPrompt', {
			name: 'systemPrompt',
			description:
				'Oversight policy: what to watch for and when to intervene. Empty uses the default policy; the fixed protocol always comes first.',
			wireType: 'string',
			inline: 'text-multiline',
			defaultValue: '',
		});

		// One bundle per run context: the handle the agents attach to, the
		// fold the tools read, and the script cursor must not be rebuilt
		// when another input changes.
		const bundles = new WeakMap<object, ForemanRunBundle>();
		const bundleOf = (ec: {
			readonly nodeId: string;
			readonly nodeTitle?: string;
			readonly params: Readonly<Record<string, unknown>>;
		}): ForemanRunBundle => {
			const known = bundles.get(ec);
			if (known !== undefined) {
				return known;
			}

			const run = createForemanRun({
				foremanNodeId: ec.nodeId,
				title: ec.nodeTitle ?? ec.nodeId,
				intervalMs:
					positiveNumber(
						ec.params['intervalSec'],
						DEFAULT_INTERVAL_SEC,
					) * 1000,
				limits: {
					maxArgChars: positiveNumber(
						ec.params['maxArgChars'],
						DEFAULT_MAX_ARG_CHARS,
					),
					maxResponseChars: positiveNumber(
						ec.params['maxResponseChars'],
						DEFAULT_MAX_RESPONSE_CHARS,
					),
				},
			});
			const scriptedTurns = parseScriptedTurns(
				ec.params['scriptedToolTurns'],
			);
			const bundle: ForemanRunBundle = {
				run,
				controlTools: createForemanControlTools({
					readState: run.readState,
					sendCommand: run.sendCommand,
				}),
				...(scriptedTurns !== undefined
					? { scripted: createScriptedFactory(scriptedTurns) }
					: {}),
			};
			bundles.set(ec, bundle);
			return bundle;
		};

		const bundle$ = combineInputs([ctx], ([ec]) => bundleOf(ec));

		// A Foreman is an agent too, so another Foreman may watch it.
		const foremanControl = createForemanAttachments({
			briefing$: defer(() => context$.value$.pipe(map(briefingEvents))),
			chunks$: defer(() => cycle$.value$),
		});

		const context$ = combineInputs(
			[systemPrompt, tools, foreman, ctx],
			([
				systemPromptValue,
				toolList,
				foremanValue,
				ec,
			]): ForemanContext => {
				const base = assembleLlmAgentInventoryContext(
					'',
					toolList,
					foremanPolicyInput(
						String(systemPromptValue ?? ''),
						parseLlmRolePreset(ec.params.rolePreset),
					),
					ec,
					{ controlTools: true },
				);
				const { handover } = base;
				const reviewHost = ec as typeof ec & {
					readonly registerCommandReview?: (
						review: (command: string) => Promise<'allow' | 'deny'>,
					) => void;
				};

				reviewHost.registerCommandReview?.((command) =>
					reviewShellCommand(
						ec.chat,
						base.providerId,
						base.model,
						command,
					),
				);

				return {
					...withForeman(
						{
							...base,
							effectiveSystemPrompt: withForemanProtocol(
								base.effectiveSystemPrompt,
							),
							...(handover !== undefined
								? {
										handover: {
											...handover,
											buildSystemPrompt: (
												skillMarkdown: string,
											) =>
												withForemanProtocol(
													handover.buildSystemPrompt(
														skillMarkdown,
													),
												),
										},
									}
								: {}),
						},
						foremanIdentityOf(foremanValue),
					),
					steerControl$: merge(
						steerControl.value$.pipe(filter(isSteerControlPayload)),
						foremanControl(foremanValue, ec),
					),
					factory: ec.chat,
					bundle: bundleOf(ec),
				};
			},
		);

		const { cycle$, state } = createLlmSessionCycle$(
			context$,
			bundle$.value$.pipe(
				switchMap((bundle) => bundle.run.observations$),
			),
			(context) => ({
				history: [
					{
						role: 'system',
						content: appendToolInventory(
							context.effectiveSystemPrompt,
							[...context.tools, ...context.bundle.controlTools],
						),
					},
				],
				// The turn writes its own transcript (`endTurn`).
				trackAssistantHistory: false,
				appendUserFeedbackToHistory: true,
				session: undefined,
			}),
			(context, observation, history) => {
				const feedbackText = promptText(observation);
				return withTurnActivity(
					context.foreman !== undefined,
					{ source: 'feedback', text: feedbackText },
					runForemanTurn(context, feedbackText, history),
				);
			},
			{ primeTurn0: false },
		);

		const textOf =
			(_kind: 'reasoning' | 'draftResponse' | 'response') =>
			(chunk: { readonly kind: string }): string =>
				(chunk as Extract<ForemanChunk, { kind: typeof _kind }>).text;

		return {
			inputs: [systemPrompt],
			outputs: [
				configureOutput(
					'foreman',
					bundle$.pipeValue(map((bundle) => bundle.run.handle)),
					{
						description:
							'Wire into the foreman input of each agent this Foreman watches.',
						wireType: FOREMAN_HANDLE_WIRE_TYPE,
					},
				),
				configureOutput(
					'reasoning',
					cycle$.pipeValue(
						demuxByKind('reasoning', textOf('reasoning')),
					),
					{
						description: LLM_PORT_DESCRIPTIONS.reasoning,
						wireType: 'string',
						feed: { role: 'reasoning', streaming: true },
					},
				),
				configureOutput(
					'draftResponse',
					cycle$.pipeValue(
						demuxByKind('draftResponse', textOf('draftResponse')),
					),
					{
						description: LLM_PORT_DESCRIPTIONS.draftResponse,
						wireType: 'string',
						feed: { role: 'draft', streaming: true },
					},
				),
				configureOutput(
					'response',
					cycle$.pipeValue(
						demuxByKind('response', textOf('response')),
					),
					{
						description:
							"The Foreman's note at the end of each observation turn. Not sent to any agent.",
						wireType: 'string',
						feed: { role: 'result' },
					},
				),
			],
			inventoryOutputs: {
				toolLog$: cycle$.pipeValue(
					demuxByKind('toolLog', (chunk) =>
						toolLogPortValue(
							chunk as Extract<ForemanChunk, { kind: 'toolLog' }>,
						),
					),
				),
				recovery$: cycle$.pipeValue(
					demuxByKind('recoveryNotice', (chunk) =>
						toLlmRecoveryPortValue(
							chunk as Extract<
								ForemanChunk,
								{ kind: 'recoveryNotice' }
							>,
						),
					),
				),
				usage$: cycle$.pipeValue(
					demuxByKind('usage', (chunk) =>
						toLlmUsagePortValue(
							chunk as Extract<ForemanChunk, { kind: 'usage' }>,
						),
					),
				),
			},
			state,
		};
	},
});
