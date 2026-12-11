import type { ToolInvokeResult } from './harness-types.js';
import {
	decide,
	formatPermissionDeniedText,
	grantKeyForCall,
	permissionAskSummary,
	resolvePermission,
	type DecideInput,
	type PermissionAskRequest,
	type PermissionConfig,
	type PermissionDecision,
} from './permission.js';

export type GateToolCallOptions = {
	readonly toolId: string;
	readonly details: readonly string[];
	readonly grants: Set<string>;
	readonly permission: PermissionConfig;
	readonly requestPermission?: (
		request: PermissionAskRequest,
		signal?: AbortSignal,
	) => Promise<PermissionDecision>;
	readonly signal?: AbortSignal;
	/** Direct caller and this agent's Foreman. Absent keeps the cell's own decision. */
	readonly launch?: {
		readonly caller?: DecideInput['caller'];
		readonly foremanNodeId?: string;
	};
};

export const deniedToolResult = (
	toolId: string,
	detail: string,
): ToolInvokeResult => ({
	ok: false,
	text: formatPermissionDeniedText(toolId, detail),
});

/** Shared ask/grant/deny sequencing for project harness builtins. */
export const gateToolCall = async (
	options: GateToolCallOptions,
): Promise<'allow' | 'deny'> => {
	const { toolId, grants, permission, requestPermission } = options;
	const details = options.details.length > 0 ? options.details : ['*'];

	if (toolId === 'bash') {
		const detail = details[0] ?? '';

		if (grants.has(grantKeyForCall(toolId, detail))) {
			return 'allow';
		}

		const verdict = decide({
			kind: 'text',
			permission,
			command: detail,
			...(options.launch?.caller !== undefined
				? { caller: options.launch.caller }
				: {}),
			...(options.launch?.foremanNodeId !== undefined
				? { foremanNodeId: options.launch.foremanNodeId }
				: {}),
		});

		if (verdict.outcome === 'allow') {
			return 'allow';
		}

		if (verdict.outcome === 'refuse' || requestPermission === undefined) {
			return 'deny';
		}

		const reply = await requestPermission(
			{
				toolId,
				detail,
				summary: permissionAskSummary(toolId, detail),
				rule: verdict.rule,
				pattern: verdict.pattern,
				answerer: verdict.answerer,
			},
			options.signal,
		);

		if (reply === 'allow') {
			grants.add(grantKeyForCall(toolId, detail));
			return 'allow';
		}

		return 'deny';
	}

	const pendingAsk: string[] = [];

	for (const detail of details) {
		if (grants.has(grantKeyForCall(toolId, detail))) {
			continue;
		}

		const decision = resolvePermission(permission, toolId, detail);

		if (decision === 'deny') {
			return 'deny';
		}

		if (decision === 'ask') {
			pendingAsk.push(detail);
		}
	}

	if (pendingAsk.length === 0) {
		return 'allow';
	}

	if (requestPermission === undefined) {
		return 'deny';
	}

	const combined = details.join(' → ');
	const reply = await requestPermission(
		{
			toolId,
			detail: combined,
			summary: permissionAskSummary(toolId, combined),
		},
		options.signal,
	);

	if (reply === 'allow') {
		for (const detail of pendingAsk) {
			grants.add(grantKeyForCall(toolId, detail));
		}

		return 'allow';
	}

	return 'deny';
};
