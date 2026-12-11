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
	bashPolicy,
	decide,
	formatPermissionDeniedText,
	mergeProjectAndNodePermissions,
	permissionAskSummary,
	type DirectCaller,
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

const foremanOf = (
	deps: ShellGateDeps,
	nodeId: string | undefined,
): string | undefined => {
	if (nodeId === undefined) {
		return undefined;
	}

	const edge = deps.session.activeWorkflow?.graph.edges.find(
		(item) => item.toNodeId === nodeId && item.toPort[0] === 'foreman',
	);

	return edge === undefined ? undefined : String(edge.fromNodeId);
};

/** The direct caller's bash posture, read from the open graph. */
export const directCallerOf = async (
	deps: ShellGateDeps,
	nodeId: string,
): Promise<DirectCaller | undefined> => {
	const node = deps.session.activeWorkflow?.graph.nodes.find(
		(item) => item.id === nodeId,
	);

	if (node === undefined) {
		return undefined;
	}

	const permission = await callerPermission(deps, nodeId);
	const foremanNodeId = foremanOf(deps, nodeId);

	return {
		policy: bashPolicy(permission, foremanNodeId !== undefined),
		...(foremanNodeId !== undefined ? { foremanNodeId } : {}),
	};
};

/**
 * Trying a CLI command is a text launch. Storing the command is not: callers
 * that only save text do not use this gate.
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
		const foremanNodeId = foremanOf(deps, callerId);
		const verdict = decide({
			kind: 'text',
			permission,
			command,
			...(foremanNodeId !== undefined ? { foremanNodeId } : {}),
		});

		if (verdict.outcome === 'allow') {
			return undefined;
		}

		if (verdict.outcome === 'refuse') {
			return refused(
				`Nothing changed or run. ${formatPermissionDeniedText('bash', command)} ${nodeType} runs shell commands, so it follows your bash permission. Matched «${verdict.pattern}».`,
			);
		}

		if (
			verdict.answerer.kind === 'person' &&
			(callerId === undefined || deps.session.runId === undefined)
		) {
			return refused(
				`Nothing changed or run. ${nodeType} runs shell commands and your bash permission is ask, but there is no run to ask the user in.`,
			);
		}

		if (callerId === undefined || deps.session.runId === undefined) {
			return refused(
				`Nothing changed or run. ${nodeType} runs shell commands, and the Foreman that should review it is not on this run.`,
			);
		}

		const answer = await deps.session.permissionAsks.requestPermission(
			String(deps.session.runId),
			callerId,
			{
				toolId: 'bash',
				detail: command,
				summary: permissionAskSummary('bash', command),
				rule: verdict.rule,
				pattern: verdict.pattern,
				answerer: verdict.answerer,
			},
			deps.emitPermissionAsk,
			deps.emitPermissionAccepted,
		);
		const deniedBy =
			verdict.answerer.kind === 'foreman'
				? `Foreman ${verdict.answerer.nodeId} denied bash`
				: 'The user denied bash';

		return answer === 'allow'
			? undefined
			: refused(
					`Nothing changed or run. ${deniedBy}: ${command}. ${nodeType} runs shell commands, so it follows your bash permission.`,
				);
	};

/** A launch with no command text. Allow only when every bash rule is allow. */
export const createNoTextLaunchGate =
	(deps: ShellGateDeps, callerId: string | undefined): ShellGate =>
	async () => {
		if (callerId === undefined) {
			return undefined;
		}

		const permission = await callerPermission(deps, callerId);
		const verdict = decide({ kind: 'no-text', permission });

		return verdict.outcome === 'allow'
			? undefined
			: refused(
					'Nothing changed or run. This launch has no command text to check, and your bash permission is not allow for every command.',
				);
	};

/** A further workflow call. A deny caller cannot make it. */
export const createWorkflowCallGate =
	(deps: ShellGateDeps, callerId: string | undefined): ShellGate =>
	async () => {
		if (callerId === undefined) {
			return undefined;
		}

		const caller = await directCallerOf(deps, callerId);
		const verdict = decide({
			kind: 'workflow-call',
			...(caller !== undefined ? { caller } : {}),
		});

		return verdict.outcome === 'allow'
			? undefined
			: refused(
					'Nothing changed or run. Your bash permission is deny, so this call is refused.',
				);
	};

/**
 * A wire into `command` carries text the planner cannot see, so there is no
 * command to ask about. An agent may make that wire only when every `bash`
 * rule it has is `allow`. Setting the command with `edit_node` stores the
 * text and does not run it. Without a caller (hand-built workflows) nothing
 * is checked.
 */
export const createShellWiringGate =
	(deps: ShellGateDeps, callerId: string | undefined): ShellWiringGate =>
	async (nodeTypes) => {
		if (callerId === undefined || nodeTypes.length === 0) {
			return undefined;
		}

		const permission = await callerPermission(deps, callerId);
		const verdict = decide({ kind: 'no-text', permission });

		return verdict.outcome === 'allow'
			? undefined
			: refused(
					`Nothing changed. ${[...new Set(nodeTypes)].join(', ')} runs its command as a shell command, and a wire into "command" carries text that cannot be checked or asked about, so it needs your bash permission to be allow for every command. Set the command with edit_node instead: that stores the text and does not run it.`,
				);
	};
