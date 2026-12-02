import type {
	ChatCompletionMessage,
	CreateChatCompletionStream,
} from '../../features/chat-completion-stream.js';
import { Observable } from 'rxjs';
import { defineLlmNode } from '@langflower/node-sdk/llm';
import {
	llmPanelUiSchema,
	llmResetSessionOnInputUiField,
} from '../../features/ui-schema/llm-panel-ui-schema.js';
import { insertReasoningEffortAfterModel } from '../../features/ui-schema/llm-reasoning-effort-ui-schema.js';
import { llmCompactionUiSchema } from '../../features/ui-schema/llm-compaction-ui-schema.js';
import { llmRecoveryUiSchema } from '../../features/ui-schema/llm-recovery-ui-schema.js';
import {
	appendToolInventory,
	bindLlmAgentSession,
	type LlmAgentInventoryContext,
} from '../../features/llm-session/llm-session-shell.js';
import {
	runAgentLoop,
	type ToolLoopChunk,
} from '../../features/llm-loop/run-agent-loop.js';

type OpenAiLlmChunk = ToolLoopChunk;

type OpenAiLlmContext = LlmAgentInventoryContext & {
	readonly factory: CreateChatCompletionStream;
};

const requireChatConfig = (providerId: string, model: string): void => {
	if (providerId.trim().length === 0) {
		throw new Error(
			'Provider is required for OpenAI-compatible chat. Please open setting and setup openai-compatible provider',
		);
	}

	if (model.trim().length === 0) {
		throw new Error('Model is required for OpenAI-compatible chat');
	}
};

const runOpenAiTurn = (
	context: OpenAiLlmContext,
	messages: readonly ChatCompletionMessage[],
	_feedback: string | undefined,
): Observable<OpenAiLlmChunk> => {
	const factory = context.factory;

	requireChatConfig(context.providerId, context.model);

	return runAgentLoop({
		factory,
		providerId: context.providerId,
		model: context.model,
		messages: [...messages],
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
		...(context.foreman !== undefined ? { foreman: context.foreman } : {}),
		...(context.handover !== undefined
			? { handover: context.handover }
			: {}),
	});
};

/**
 * OpenAI-compatible LLM node: agent session with init context + feedback turns
 * and conversation history. Invokes allowlisted tools via `ctx.toolHandles` in an
 * internal tool loop (no per-call canvas edges).
 * @see docs/adr/README.md ADR-016
 * @see docs/_archive/DONE/EPICS/01-tool-loop-builtins.md
 */
export const openAiLlmNode = defineLlmNode({
	type: 'common-openai-llm',
	displayName: 'OpenAI-compatible LLM',
	category: 'AI',
	description: `
Talk to an OpenAI-compatible model. Pick provider, model, and role in the inspector.

Wire tools and skills so the model can search, edit files, or call specialists. The reply streams in the work log.
`.trim(),
	uiSchema: [
		...insertReasoningEffortAfterModel(llmPanelUiSchema),
		...llmCompactionUiSchema,
		...llmRecoveryUiSchema,
		llmResetSessionOnInputUiField,
	] as const,
	bind(ctx, helpers, inventory) {
		return bindLlmAgentSession<OpenAiLlmContext, OpenAiLlmChunk>(
			ctx,
			helpers,
			inventory,
			{
				extendContext: (base, ec) => ({
					...base,
					factory: ec.chat,
				}),
				prepareSession: (context) => ({
					history: [
						{
							role: 'system',
							content: appendToolInventory(
								context.effectiveSystemPrompt,
								context.tools,
							),
						},
						{
							role: 'user',
							content: context.openingUserTurn ?? context.prompt,
						},
					],
					trackAssistantHistory: true,
					appendUserFeedbackToHistory: true,
					session: undefined,
				}),
				runTurn: (context, feedback, history) =>
					runOpenAiTurn(context, history, feedback),
			},
		);
	},
});
