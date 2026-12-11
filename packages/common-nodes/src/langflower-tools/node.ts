import type { CapabilityEditorBus } from '@langflower/node-sdk';
import {
	defineReactiveNode,
	TOOL_HANDLE_WIRE_TYPE,
	type ToolHandler,
} from '@langflower/node-sdk';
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

const NODE_PROPERTY = {
	type: 'string',
	description: 'The node: its id, or its label when no other node has it.',
};

/** A node end of a wire: `"node.port"`, the node by id, ref or label. */
const WIRE_END = (side: 'an output' | 'an input') => ({
	type: 'string',
	description: `"node.port", the port being ${side} of that node.`,
});

/** An edit with only its own fields, so a model cannot mix the ops' fields. */
const editOf = (
	op: string,
	description: string,
	properties: Readonly<Record<string, unknown>>,
	required: readonly string[],
) => ({
	type: 'object',
	description,
	properties: { op: { type: 'string', enum: [op] }, ...properties },
	required: ['op', ...required],
	additionalProperties: false,
});

/**
 * One schema per op (`anyOf`): a flat object with every op's fields let a
 * model send `addWire` with `type` or `removeNode` with `to` (live-edit
 * real-model check, 2026-12-06). The server still checks every edit.
 */
const EDIT_ITEM_SCHEMA = {
	description:
		'One edit. A node is its id (a ref you gave is its id) or its label.',
	anyOf: [
		editOf(
			'addNode',
			'Add a node. ref is its new id: letters, digits, - and _.',
			{
				ref: { type: 'string' },
				type: { type: 'string' },
				label: { type: 'string' },
				position: {
					type: 'object',
					properties: {
						x: { type: 'number' },
						y: { type: 'number' },
					},
					required: ['x', 'y'],
					additionalProperties: false,
				},
			},
			['ref', 'type'],
		),
		editOf(
			'removeNode',
			'Remove a node and its wires.',
			{ node: NODE_PROPERTY },
			['node'],
		),
		editOf(
			'addWire',
			'Wire an output to an input.',
			{ from: WIRE_END('an output'), to: WIRE_END('an input') },
			['from', 'to'],
		),
		editOf(
			'removeWire',
			'Remove the wire between an output and an input.',
			{ from: WIRE_END('an output'), to: WIRE_END('an input') },
			['from', 'to'],
		),
	],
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
			'Read the topology of a workflow: its nodes (id, type, label; you are marked "(you)") and its wires as node.port → node.port. Settings and input values of a node: read_node.',
		inputSchema: {
			type: 'object',
			properties: {
				workflow: {
					description:
						'"current" (default: the open workflow), a workflow id or name.',
					anyOf: [{ type: 'string' }],
				},
			},
			additionalProperties: false,
		},
		handler: workflowToolHandler('workflow.read', true),
	},
	{
		toolId: 'describe_node_types',
		description:
			'Without types: one line per node type you can add. With types: the full description, input ports (wire type, whether it takes a value, default, allowed values), output ports, and settings (default, allowed values). Pass parts to get only some of these.',
		inputSchema: {
			type: 'object',
			properties: {
				types: {
					type: 'array',
					items: { type: 'string' },
					description: 'Node types to describe in full.',
				},
				parts: {
					type: 'array',
					items: {
						type: 'string',
						enum: ['description', 'inputs', 'outputs', 'settings'],
					},
					description: 'Only these parts. Default: all of them.',
				},
			},
			additionalProperties: false,
		},
		handler: workflowToolHandler('nodeTypes.describe'),
	},
	{
		toolId: 'edit_workflow',
		description:
			'Change the topology of any workflow of this project, or create one: add or remove nodes, add or remove wires. The label, settings and input values of a node change with edit_node. Every edit is checked first; if one fails, nothing changes and the reasons are returned. The open workflow changes on every open tab, is arranged and zoomed to fit, and stays unsaved until the user saves it. Other workflows are saved to their file. During a run you may add nodes and wires, which take effect now once wired to the run (for example a gate beside your loop with the user: an existing output → the gate → previews, or a loop handle → the gate → back into the loop handle, which you then call as a tool); wire or unwire tools to agents (callable from your next step); and remove nodes added during the run. The nodes the run started with stay until it stops.',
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
		handler: workflowToolHandler('workflow.edit', true),
	},
	{
		toolId: 'read_node',
		description:
			'Read one node of a workflow: every setting the inspector shows (value or default, allowed values, tool permissions per wired tool) and every input that takes a value (value or default, allowed values, and whether a wire feeds it instead).',
		inputSchema: {
			type: 'object',
			properties: { workflow: WORKFLOW_PROPERTY, node: NODE_PROPERTY },
			required: ['node'],
			additionalProperties: false,
		},
		handler: workflowToolHandler('node.read'),
	},
	{
		toolId: 'edit_node',
		description:
			'Change one node of a workflow, as the inspector does: its label, settings (for example model, system prompt, role preset, tool permissions as { toolId: decision }) and input values. Only the fields you pass change; read_node shows names and allowed values. A wired input takes no value. The open workflow changes on every open tab and stays unsaved; other workflows are saved to their file. During a run, the node takes new settings and input values from its next step (an agent on its next turn). Setting the command of a CLI or CLI Gate stores the text and does not run it. Trying that command, or wiring a value into command, is the launch and follows your bash permission.',
		inputSchema: {
			type: 'object',
			properties: {
				workflow: WORKFLOW_PROPERTY,
				node: NODE_PROPERTY,
				label: { type: 'string' },
				settings: {
					...RECORD,
					description: 'Setting → new value.',
				},
				inputs: {
					...RECORD,
					description: 'Input port → new value.',
				},
			},
			required: ['node'],
			additionalProperties: false,
		},
		handler: workflowToolHandler('node.edit', true),
	},
	{
		toolId: 'try_node',
		description:
			'Run a palette node (built-in or compiled custom) once on its own, outside every workflow (also while one runs), with the inputs and settings you give, and get what each output gave or the error. Use it to check a node before you wire it, for example that a gate both passes and fails. A CLI or CLI Gate runs its command under your bash permission: deny refuses it, ask asks the user first. Inputs you leave out get their default; an input with no default and no value never arrives, so the node may give nothing. It ends when the outputs go quiet or after timeoutSeconds.',
		inputSchema: {
			type: 'object',
			properties: {
				nodeType: {
					type: 'string',
					description:
						'Node type, as describe_node_types or compile_custom_nodes lists it.',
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
		handler: workflowToolHandler('node.try', true),
	},
	{
		toolId: 'view_harness_settings',
		description:
			'Read-only view of the effective harness settings (merged project > global): default model and embedding, configured providers (id, name, baseURL, hasApiKey, models list — never apiKey values or env/secret refs), MCP servers (id, kind, command/urlHost, header keys only), permission floor, harness sandbox, and skills catalog. Use to pick a provider/model id or check what MCP is available. Never reveals secrets.',
		inputSchema: {
			type: 'object',
			properties: {},
			additionalProperties: false,
		},
		handler: workflowToolHandler('harness.settings.view'),
	},
	{
		toolId: 'activate_workflow',
		description:
			"Open a workflow in the editor with a fresh session from its saved file. This STOPS your run immediately — make it your last act: explain to the user what you built and ask_user for consent BEFORE calling, and prefill the new workflow's Chat Input inputs.message with edit_node first so the next agent starts with context. Your conversation stays in its session tab; nothing is lost. Refuses when the open workflow has unsaved edits outside a session (ask the user to save or discard) and when the target file needs repair (it lists every dropped node/edge id — fix them with edit_workflow and retry). The already-open workflow is allowed: the run stops and a fresh session opens from the saved file.",
		inputSchema: {
			type: 'object',
			properties: {
				workflow: {
					type: 'string',
					description:
						'A workflow id or name, or "current" for the open one. Create new workflows with edit_workflow first.',
				},
			},
			required: ['workflow'],
			additionalProperties: false,
		},
		handler: workflowToolHandler('workflow.activate'),
	},
];

/**
 * Emits Langflower bus tools for agent inventory. Recompile is unsafe:
 * wire this node’s `tools` into the agent (starter Helper).
 */
export const langflowerToolsNode = defineReactiveNode({
	type: 'common-langflower-tools',
	displayName: 'Langflower Tools',
	category: 'Tools',
	description: `
Wire this into an agent so it can recompile custom nodes from chat (same intent as Custom → **Update**), read and edit any workflow of the project (also the open one while it runs), read and change any node's settings and input values, try a custom node on its own, and arrange the canvas (same as the canvas Arrange button).

Wiring this node is what lets an agent change workflows: without it, an agent cannot.

On starter, the Helper already has this wired.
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
