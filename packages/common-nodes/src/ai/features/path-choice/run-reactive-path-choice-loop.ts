import type { ToolHandle } from '@langflower/node-sdk';
import type { AgentControlPayload } from '@langflower/node-sdk/llm';
import type { ToolHandlerContext } from '@langflower/tools/domain-tool-configs';
import type { Observable } from 'rxjs';
import type {
	ChatCompletionMessage,
	CreateChatCompletionStream,
} from '../chat-completion-stream.js';
import {
	parseToolArgs,
	toChatToolDefinitions,
} from '../llm-loop/inventory-tool-round.js';
import type { LlmCompactionConfig } from '../openai/normalize-compaction-params.js';
import type { ReasoningEffortValue } from '../openai/normalize-reasoning-effort.js';
import { DISABLED_COMPACTION_CONFIG } from '../openai/normalize-compaction-params.js';
import {
	DEFAULT_LLM_RECOVERY_POLICY,
	type LlmFailure,
	type LlmRecoveryPolicy,
} from '../llm-loop/llm-loop-types.js';
import {
	runLlmLoop,
	type ForemanIdentity,
	type LlmLoopPolicy,
	type SharedLlmLoopChunk,
} from '../llm-loop/run-llm-loop.js';
import {
	findControlToolCall,
	isReviewControlToolName,
	notesFromControlToolArgs,
	REVIEW_CHAT_TOOLS,
	REVIEW_TOOL_REMINDER,
} from './control-tools.js';

export type ReviewLoopChunk =
	| SharedLlmLoopChunk
	| { readonly kind: 'reminder'; readonly text: string }
	| { readonly kind: 'accept'; readonly notes: string }
	| { readonly kind: 'feedback'; readonly notes: string };

/** A model that keeps answering in prose will not start calling tools. */
const MAX_REPLIES_WITHOUT_TOOLS = 5;

/** Reminders at the end of the history with no tool call between them. */
const trailingReminders = (
	messages: readonly ChatCompletionMessage[],
): number => {
	const turns = messages.filter((message) => message.role !== 'assistant');
	const others = [...turns]
		.reverse()
		.findIndex(
			(message) =>
				message.role !== 'user' ||
				message.content !== REVIEW_TOOL_REMINDER,
		);

	return others === -1 ? turns.length : others;
};

const noVerdict = (
	completions: number,
): { readonly kind: 'fail'; readonly failure: LlmFailure } => ({
	kind: 'fail',
	failure: {
		kind: 'protocol',
		message:
			`Review failed after ${completions} completions ` +
			'without accept or feedback (forced tool use).',
		recoverable: false,
	},
});

const PATH_CHOICE_POLICY: LlmLoopPolicy<ReviewLoopChunk> = {
	decideCompletion: ({ state, text, toolCalls }) => {
		// Pre-tool base — never mid-scan committedMessages (orphan tool_calls).
		const base = state.roundCheckpoint;
		const control = findControlToolCall(toolCalls);
		if (control !== undefined) {
			const notes = notesFromControlToolArgs(
				parseToolArgs(control.call.arguments),
			);
			const messages: readonly ChatCompletionMessage[] = [
				...base,
				{
					role: 'assistant',
					content: text,
					tool_calls: [control.call],
				},
				{
					role: 'tool',
					tool_call_id: control.call.id,
					content: notes,
				},
			];
			return {
				kind: 'complete',
				chunks: [
					{ kind: 'historySync', messages },
					{
						kind: 'toolLog',
						callId: control.call.id,
						status: 'running',
						text: `→ ${control.call.name}(${control.call.arguments})`,
					},
					{
						kind: 'toolLog',
						callId: control.call.id,
						status: 'done',
						text: `← ${control.call.name}: ${notes.length > 0 ? notes : 'ok'}`,
					},
					control.kind === 'accept'
						? { kind: 'accept', notes }
						: { kind: 'feedback', notes },
				],
			};
		}

		const inventoryCalls = toolCalls.filter(
			(call) => !isReviewControlToolName(call.name),
		);
		if (inventoryCalls.length > 0) {
			return { kind: 'run-tools', calls: inventoryCalls };
		}

		if (trailingReminders(base) >= MAX_REPLIES_WITHOUT_TOOLS - 1) {
			return noVerdict(MAX_REPLIES_WITHOUT_TOOLS);
		}

		const assistantContent =
			text.trim().length > 0
				? text
				: '(no text; missing accept/feedback tool call)';
		return {
			kind: 'continue',
			messages: [
				...base,
				{ role: 'assistant', content: assistantContent },
				{ role: 'user', content: REVIEW_TOOL_REMINDER },
			],
			chunks: [
				{ kind: 'reminder', text: REVIEW_TOOL_REMINDER },
				{
					kind: 'toolLog',
					text: `⚠ ${REVIEW_TOOL_REMINDER}`,
				},
			],
		};
	},
	toolNotAllowedText: (toolName) =>
		`Tool «${toolName}» is not in the Review tools allowlist.`,
	maxIterationsFailure: noVerdict,
};

export const runPathChoiceToolLoop = (args: {
	readonly factory: CreateChatCompletionStream;
	readonly providerId: string;
	readonly model: string;
	readonly messages: readonly ChatCompletionMessage[];
	readonly maxIterations: number;
	readonly tools?: readonly ToolHandle[];
	readonly getTools?: () => readonly ToolHandle[];
	readonly toolCtx?: ToolHandlerContext;
	readonly compaction?: LlmCompactionConfig;
	readonly recovery?: LlmRecoveryPolicy;
	readonly reasoningEffort?: ReasoningEffortValue;
	readonly steerControl$?: Observable<AgentControlPayload>;
	/** Foreman wired to this node: pauses are attributed; verdicts are not held. */
	readonly foreman?: ForemanIdentity;
}): Observable<ReviewLoopChunk> => {
	const inventory = args.tools ?? [];

	return runLlmLoop<ReviewLoopChunk>({
		factory: args.factory,
		providerId: args.providerId,
		model: args.model,
		messages: args.messages,
		maxIterations: args.maxIterations,
		inventoryTools: inventory,
		chatTools: [...REVIEW_CHAT_TOOLS, ...toChatToolDefinitions(inventory)],
		...(args.getTools !== undefined ? { getTools: args.getTools } : {}),
		compaction: args.compaction ?? DISABLED_COMPACTION_CONFIG,
		recovery: args.recovery ?? DEFAULT_LLM_RECOVERY_POLICY,
		...(args.reasoningEffort !== undefined
			? { reasoningEffort: args.reasoningEffort }
			: {}),
		policy: PATH_CHOICE_POLICY,
		...(args.toolCtx !== undefined ? { toolCtx: args.toolCtx } : {}),
		...(args.steerControl$ !== undefined
			? { steerControl$: args.steerControl$ }
			: {}),
		...(args.foreman !== undefined ? { foreman: args.foreman } : {}),
	}) as Observable<ReviewLoopChunk>;
};
