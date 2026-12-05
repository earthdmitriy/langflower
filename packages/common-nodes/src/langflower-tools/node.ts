import {
	defineReactiveNode,
	TOOL_HANDLE_WIRE_TYPE,
	type ToolHandler,
} from '@langflower/node-sdk';
import type { CapabilityEditorBus } from '@langflower/node-sdk';
import { emitRegistrationTools } from './emit-registration-tools.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Format `customPalette.snapshot` (RPC wait skips `compiling`). */
const formatPaletteSnapshot = (value: unknown): string => {
	if (!isRecord(value)) {
		return `{ ok: false }\nUnexpected compile result`;
	}

	const status = typeof value.status === 'string' ? value.status : 'error';
	const lines = [`status: ${status}`];
	const nodes = Array.isArray(value.nodes) ? value.nodes : [];
	const nodeTypes = nodes.flatMap((node) =>
		isRecord(node) && typeof node.type === 'string' ? [node.type] : [],
	);
	if (nodeTypes.length > 0) {
		lines.push(`nodeTypes: ${nodeTypes.join(', ')}`);
	}

	const errors = Array.isArray(value.errors) ? value.errors : [];
	if (errors.length > 0) {
		lines.push('errors:');
		for (const error of errors) {
			if (!isRecord(error)) {
				continue;
			}

			const pack =
				typeof error.packageName === 'string'
					? error.packageName
					: 'unknown';
			const message =
				typeof error.message === 'string' ? error.message : '';
			lines.push(`- ${pack}: ${message}`);
		}
	}

	return lines.join('\n');
};

/** Format the moved-node list returned by `editor.arrange.requested`. */
const formatArrangeResult = (value: unknown): string => {
	if (!Array.isArray(value)) {
		return '{ ok: false }\nUnexpected arrange result';
	}

	if (value.length === 0) {
		return [
			'moved: 0',
			'No nodes moved: the graph is locked while a run is active, no workflow is loaded, or the canvas is already arranged.',
		].join('\n');
	}

	return [
		`moved: ${String(value.length)}`,
		'Arranged the canvas; positions only, sizes and wires are unchanged. The document is marked unsaved.',
	].join('\n');
};

/** Format the result of `agentTool.connect` / `agentTool.disconnect`. */
const formatAgentToolChange = (value: unknown): string => {
	if (!isRecord(value) || value.ok !== true) {
		const message =
			isRecord(value) && typeof value.message === 'string'
				? value.message
				: 'Unexpected result';
		return `{ ok: false }\n${message}`;
	}

	const agent = String(value.agent);

	if (Array.isArray(value.removedEdges) && value.removedEdges.length > 0) {
		return `Disconnected from ${agent}. Its tools are gone from the next step. The node stays on the canvas.`;
	}

	const toolIds = Array.isArray(value.toolIds) ? value.toolIds : [];

	return toolIds.length > 0
		? `Connected to ${agent}. Callable from its next step: ${toolIds.join(', ')}.`
		: `Connected to ${agent}, but the node offers no tools in this run. They become available on the next start.`;
};

const requestBus = async (
	ctx: unknown,
	intent: string,
	payload: unknown,
): Promise<unknown> => {
	const request = (ctx as Record<string, unknown>)['requestLangflowerBus'];

	if (typeof request !== 'function') {
		throw new TypeError('request is not a function');
	}

	return (request as CapabilityEditorBus)(intent, payload);
};

const agentToolSchema = (agentDescription: string) => ({
	type: 'object',
	properties: {
		nodeType: {
			type: 'string',
			description:
				'Type of the tool node, as listed by compile_custom_nodes.',
		},
		agent: { type: 'string', description: agentDescription },
	},
	required: ['nodeType'],
	additionalProperties: false,
});

const agentToolHandler =
	(action: 'agentTool.connect' | 'agentTool.disconnect') =>
	async (
		args: Readonly<Record<string, unknown>>,
		ctx: unknown,
		callerId: string | undefined,
	): Promise<string> => {
		const agent =
			typeof args.agent === 'string' && args.agent.trim().length > 0
				? args.agent.trim()
				: callerId;

		try {
			return formatAgentToolChange(
				await requestBus(ctx, action, {
					nodeType: args.nodeType,
					agent,
				}),
			);
		} catch (error: unknown) {
			const message =
				error instanceof Error ? error.message : String(error);
			return `{ ok: false }\n${message}`;
		}
	};

