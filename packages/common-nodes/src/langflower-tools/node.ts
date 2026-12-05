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
			'No nodes moved: no workflow is loaded, or the canvas is already arranged.',
		].join('\n');
	}

	return [
		`moved: ${String(value.length)}`,
		'Arranged the canvas; positions only, sizes and wires are unchanged. The document is marked unsaved.',
	].join('\n');
};

/** Format a workflow tool result `{ ok, text }`; failures carry the reason. */
const formatWorkflowToolResult = (value: unknown): string => {
	if (!isRecord(value) || typeof value.text !== 'string') {
		return '{ ok: false }\nUnexpected result';
	}

	return value.ok === true ? value.text : `{ ok: false }\n${value.text}`;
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

const workflowToolHandler =
	(intent: string, withCaller = false) =>
	async (
		args: Readonly<Record<string, unknown>>,
		ctx: unknown,
		callerId: string | undefined,
	): Promise<string> => {
		try {
			return formatWorkflowToolResult(
				await requestBus(ctx, intent, {
					...args,
					...(withCaller && callerId !== undefined
						? { callerId }
						: {}),
				}),
			);
		} catch (error: unknown) {
			const message =
				error instanceof Error ? error.message : String(error);
			return `{ ok: false }\n${message}`;
		}
	};

const WORKFLOW_PROPERTY = {
	description:
		'"current" (default: the open workflow), a workflow id or name, or { "create": "Name" } for a new workflow.',
	anyOf: [
		{ type: 'string' },
		{
			type: 'object',
			properties: { create: { type: 'string' } },
			required: ['create'],
			additionalProperties: false,
		},
	],
};

const RECORD = { type: 'object', additionalProperties: true };

const EDIT_ITEM_SCHEMA = {
	type: 'object',
	description: [
		'One edit. Fields by op:',
		'- addNode: ref (name for later edits in this batch), type, label?, settings?, inputs?, position? { x, y }',
		'- updateNode: node, label?, settings?, inputs?',
		'- removeNode: node',
		'- addWire / removeWire: from "node.port" (an output), to "node.port" (an input)',
		'A node is its id, its label, or the ref of a node added earlier in the batch.',
	].join('\n'),
	properties: {
		op: {
			type: 'string',
			enum: [
				'addNode',
				'updateNode',
				'removeNode',
				'addWire',
				'removeWire',
			],
		},
		ref: { type: 'string' },
		type: { type: 'string' },
		node: { type: 'string' },
		label: { type: 'string' },
		settings: RECORD,
		inputs: RECORD,
		position: {
			type: 'object',
			properties: { x: { type: 'number' }, y: { type: 'number' } },
			required: ['x', 'y'],
		},
		from: { type: 'string' },
		to: { type: 'string' },
	},
	required: ['op'],
	additionalProperties: false,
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
			'Arrange every node on the canvas of the open workflow: no overlapping nodes, loops kept together with return nodes below the main flow, fewer crossing wires. Changes positions only (never sizes, wires or params) and marks the workflow unsaved. Works during a run too. Same as the canvas Arrange button.',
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
		toolId: 'list_workflows',
		description:
			'List the workflows of this project: name, id, and which one is open or running.',
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false,
		},
		handler: workflowToolHandler('workflow.list'),
	},
	{
		toolId: 'read_workflow',
		description:
			'Read a workflow: its nodes (id, type, label, settings, inputs; you are marked "(you)") and its wires as node.port → node.port.',
		inputSchema: {
			type: 'object',
			properties: { workflow: WORKFLOW_PROPERTY },
			additionalProperties: false,
		},
		handler: workflowToolHandler('workflow.read', true),
	},
	{
		toolId: 'describe_node_types',
		description:
			'Without types: one line per node type you can add. With types: their input and output ports with wire types, and their settings with defaults and allowed values.',
		inputSchema: {
			type: 'object',
			properties: {
				types: {
					type: 'array',
					items: { type: 'string' },
					description: 'Node types to describe in full.',
				},
			},
			additionalProperties: false,
		},
		handler: workflowToolHandler('nodeTypes.describe'),
	},
	{
		toolId: 'edit_workflow',
		description:
			'Change any workflow of this project, or create one: add, update or remove nodes, add or remove wires, change settings. Every edit is checked first; if one fails, nothing changes and the reasons are returned. The open workflow changes on every open tab, is arranged and zoomed to fit, and stays unsaved until the user saves it. Other workflows are saved to their file. During a run you may add nodes and wires, which take effect now (for example a gate beside your loop with the user: a value node → the gate → previews, or a loop handle → the gate → back into the loop handle, which you then call as a tool); wire or unwire tools to agents in an edit of their own (callable from your next step); and change settings (they apply on the next start).',
		inputSchema: {
			type: 'object',
			properties: {
				workflow: WORKFLOW_PROPERTY,
				edits: {
					type: 'array',
					items: EDIT_ITEM_SCHEMA,
					description: 'Applied in order, all or nothing.',
				},
			},
			required: ['edits'],
			additionalProperties: false,
		},
		handler: workflowToolHandler('workflow.edit'),
	},
	{
		toolId: 'try_node',
		description:
			'Run a compiled custom node once on its own, outside every workflow (also while one runs), with the inputs and settings you give, and get what each output gave or the error. Use it to check a node before you wire it, for example that a gate both passes and fails. Inputs you leave out get their default; an input with no default and no value never arrives, so the node may give nothing. It ends when the outputs go quiet or after timeoutSeconds.',
		inputSchema: {
			type: 'object',
			properties: {
				nodeType: {
					type: 'string',
					description:
						'Custom node type, as compile_custom_nodes lists it.',
				},
				inputs: {
					type: 'object',
					additionalProperties: true,
					description:
						'Value per input port, for example { "trigger": "answer" }.',
				},
				settings: {
					type: 'object',
					additionalProperties: true,
					description: 'Settings; the rest keep their defaults.',
				},
				timeoutSeconds: {
					type: 'number',
					description: 'Longest wait. Default 60, at most 600.',
				},
			},
			required: ['nodeType'],
			additionalProperties: false,
		},
		handler: workflowToolHandler('node.try'),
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
Wire this into an agent so it can recompile custom nodes from chat (same intent as Custom → **Update**), read and edit any workflow of the project (also the open one while it runs), try a custom node on its own, and arrange the canvas (same as the canvas Arrange button).

Wiring this node is what lets an agent change workflows: without it, an agent cannot.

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
