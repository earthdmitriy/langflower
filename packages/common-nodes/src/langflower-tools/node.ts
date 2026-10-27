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
Wire this into an agent so it can recompile custom nodes from chat (same intent as Custom → **Update**) and arrange the canvas (same as the canvas Arrange button).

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