const LANGFLOWER_BUS_TOOL_CONFIGS = [
	{
		toolId: 'compile_custom_nodes',
		description:
			'Recompile `.langflower/nodes/` packs, hot-swap live custom instances, and refresh the Custom palette (same intent as Custom → Update). After writing `.ts`, hashes miss and compile without force. Pass force to rebuild even when hashes match.',
		inputSchema: {
			type: 'object',
			properties: {
				force: {
					type: 'boolean',
					description:
						'Rebuild every pack even when fingerprints match (same as Custom → Update).',
				},
			},
			additionalProperties: false,
		},
		handler: (async (args, ctx) => {
			const request = (ctx as Record<string, unknown>)[
				'requestLangflowerBus'
			];

			const force = isRecord(args) && args.force === true;
			const payload = force ? { force: true } : {};

			try {
				if (typeof request !== 'function') {
					throw new TypeError('request is not a function');
				}
				const snapshot = await (request as CapabilityEditorBus)(
					'customPalette.update.requested',
					payload,
				);
				return formatPaletteSnapshot(snapshot);
			} catch (error: unknown) {
				const message =
					error instanceof Error ? error.message : String(error);
				return `{ ok: false }\n${message}`;
			}
		}) satisfies ToolHandler,
	},
	{
		toolId: 'arrange_canvas',
		description:
			'Arrange every node on the canvas of the open workflow: no overlapping nodes, loops kept together with return nodes below the main flow, fewer crossing wires. Changes positions only (never sizes, wires or params) and marks the workflow unsaved. Does nothing while a run is active. Same as the canvas Arrange button.',
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false,
		},
		handler: (async (_args, ctx) => {
			try {
				return formatArrangeResult(
					await requestBus(ctx, 'editor.arrange.requested', {}),
				);
			} catch (error: unknown) {
				const message =
					error instanceof Error ? error.message : String(error);
				return `{ ok: false }\n${message}`;
			}
		}) satisfies ToolHandler,
	},
	{
		toolId: 'connect_tool',
		description:
			"Give an agent the tools of a tool node, also during a run: adds the node to the canvas when it is missing and wires it to the agent. The tools are callable from the agent's next step. Use it after compile_custom_nodes to test a new tool node at once. Changes the open session only; the user saves the workflow.",
		inputSchema: agentToolSchema(
			'Agent that gets the tools: node id or label. Default: you.',
		),
		handler: agentToolHandler('agentTool.connect'),
	},
	{
		toolId: 'disconnect_tool',
		description:
			'Take the tools of a tool node away from an agent, also during a run. The node stays on the canvas.',
		inputSchema: agentToolSchema(
			'Agent that loses the tools: node id or label. Default: you.',
		),
		handler: agentToolHandler('agentTool.disconnect'),
	},
];

/**
 * Emits Langflower bus tools for agent inventory. Recompile is unsafe:
 * wire this node’s `tools` into the agent (starter Helper / Writer).
 */
export const langflowerToolsNode = defineReactiveNode({
	type: 'common-langflower-tools',
	displayName: 'Langflower Tools',
	category: 'Tools',
	description: `
Wire this into an agent so it can recompile custom nodes from chat (same intent as Custom → **Update**), connect tool nodes to agents while the workflow runs, and arrange the canvas (same as the canvas Arrange button).

On starter, Helper and Writer already have this wired.
`.trim(),
	requires: ['editorBus'] as const,
	uiSchema: [] as const,
	bind(ctx, { configureOutput }) {
		return {
			inputs: [],
			outputs: [
				configureOutput(
					'tools',
					emitRegistrationTools(ctx, LANGFLOWER_BUS_TOOL_CONFIGS),
					{ wireType: TOOL_HANDLE_WIRE_TYPE },
				),
			],
		};
	},
});
