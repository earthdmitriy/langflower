import type {
	InlineSelectOption,
	ReactiveNodeDefinition,
} from '@langflower/node-sdk';
import { formatWireType } from '@langflower/runtime';
import { resolveUiSchemaOptions } from '@langflower/shared/langflower-config/resolve-ui-schema-options.js';
import type { LangflowerConfig } from '@langflower/shared/types/langflower-config.js';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import { isRunActive } from '../apply-editor-mutation.js';
import {
	resolveWorkflow,
	type WorkflowToolDeps,
	type WorkflowToolResult,
} from './edit-workflow.js';
import { inlineKind } from './node-fields.js';

const titleOf = (node: WorkflowNodePersisted): string =>
	node.ui.label?.trim() || node.id;

const compact = (value: unknown): string => JSON.stringify(value);

const firstLine = (text: string | undefined): string =>
	(text ?? '').trim().split('\n')[0] ?? '';

/** Every workflow, and which one is open or running. */
export const listWorkflows = async (
	deps: WorkflowToolDeps,
): Promise<WorkflowToolResult> => {
	const listed = await deps.workflowService.list();
	const openId = deps.session.activeWorkflow?.workflowId;
	const running = isRunActive(deps.session);

	return {
		ok: true,
		text:
			listed.length === 0
				? 'No workflows yet. Create one with edit_workflow and { "create": "Name" }.'
				: listed
						.map(
							(entry) =>
								`- ${entry.name} (${entry.workflowId})${entry.workflowId === openId ? (running ? ' — open, running' : ' — open') : ''}`,
						)
						.join('\n'),
	};
};

/**
 * The topology: nodes (id, type, label), then the wires as `node.port`.
 * Settings and input values: `read_node`.
 */
export const readWorkflow = async (
	deps: WorkflowToolDeps,
	request: { readonly workflow?: unknown },
	callerId: string | undefined,
): Promise<WorkflowToolResult> => {
	const resolved = await resolveWorkflow(deps, request.workflow);

	if (!resolved.ok) {
		return { ok: false, text: resolved.message };
	}

	const { document } = resolved.workflow;
	const byId = new Map(document.graph.nodes.map((node) => [node.id, node]));
	const nameOf = (nodeId: string): string => {
		const node = byId.get(nodeId);
		return node === undefined ? nodeId : titleOf(node);
	};
	const state =
		resolved.workflow.kind === 'open'
			? isRunActive(deps.session)
				? 'open, running'
				: 'open'
			: 'not open';

	return {
		ok: true,
		text: [
			`Workflow "${document.metadata.name}" (${document.workflowId}) — ${state}`,
			'Nodes:',
			...document.graph.nodes.map(
				(node) =>
					`- ${titleOf(node)} — id ${node.id}, type ${node.type}${node.id === callerId ? ' (you)' : ''}`,
			),
			'Settings and input values: read_node.',
			'Wires:',
			...document.graph.edges.map(
				(edge) =>
					`- ${nameOf(edge.fromNodeId)}.${edge.fromPort[0]} → ${nameOf(edge.toNodeId)}.${edge.toPort[0]}`,
			),
		].join('\n'),
	};
};

const PARTS = ['description', 'inputs', 'outputs', 'settings'] as const;

type Part = (typeof PARTS)[number];

const isPart = (value: unknown): value is Part =>
	typeof value === 'string' && (PARTS as readonly string[]).includes(value);

const choicesText = (options: readonly InlineSelectOption[]): string =>
	options.map((option) => compact(option.value)).join(' | ');

/** Settings choices the project can resolve without a node on the canvas. */
const settingChoices = (
	config: LangflowerConfig,
	item: ReactiveNodeDefinition['uiSchema'][number],
): string => {
	if (item.optionsSource === 'node.wiredTools') {
		return ', a decision per tool wired into the node (see read_node)';
	}

	if (item.optionsSource === 'langflower.models') {
		return ', a model of the chosen provider';
	}

	const options = resolveUiSchemaOptions(config, item, {});
	return options.length > 0 ? `, one of ${choicesText(options)}` : '';
};

const describeOne = (
	definition: ReactiveNodeDefinition,
	config: LangflowerConfig,
	parts: ReadonlySet<Part>,
): string =>
	[
		`## ${definition.type} — ${definition.displayName}`,
		...(parts.has('description')
			? [(definition.description ?? '').trim()]
			: [firstLine(definition.description)]),
		...(parts.has('inputs')
			? [
					'Inputs:',
					...definition.inputsConfigs.flatMap((port) => {
						if (typeof port.portId !== 'string') {
							return [];
						}
						const editable = inlineKind(port.inline);
						return [
							`- ${port.portId}: ${formatWireType(port.wireType)}${port.mode !== undefined && port.mode !== 'single' ? `, many wires (${port.mode})` : ''}${port.required === true ? ', required' : ''}${
								editable === undefined
									? ''
									: `, takes a ${editable.kind} value${port.defaultValue !== undefined ? ` (default ${compact(port.defaultValue)})` : ''}${editable.options !== undefined && editable.options.length > 0 ? `, one of ${choicesText(editable.options)}` : ''}`
							}${port.description !== undefined ? ` — ${firstLine(port.description)}` : ''}`,
						];
					}),
				]
			: []),
		...(parts.has('outputs')
			? [
					'Outputs:',
					...definition.outputsConfigs.flatMap((port) =>
						typeof port.portId !== 'string'
							? []
							: [
									`- ${port.portId}: ${formatWireType(port.wireType)}${port.description !== undefined ? ` — ${firstLine(port.description)}` : ''}`,
								],
					),
				]
			: []),
		...(parts.has('settings')
			? [
					'Settings:',
					...definition.uiSchema.map(
						(item) =>
							`- ${item.field}: ${item.type}${item.default !== undefined ? `, default ${compact(item.default)}` : ''}${settingChoices(config, item)}${item.label !== undefined ? ` — ${item.label}` : ''}`,
					),
				]
			: []),
	]
		.filter((line) => line.length > 0)
		.join('\n');

/**
 * Without types: one line per type. With types: everything about them, or
 * only the `parts` asked for (description, inputs, outputs, settings).
 */
export const describeNodeTypes = (
	definitions: readonly ReactiveNodeDefinition[],
	config: LangflowerConfig,
	request: { readonly types?: unknown; readonly parts?: unknown },
): WorkflowToolResult => {
	const wanted = Array.isArray(request.types)
		? request.types.filter(
				(type): type is string => typeof type === 'string',
			)
		: [];
	const asked = Array.isArray(request.parts)
		? request.parts.filter(isPart)
		: [];
	const parts = new Set<Part>(asked.length > 0 ? asked : PARTS);

	if (wanted.length === 0) {
		return {
			ok: true,
			text: [
				'Node types (pass types to see their ports and settings):',
				...[...definitions]
					.sort((left, right) => left.type.localeCompare(right.type))
					.map(
						(definition) =>
							`- ${definition.type} — ${definition.displayName}${definition.category !== undefined ? ` [${definition.category}]` : ''}: ${firstLine(definition.description)}`,
					),
			].join('\n'),
		};
	}

	const byType = new Map(definitions.map((item) => [item.type, item]));
	const missing = wanted.filter((type) => !byType.has(type));

	return {
		ok: missing.length === 0,
		text: [
			...wanted.flatMap((type) => {
				const definition = byType.get(type);
				return definition === undefined
					? []
					: [describeOne(definition, config, parts)];
			}),
			...(missing.length > 0
				? [
						`Unknown types: ${missing.join(', ')}. Call without types to list them.`,
					]
				: []),
		].join('\n\n'),
	};
};
