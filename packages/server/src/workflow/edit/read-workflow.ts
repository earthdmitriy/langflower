import type { ReactiveNodeDefinition } from '@langflower/node-sdk';
import { formatWireType } from '@langflower/runtime';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import { isRunActive } from '../apply-editor-mutation.js';
import {
	resolveWorkflow,
	type WorkflowToolDeps,
	type WorkflowToolResult,
} from './edit-workflow.js';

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

/** Nodes with their settings and inputs, then the wires, as `node.port`. */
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
			...document.graph.nodes.map((node) =>
				[
					`- ${titleOf(node)} — id ${node.id}, type ${node.type}${node.id === callerId ? ' (you)' : ''}`,
					Object.keys(node.params).length > 0
						? `  settings: ${compact(node.params)}`
						: '',
					Object.keys(node.inputs).length > 0
						? `  inputs: ${compact(node.inputs)}`
						: '',
				]
					.filter((line) => line.length > 0)
					.join('\n'),
			),
			'Wires:',
			...document.graph.edges.map(
				(edge) =>
					`- ${nameOf(edge.fromNodeId)}.${edge.fromPort[0]} → ${nameOf(edge.toNodeId)}.${edge.toPort[0]}`,
			),
		].join('\n'),
	};
};

const describeOne = (definition: ReactiveNodeDefinition): string =>
	[
		`## ${definition.type} — ${definition.displayName}`,
		firstLine(definition.description),
		'Inputs:',
		...definition.inputsConfigs.flatMap((port) =>
			typeof port.portId !== 'string'
				? []
				: [
						`- ${port.portId}: ${formatWireType(port.wireType)}${port.mode !== undefined && port.mode !== 'single' ? `, many wires (${port.mode})` : ''}${port.required === true ? ', required' : ''}${port.inline !== undefined ? ', takes a value' : ''}${port.description !== undefined ? ` — ${firstLine(port.description)}` : ''}`,
					],
		),
		'Outputs:',
		...definition.outputsConfigs.flatMap((port) =>
			typeof port.portId !== 'string'
				? []
				: [`- ${port.portId}: ${formatWireType(port.wireType)}`],
		),
		'Settings:',
		...definition.uiSchema.map(
			(item) =>
				`- ${item.field}: ${item.type}${item.default !== undefined ? `, default ${compact(item.default)}` : ''}${item.options !== undefined && item.optionsSource === undefined ? `, one of ${item.options.map((option) => compact(option.value)).join(' | ')}` : ''}${item.label !== undefined ? ` — ${item.label}` : ''}`,
		),
	]
		.filter((line) => line.length > 0)
		.join('\n');

/** Without types: one line per type. With types: ports and settings. */
export const describeNodeTypes = (
	definitions: readonly ReactiveNodeDefinition[],
	request: { readonly types?: unknown },
): WorkflowToolResult => {
	const wanted = Array.isArray(request.types)
		? request.types.filter(
				(type): type is string => typeof type === 'string',
			)
		: [];

	if (wanted.length === 0) {
		return {
			ok: true,
			text: [
				'Node types (pass types to see ports and settings):',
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
					: [describeOne(definition)];
			}),
			...(missing.length > 0
				? [
						`Unknown types: ${missing.join(', ')}. Call without types to list them.`,
					]
				: []),
		].join('\n\n'),
	};
};
