import {
	parseLlmRolePreset,
	resolveEffectiveToolPermissions,
} from '@langflower/common-nodes/ai/llm-role-preset';
import {
	SHELL_COMMAND_NODE_TYPES,
	SHELL_COMMAND_INPUT,
} from '@langflower/common-nodes/cli/shell-command-nodes';
import type {
	RunnerPermissionAskPayload,
	RunnerPermissionReplyPayload,
} from '@langflower/shared/types/langflower-config.js';
import {
	DEFAULT_PERMISSION_CONFIG,
	formatPermissionDeniedText,
	mergeProjectAndNodePermissions,
	permissionAskSummary,
	resolvePermission,
} from '@langflower/tools/permission';
import type { ServerContext } from '../../server-context.js';
import type { LangflowerSession } from '../../session/langflower-session.js';
import type { WorkflowToolResult } from './edit-workflow.js';

/**
 * Checks a shell command an agent sets or tries on a CLI node. Gives the
 * refusal when the agent may not run it, `undefined` when it may.
 */
export type ShellGate = (
	nodeType: string,
	command: unknown,
) => Promise<WorkflowToolResult | undefined>;

/**
 * Checks new wires into the `command` input of the given node types. Gives
 * the refusal when the agent may not wire text it cannot be asked about.
 */
export type ShellWiringGate = (
	nodeTypes: readonly string[],
) => Promise<WorkflowToolResult | undefined>;

export type ShellGateDeps = {
	readonly session: LangflowerSession;
	readonly langflowerConfigService: ServerContext['langflowerConfigService'];
	readonly emitPermissionAsk: (payload: RunnerPermissionAskPayload) => void;
	readonly emitPermissionAccepted: (
		payload: RunnerPermissionReplyPayload,
	) => void;
};

/** The command text of a node's `inputs` (or `try_node` inputs), if any. */
export const commandOf = (inputs: Readonly<Record<string, unknown>>): unknown =>
	inputs[SHELL_COMMAND_INPUT];

/** The project floor merged with the calling agent node's `toolPermissions`. */
const callerPermission = async (
	deps: ShellGateDeps,
	callerId: string | undefined,
) => {
	const config = await deps.langflowerConfigService.read();
	const caller = deps.session.activeWorkflow?.graph.nodes.find(
		(node) => node.id === callerId,
	);

	return mergeProjectAndNodePermissions(
		config.permission,
		caller === undefined
			? undefined
			: resolveEffectiveToolPermissions(
					parseLlmRolePreset(caller.params.rolePreset),
					caller.params.toolPermissions,
				),
	);
};

const refused = (text: string): WorkflowToolResult => ({ ok: false, text });

/**
 * A CLI node runs its command with no harness ask, so an agent that sets or
 * tries one would run shell commands past its `bash` permission. Hold the
 * caller to the same decision the `bash` tool gets: the project floor merged
 * with the agent node's `toolPermissions`; `ask` is the usual
 * `runner.permission.ask`. Hand-built workflows are not checked here.
 */
export const createShellGate =
	(deps: ShellGateDeps, callerId: string | undefined): ShellGate =>
	async (nodeType, command) => {
		if (
			!SHELL_COMMAND_NODE_TYPES.includes(nodeType) ||
			typeof command !== 'string' ||
			command.trim().length === 0
		) {
			return undefined;
		}

		const permission = await callerPermission(deps, callerId);
		const decision = resolvePermission(permission, 'bash', command);

		if (decision === 'allow') {
			return undefined;
		}

		if (decision === 'deny') {
			return refused(
				`Nothing changed or run. ${formatPermissionDeniedText('bash', command)} ${nodeType} runs shell commands, so it follows your bash permission.`,
			);
		}

		if (callerId === undefined || deps.session.runId === undefined) {
			return refused(
				`Nothing changed or run. ${nodeType} runs shell commands and your bash permission is ask, but there is no run to ask the user in.`,
			);
		}

		const answer = await deps.session.permissionAsks.requestPermission(
			String(deps.session.runId),
			callerId,
			{
				toolId: 'bash',
				detail: command,
				summary: permissionAskSummary('bash', command),
			},
			deps.emitPermissionAsk,
			deps.emitPermissionAccepted,
		);

		return answer === 'allow'
			? undefined
			: refused(
					`Nothing changed or run. The user denied bash: ${command}. ${nodeType} runs shell commands, so it follows your bash permission.`,
				);
	};

/**
 * A wire into `command` carries text the planner cannot see, so there is no
 * command to ask about. An agent may make that wire only when every `bash`
 * rule it has is `allow`; otherwise it sets the command with `edit_node`,
 * which follows its `bash` permission. Without a caller (hand-built
 * workflows) nothing is checked.
 */
export const createShellWiringGate =
	(deps: ShellGateDeps, callerId: string | undefined): ShellWiringGate =>
	async (nodeTypes) => {
		if (callerId === undefined || nodeTypes.length === 0) {
			return undefined;
		}

		const permission = await callerPermission(deps, callerId);
		const rules = {
			...DEFAULT_PERMISSION_CONFIG,
			...permission,
		}['bash'];
		const allowsAnyCommand =
			rules === 'allow' ||
			(typeof rules === 'object' &&
				Object.values(rules).every((decision) => decision === 'allow'));

		return allowsAnyCommand
			? undefined
			: refused(
					`Nothing changed. ${[...new Set(nodeTypes)].join(', ')} runs its command as a shell command, and a wire into "command" carries text that cannot be checked or asked about, so it needs your bash permission to be allow for every command. Set the command with edit_node instead: it follows your bash permission (deny refuses, ask asks the user).`,
				);
	};
