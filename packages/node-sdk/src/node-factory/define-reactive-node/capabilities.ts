import type { ToolHandle } from '../define-tool-registrations/tool-handle.js';
import type { HitlUploadedFile } from './hitl-config.js';
import type { LlmUsageCounts } from '../define-llm-node/usage-record.js';
import type { CapabilityWorkflowCall } from './workflow-call.js';

export const NODE_CAPABILITY_IDS = [
	'chat',
	'embed',
	'tools',
	'paths',
	'hosts',
	'secrets',
	'promptContext',
	'permissionAsk',
	'liveTools',
	'editorBus',
	'authorize',
	'workflowCall',
] as const;

/** One skill in the catalog block (`path` is project-relative `SKILL.md`). */
export type PromptSkillCatalogEntry = {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly path: string;
};

/**
 * Session-start context a node asked for via its `include*` params. The server
 * resolves the toggles; the prompt builder only formats what is present.
 */
export type PromptSessionContext = {
	readonly readmeMarkdown: string;
	readonly environment: {
		readonly os: string;
		readonly workDir: string;
		readonly date: string;
	} | null;
	readonly harness: boolean;
	readonly skillCatalog: readonly PromptSkillCatalogEntry[];
};

export type NodeCapabilityId = (typeof NODE_CAPABILITY_IDS)[number];

export const LLM_REQUIRED_CAPABILITIES = [
	'chat',
	'tools',
	'promptContext',
	'permissionAsk',
	'liveTools',
	'paths',
	'hosts',
	'authorize',
] as const;

export type LlmRequiredCapabilityId =
	(typeof LLM_REQUIRED_CAPABILITIES)[number];

type UnionToIntersection<U> = (
	U extends unknown ? (k: U) => void : never
) extends (k: infer I) => void
	? I
	: never;

/**
 * Capability-field contracts for {@link CapsFor}. Structural so host
 * factories (common-nodes chat / embed) assign without relocating those
 * implementations into this package.
 */
export type CapabilityFields = {
	readonly chat: {
		readonly chat: CapabilityChat;
	};
	readonly embed: {
		readonly embed: CapabilityEmbed;
		readonly defaultEmbedding?: {
			readonly providerId: string;
			readonly model: string;
		};
	};
	readonly tools: {
		readonly toolHandles: readonly ToolHandle[];
		/**
		 * Stages bytes the model can read back by `fileId`. `read` omits
		 * `persist` and writes the session file. An MCP image passes
		 * `persist: false` and stays in process memory. Absent outside a
		 * server run.
		 */
		readonly stageSessionUpload?: (input: {
			readonly name: string;
			readonly mimeType: string;
			readonly bytes: Uint8Array;
			readonly persist?: boolean;
		}) => Promise<HitlUploadedFile>;
	};
	readonly paths: {
		readonly denyPaths: readonly string[];
	};
	readonly hosts: {
		readonly allowedHosts: readonly string[];
	};
	readonly secrets: {
		readonly secrets: Readonly<Record<string, string>>;
	};
	readonly promptContext: {
		readonly skillMarkdown: string;
		readonly agentsMarkdown: string;
		/** Optional session-start context blocks; absent = none requested. */
		readonly sessionContext?: PromptSessionContext;
		/**
		 * Full `SKILL.md` text for any skill id, `''` when missing. Lets an
		 * agent load a skill at run time (handover, `skill` tool).
		 */
		readonly readSkill?: (skillId: string) => Promise<string>;
		readonly defaultChat?: {
			readonly providerId: string;
			readonly model: string;
		};
	};
	readonly permissionAsk: {
		readonly requestPermission: CapabilityPermissionAsk;
		/** The Foreman on this node reviews one command and returns allow or deny. */
		readonly registerCommandReview: (
			review: (command: string) => Promise<'allow' | 'deny'>,
		) => void;
	};
	readonly liveTools: {
		readonly getLiveWiredTools: (
			agentNodeId: string,
		) => readonly ToolHandle[];
	};
	readonly editorBus: {
		readonly requestLangflowerBus: CapabilityEditorBus;
	};
	readonly authorize: {
		readonly authorize: CapabilityAuthorize;
	};
	readonly workflowCall: {
		readonly callWorkflow: CapabilityWorkflowCall;
	};
};

export type CapabilityChat = (
	args: CapabilityChatArgs,
) => Promise<AsyncIterable<CapabilityChatChunk>>;

type CapabilityChatArgs = {
	readonly providerId: string;
	readonly model: string;
	readonly messages: readonly CapabilityChatMessage[];
	readonly tools?: readonly CapabilityChatToolDefinition[];
	readonly signal?: { readonly aborted: boolean };
	readonly frequency_penalty?: number;
	readonly presence_penalty?: number;
};

type CapabilityChatUserTurn = {
	readonly text: string;
	readonly files: readonly HitlUploadedFile[];
};

type CapabilityChatMessage =
	| {
			readonly role: 'system';
			readonly content: string;
	  }
	| {
			readonly role: 'user';
			readonly content: string | CapabilityChatUserTurn;
	  }
	| {
			readonly role: 'assistant';
			readonly content: string;
			readonly tool_calls?: readonly CapabilityChatToolCall[];
	  }
	| {
			readonly role: 'tool';
			readonly content: string;
			readonly tool_call_id: string;
	  };

type CapabilityChatToolCall = {
	readonly id: string;
	readonly name: string;
	readonly arguments: string;
};

type CapabilityChatToolDefinition = {
	readonly type: 'function';
	readonly function: {
		readonly name: string;
		readonly description?: string;
		readonly parameters?: object;
	};
};

type CapabilityChatChunk =
	| { readonly kind: 'reasoning'; readonly text: string }
	| { readonly kind: 'draft'; readonly text: string }
	| {
			readonly kind: 'done';
			readonly text: string;
			readonly tool_calls?: readonly CapabilityChatToolCall[];
			readonly finishReason?:
				'stop' | 'length' | 'tool_calls' | 'content_filter' | 'unknown';
			/** What the provider reported for this completion. */
			readonly usage?: LlmUsageCounts;
	  };

export type CapabilityEmbed = (args: {
	readonly providerId: string;
	readonly model: string;
	readonly texts: readonly string[];
	readonly signal?: AbortSignal;
}) => Promise<{
	readonly dim: number;
	readonly vectors: readonly Float32Array[];
}>;

export type CapabilityPermissionAsk = (request: {
	readonly toolId: string;
	readonly detail: string;
	readonly summary: string;
}) => Promise<'allow' | 'deny'>;

export type CapabilityEditorBus = (
	intent: string,
	payload: unknown,
) => Promise<unknown>;

export type CapabilityAuthorize = (call: {
	readonly toolId: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
}) => Promise<'allow' | 'deny'>;

export type CapsFor<Ids extends readonly NodeCapabilityId[]> = object &
	([Ids[number]] extends [never]
		? Record<string, never>
		: UnionToIntersection<CapabilityFields[Ids[number]]>);

export const isNodeCapabilityId = (value: string): value is NodeCapabilityId =>
	(NODE_CAPABILITY_IDS as readonly string[]).includes(value);

export const uniqueCapabilityIds = (
	ids: readonly NodeCapabilityId[],
): readonly NodeCapabilityId[] => [...new Set(ids)];
