import type { HitlUploadedFile } from '@langflower/node-sdk';
import type { BackgroundTaskRegistry } from './background-tasks.js';
import {
	BUILTIN_REGISTRATIONS,
	BUILTIN_TOOL_IDS,
	invokeBuiltin,
	isBuiltinToolId,
	type HandlerContext,
} from './builtins/catalog.js';
import { deniedToolResult, gateToolCall } from './gate-tool-call.js';
import type {
	Harness,
	ToolInvokeCall,
	ToolInvokeResult,
} from './harness-types.js';
import {
	DEFAULT_PERMISSION_CONFIG,
	permissionDetailsForCall,
	resolvePermission,
	type DecideInput,
	type PermissionAskRequest,
	type PermissionConfig,
	type PermissionDecision,
} from './permission.js';

export type { Harness, ToolInvokeCall, ToolInvokeResult };
export type {
	BackgroundTaskKillResult,
	BackgroundTaskRegistry,
	BackgroundTaskSnapshot,
	BackgroundTaskSpawnInput,
	BackgroundTaskSpawnOutcome,
	BackgroundTaskStatus,
	CreateBackgroundTaskRegistryOptions,
} from './background-tasks.js';
export { createBackgroundTaskRegistry } from './background-tasks.js';
export type { BuiltinToolRegistration } from './harness-types.js';
export type { PermissionAskRequest, PermissionConfig };
export type {
	AskUserAnswer,
	AskUserRequest,
	StageSessionUpload,
	StageSessionUploadInput,
} from './builtins/types.js';

export type CreateHarnessOptions = {
	readonly projectRoot: string;
	readonly denyPaths?: readonly string[];
	/**
	 * Absolute (or project-relative) directories trusted outside the project
	 * root — e.g. an Obsidian vault (`harness.allowedRoots` in jsonc).
	 */
	readonly allowedRoots?: readonly string[];
	/**
	 * When false (default), bash handler refuses even after permission allow.
	 * Server sets true and relies on {@link permission} for ask/deny.
	 */
	readonly bashEnabled?: boolean;
	/** In-memory background task registry for the `background_task` builtin. */
	readonly backgroundTasks?: BackgroundTaskRegistry;
	/** See {@link HandlerContext.hasLangflowerTools}. Missing → false. */
	readonly hasLangflowerTools?: () => boolean;
	/** OpenCode-style rules from `langflower.jsonc` (merged over defaults). */
	readonly permission?: PermissionConfig;
	/**
	 * Called when policy resolves to `ask`. Return allow/deny.
	 * Missing callback + ask → fail closed (deny).
	 */
	readonly requestPermission?: (
		request: PermissionAskRequest,
		signal?: AbortSignal,
	) => Promise<PermissionDecision>;
	/** Who called this agent, and the Foreman wired to it. */
	readonly launch?: {
		readonly caller?: DecideInput['caller'];
		readonly foremanNodeId?: string;
	};
	/**
	 * Called by the `ask_user` builtin. Missing hook → invoke fails closed.
	 */
	readonly askUser?: HandlerContext['askUser'];
	/**
	 * Called by an in-scope media `read`. Missing hook → that read fails closed.
	 */
	readonly stageSessionUpload?: HandlerContext['stageSessionUpload'];
};

/**
 * Project-root sandboxed harness for Langflower **builtin** agent tools.
 * Domain/custom tools expose `ToolHandle.invoke` (imported from
 * `@langflower/tools` domain configs) — not via a hidden toolId registry here.
 */
export const createProjectHarness = (
	options: CreateHarnessOptions,
): Harness => {
	const ctx: HandlerContext = {
		projectRoot: options.projectRoot,
		denyPaths: options.denyPaths ?? [],
		allowedRoots: options.allowedRoots ?? [],
		bashEnabled: options.bashEnabled === true,
		...(options.backgroundTasks !== undefined
			? { backgroundTasks: options.backgroundTasks }
			: {}),
		...(options.hasLangflowerTools !== undefined
			? { hasLangflowerTools: options.hasLangflowerTools }
			: {}),
		...(options.askUser !== undefined ? { askUser: options.askUser } : {}),
		...(options.stageSessionUpload !== undefined
			? { stageSessionUpload: options.stageSessionUpload }
			: {}),
	};
	const permission: PermissionConfig = {
		...DEFAULT_PERMISSION_CONFIG,
		...(options.permission ?? {}),
	};
	const grants = new Set<string>();

	const deniedDetail = (
		toolId: string,
		details: readonly string[],
	): string => {
		const denied = details.find(
			(detail) =>
				resolvePermission(permission, toolId, detail) === 'deny',
		);

		return denied ?? details.join(' → ');
	};

	const gate = (
		toolId: string,
		details: readonly string[],
		signal?: AbortSignal,
	) =>
		gateToolCall({
			toolId,
			details,
			grants,
			permission,
			...(options.requestPermission !== undefined
				? { requestPermission: options.requestPermission }
				: {}),
			...(options.launch !== undefined ? { launch: options.launch } : {}),
			...(signal !== undefined ? { signal } : {}),
		});

	return {
		listBuiltinRegistrations: () => BUILTIN_REGISTRATIONS,
		authorize: async (call) => {
			const toolId = call.toolId.trim();
			const details = permissionDetailsForCall(toolId, call.args);
			return gate(toolId, details, call.signal);
		},
		invoke: async (call) => {
			const toolId = call.toolId.trim();

			if (!isBuiltinToolId(toolId)) {
				return {
					ok: false,
					text: `Unknown builtin tool «${call.toolId}». Available: ${BUILTIN_TOOL_IDS.join(', ')}. Domain/custom tools must expose registration.handler (import from @langflower/tools), not harness toolId lookup.`,
				};
			}

			const details = permissionDetailsForCall(toolId, call.args);
			const access = await gate(toolId, details, call.signal);

			if (access === 'deny') {
				return deniedToolResult(toolId, deniedDetail(toolId, details));
			}

			try {
				const stagedFiles: HitlUploadedFile[] = [];
				const stage = ctx.stageSessionUpload;
				const invokeCtx: HandlerContext = {
					...ctx,
					...(call.signal !== undefined
						? { signal: call.signal }
						: {}),
					...(stage !== undefined
						? {
								stageSessionUpload: async (input) => {
									const file = await stage(input);
									stagedFiles.push(file);
									return file;
								},
							}
						: {}),
					recordStagedFiles: (files) => {
						stagedFiles.push(...files);
					},
				};
				const text = await invokeBuiltin(toolId, invokeCtx, call.args);
				return {
					ok: true,
					text,
					...(stagedFiles.length > 0 ? { stagedFiles } : {}),
				};
			} catch (error) {
				const text =
					error instanceof Error ? error.message : String(error);
				return { ok: false, text };
			}
		},
	};
};

export { wrapBuiltinToolHandles } from './wrap-builtin-tool-handles.js';
export { BUILTIN_TOOL_IDS, isBuiltinToolId } from './builtins/catalog.js';
export { failedBashExit } from './builtins/bash/tool.js';
