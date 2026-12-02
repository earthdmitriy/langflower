import type { ToolHandle } from '@langflower/node-sdk';
import type { AgentControlPayload } from '@langflower/node-sdk/llm';
import type { ToolHandlerContext } from '@langflower/tools/domain-tool-configs';
import type { PermissionAskRequest } from '@langflower/tools/permission';
import type { Observable } from 'rxjs';
import type {
	ChatCompletionMessage,
	CreateChatCompletionStream,
} from '../chat-completion-stream.js';
import type { LlmHandoverConfig } from './handover.js';
import { toChatToolDefinitions } from './inventory-tool-round.js';
import type { LlmCompactionConfig } from '../openai/normalize-compaction-params.js';
import { DISABLED_COMPACTION_CONFIG } from '../openai/normalize-compaction-params.js';
import {
	DEFAULT_LLM_RECOVERY_POLICY,
	type LlmRecoveryPolicy,
} from './llm-loop-types.js';
import type { ReasoningEffortValue } from '../openai/normalize-reasoning-effort.js';
import {
	runLlmLoop,
	type ForemanIdentity,
	type LlmLoopPolicy,
	type SharedLlmLoopChunk,
} from './run-llm-loop.js';

export type ToolLoopChunk =
	SharedLlmLoopChunk | { readonly kind: 'response'; readonly text: string };

const AGENT_LOOP_POLICY: LlmLoopPolicy<ToolLoopChunk> = {
	decideCompletion: ({ text, toolCalls }) =>
		toolCalls.length > 0
			? { kind: 'run-tools', calls: toolCalls }
			: {
					kind: 'complete',
					chunks: [{ kind: 'response', text }],
					answer: text,
				},
	maxIterationsFailure: (maxIterations) => {
		const text =
			`Stopped after ${maxIterations} tool-loop iterations ` +
			'(maxIterations).';
		return {
			kind: 'complete',
			chunks: [
				{ kind: 'toolLog', text },
				{ kind: 'response', text },
			],
		};
	},
};

export const runAgentLoop = (args: {
	readonly factory: CreateChatCompletionStream;
	readonly providerId: string;
	readonly model: string;
	readonly messages: readonly ChatCompletionMessage[];
	readonly tools: readonly ToolHandle[];
	readonly getTools?: () => readonly ToolHandle[];
	readonly toolCtx?: ToolHandlerContext;
	readonly maxIterations: number;
	readonly compaction?: LlmCompactionConfig;
	readonly recovery?: LlmRecoveryPolicy;
	readonly reasoningEffort?: ReasoningEffortValue;
	readonly requestPermission?: (
		request: PermissionAskRequest,
	) => Promise<'allow' | 'deny'>;
	readonly steerControl$?: Observable<AgentControlPayload>;
	/** Foreman wired to this agent: final answers wait for its verdict. */
	readonly foreman?: ForemanIdentity;
	readonly handover?: LlmHandoverConfig;
}): Observable<ToolLoopChunk> =>
	runLlmLoop<ToolLoopChunk>({
		factory: args.factory,
		providerId: args.providerId,
		model: args.model,
		messages: args.messages,
		chatTools: [...toChatToolDefinitions(args.tools)],
		inventoryTools: args.tools,
		...(args.getTools !== undefined ? { getTools: args.getTools } : {}),
		maxIterations: args.maxIterations,
		compaction: args.compaction ?? DISABLED_COMPACTION_CONFIG,
		recovery: args.recovery ?? DEFAULT_LLM_RECOVERY_POLICY,
		...(args.reasoningEffort !== undefined
			? { reasoningEffort: args.reasoningEffort }
			: {}),
		policy: AGENT_LOOP_POLICY,
		...(args.toolCtx !== undefined ? { toolCtx: args.toolCtx } : {}),
		...(args.requestPermission !== undefined
			? { requestPermission: args.requestPermission }
			: {}),
		...(args.steerControl$ !== undefined
			? { steerControl$: args.steerControl$ }
			: {}),
		...(args.foreman !== undefined ? { foreman: args.foreman } : {}),
		...(args.handover !== undefined ? { handover: args.handover } : {}),
	}) as Observable<ToolLoopChunk>;
