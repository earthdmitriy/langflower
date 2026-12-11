import {
	buildToolPermissionTableRows,
	paramsAfterRolePresetApply,
	parseLlmRolePreset,
	resolveEffectiveToolPermissions,
	type ToolPermissionTableRow,
} from '@langflower/common-nodes/ai/llm-role-preset';
import type {
	InlineSelectOption,
	ReactiveNodeDefinition,
} from '@langflower/node-sdk';
import { resolveUiSchemaOptions } from '@langflower/shared/langflower-config/resolve-ui-schema-options.js';
import { resolveEnabledToolOptions } from '@langflower/shared/langflower-config/resolve-wired-tool-options.js';
import type { LangflowerConfig } from '@langflower/shared/types/langflower-config.js';
import type { EditorUpdateNodeRequestedPayload } from '@langflower/shared/types/langflower-editor.js';
import type {
	WorkflowLoadedPayload,
	WorkflowNodePersisted,
} from '@langflower/shared/types/langflower-workflow.js';
import type { NodeId } from '@langflower/runtime';
import {
	applyEditorUpdateNode,
	patchPersistedNode,
} from '../apply-editor-mutation.js';
import {
	resolveWorkflow,
	type WorkflowToolDeps,
	type WorkflowToolResult,
} from './edit-workflow.js';
import { checkSettings, checkValue, inlineKind } from './node-fields.js';
import { type ShellGate } from './shell-command-gate.js';

/** The workflow tools, plus the project config the inspector reads options from. */
export type NodeToolDeps = WorkflowToolDeps & {
	readonly config: LangflowerConfig;
};

/**
 * Storing a CLI command is authoring. Raising the permission table is a
 * no-text launch.
 */
export type EditNodeDeps = NodeToolDeps & {
	readonly gateNoText?: ShellGate;
};

type SettingItem = ReactiveNodeDefinition['uiSchema'][number];

const PERMISSION_TABLE = 'tool-permission-table';
const ROLE_PRESET = 'rolePreset';
const TOOL_PERMISSIONS = 'toolPermissions';
const PERMISSION_SETTING_FIELDS = [ROLE_PRESET, TOOL_PERMISSIONS] as const;

const failed = (text: string): WorkflowToolResult => ({ ok: false, text });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const compact = (value: unknown): string => JSON.stringify(value) ?? 'none';

const titleOf = (node: WorkflowNodePersisted): string =>
	node.ui.label?.trim() || node.id;

const findNode = (
	document: WorkflowLoadedPayload,
	name: string,
): { readonly node: WorkflowNodePersisted } | { readonly message: string } => {
	const nodes = document.graph.nodes;
	const byId = nodes.find((node) => node.id === name);
	const byLabel = nodes.filter(
		(node) => node.ui.label?.trim() === name.trim(),
	);
	const found = byId ?? (byLabel.length === 1 ? byLabel[0] : undefined);

	if (found !== undefined) {
		return { node: found };
	}

	return {
		message:
			byLabel.length > 1
				? `More than one node is labelled "${name}". Use its id: ${byLabel.map((node) => node.id).join(', ')}.`
				: `No node "${name}". Nodes: ${nodes.map((node) => `${titleOf(node)} (${node.id})`).join(', ') || 'none'}.`,
	};
};

/** The choices the inspector offers for a setting, from the project and graph. */
const choicesOf = (
	item: SettingItem,
	config: LangflowerConfig,
	document: WorkflowLoadedPayload,
	node: WorkflowNodePersisted,
): readonly InlineSelectOption[] =>
	item.optionsSource === 'node.wiredTools'
		? resolveEnabledToolOptions(document.graph, node.id)
		: resolveUiSchemaOptions(config, item, node.params);

const choiceText = (options: readonly InlineSelectOption[]): string =>
	options
		.map((option) =>
			option.title !== undefined && option.title !== option.value
				? `${compact(option.value)} (${option.title})`
				: compact(option.value),
		)
		.join(', ');

const permissionRows = (
	item: SettingItem,
	deps: NodeToolDeps,
	document: WorkflowLoadedPayload,
	node: WorkflowNodePersisted,
): readonly ToolPermissionTableRow[] =>
	buildToolPermissionTableRows(
		choicesOf(item, deps.config, document, node),
		resolveEffectiveToolPermissions(
			parseLlmRolePreset(node.params[ROLE_PRESET]),
			node.params[item.field],
		),
		deps.config.permission,
	);

const settingLines = (
	deps: NodeToolDeps,
	document: WorkflowLoadedPayload,
	node: WorkflowNodePersisted,
	item: SettingItem,
): readonly string[] => {
	const head = `- ${item.field}${item.label !== undefined ? ` (${item.label})` : ''} — ${item.type}`;

	if (item.type === PERMISSION_TABLE) {
		const rows = permissionRows(item, deps, document, node);
		return [
			`${head}: a decision per tool, { "tool": "allow" | "ask" | "deny" }`,
			...(rows.length === 0
				? ['  no tools: wire tools into this node first']
				: rows.map(
						(row) =>
							`  - ${row.toolId}: ${row.decision} (may be ${row.options.join(', ')})`,
					)),
		];
	}

	const stored = Object.hasOwn(node.params, item.field);
	const value = stored ? node.params[item.field] : item.default;
	const choices = choicesOf(item, deps.config, document, node);
	const open = item.optionsSource === 'langflower.models';

	return [
		`${head}: ${compact(value)}${stored ? '' : ' (default)'}${
			choices.length > 0
				? `; ${open ? 'configured' : 'choices'}: ${choiceText(choices)}`
				: ''
		}${open ? '; any model the provider offers works' : ''}`,
	];
};

const inputLines = (
	document: WorkflowLoadedPayload,
	node: WorkflowNodePersisted,
	definition: ReactiveNodeDefinition,
): readonly string[] =>
	definition.inputsConfigs.flatMap((port) => {
		const editable = inlineKind(port.inline);

		if (typeof port.portId !== 'string' || editable === undefined) {
			return [];
		}

		const portId = port.portId;
		const stored = Object.hasOwn(node.inputs, portId);
		const value = stored ? node.inputs[portId] : port.defaultValue;
		const wire = document.graph.edges.find(
			(edge) => edge.toNodeId === node.id && edge.toPort[0] === portId,
		);
		const source =
			wire === undefined
				? undefined
				: document.graph.nodes.find(
						(item) => item.id === wire.fromNodeId,
					);

		return [
			`- ${portId} — ${editable.kind}: ${compact(value)}${stored ? '' : ' (default)'}${
				editable.options !== undefined && editable.options.length > 0
					? `; choices: ${choiceText(editable.options)}`
					: ''
			}${
				wire === undefined
					? ''
					: `; wired from ${source === undefined ? wire.fromNodeId : titleOf(source)}.${wire.fromPort[0]}, so this value is not used`
			}`,
		];
	});

/** Everything the inspector shows for one node: settings and input values. */
export const readNode = async (
	deps: NodeToolDeps,
	request: { readonly workflow?: unknown; readonly node?: unknown },
): Promise<WorkflowToolResult> => {
	if (typeof request.node !== 'string' || request.node.trim() === '') {
		return failed('"node" is a node id or label.');
	}

	const resolved = await resolveWorkflow(deps, request.workflow);

	if (!resolved.ok) {
		return failed(resolved.message);
	}

	const { document } = resolved.workflow;
	const found = findNode(document, request.node);

	if (!('node' in found)) {
		return failed(found.message);
	}

	const { node } = found;
	const definition = deps.resolveDefinition(node);

	if (definition === undefined) {
		return failed(`Node type ${node.type} is not available.`);
	}

	const settings = definition.uiSchema.flatMap((item) =>
		settingLines(deps, document, node, item),
	);
	const inputs = inputLines(document, node, definition);

	return {
		ok: true,
		text: [
			`${titleOf(node)} — id ${node.id}, type ${node.type}, in "${document.metadata.name}"`,
			'Settings (change with edit_node settings):',
			...(settings.length > 0 ? settings : ['none']),
			'Inputs with a value (change with edit_node inputs):',
			...(inputs.length > 0 ? inputs : ['none']),
		].join('\n'),
	};
};

/** Why a permission change does not fit the table, per tool. */
const permissionProblems = (
	rows: readonly ToolPermissionTableRow[],
	field: string,
	value: unknown,
): readonly string[] => {
	if (!isRecord(value)) {
		return [
			`settings.${field}: give { "tool": "allow" | "ask" | "deny" }.`,
		];
	}

	return Object.entries(value).flatMap(([toolId, decision]) => {
		const row = rows.find((item) => item.toolId === toolId);

		if (row === undefined) {
			return [
				`settings.${field}: no tool "${toolId}". Tools: ${rows.map((item) => item.toolId).join(', ') || 'none'}.`,
			];
		}

		return (row.options as readonly unknown[]).includes(decision)
			? []
			: [
					`settings.${field}: ${toolId} may be ${row.options.join(', ')}; the project allows no more.`,
				];
	});
};

/** Why an input value does not fit, per port. */
const inputProblems = (
	document: WorkflowLoadedPayload,
	node: WorkflowNodePersisted,
	definition: ReactiveNodeDefinition,
	inputs: Readonly<Record<string, unknown>>,
): readonly string[] =>
	Object.entries(inputs).flatMap(([portId, value]) => {
		const port = definition.inputsConfigs.find(
			(item) => item.portId === portId,
		);
		const editable = inlineKind(port?.inline);

		if (port === undefined || editable === undefined) {
			const valued = definition.inputsConfigs.flatMap((item) =>
				typeof item.portId === 'string' &&
				inlineKind(item.inline) !== undefined
					? [item.portId]
					: [],
			);
			return [
				`inputs.${portId}: ${node.type} has no input "${portId}" that takes a value. Inputs with a value: ${valued.join(', ') || 'none'}. Other inputs take wires.`,
			];
		}

		if (
			document.graph.edges.some(
				(edge) =>
					edge.toNodeId === node.id && edge.toPort[0] === portId,
			)
		) {
			return [
				`inputs.${portId}: a wire feeds this input. Remove the wire with edit_workflow first.`,
			];
		}

		const allowed = checkValue(
			editable.kind === 'text' ? 'string' : editable.kind,
			value,
			editable.options,
			editable,
		);

		return allowed === undefined
			? []
			: [`inputs.${portId}: must be ${allowed}.`];
	});

/**
 * Settings as the inspector sets them: a role preset first resets the
 * permissions it brings, then the other settings; a permission table merges
 * the given tools into the current decisions.
 */
const nextParams = (
	deps: NodeToolDeps,
	document: WorkflowLoadedPayload,
	node: WorkflowNodePersisted,
	definition: ReactiveNodeDefinition,
	settings: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
	const { [ROLE_PRESET]: preset, ...rest } = settings;
	const base =
		preset === undefined
			? node.params
			: paramsAfterRolePresetApply(
					node.params,
					parseLlmRolePreset(preset),
				);

	return Object.fromEntries(
		Object.entries({ ...base, ...rest }).map(([field, value]) => {
			const item = definition.uiSchema.find(
				(entry) => entry.field === field,
			);

			if (
				item?.type !== PERMISSION_TABLE ||
				!Object.hasOwn(rest, field) ||
				!isRecord(value)
			) {
				return [field, value];
			}

			const current = Object.fromEntries(
				permissionRows(item, deps, document, {
					...node,
					params: base,
				}).map((row) => [row.toolId, row.decision]),
			);
			return [field, { ...current, ...value }];
		}),
	);
};

const listed = (items: readonly string[]): string =>
	items.length < 2
		? (items[0] ?? '')
		: items.length === 2
			? `${items[0]} and ${items[1]}`
			: `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;

/**
 * The no-text gate refuses the whole call. Name the settings that triggered
 * it, and the other fields this call also left unchanged.
 */
const permissionTableRefusal = (
	settings: Readonly<Record<string, unknown>>,
	label: unknown,
	inputs: Readonly<Record<string, unknown>> | undefined,
): string => {
	const triggers = PERMISSION_SETTING_FIELDS.flatMap((field) =>
		Object.hasOwn(settings, field) ? [`settings.${field}`] : [],
	);
	const dropped = [
		...(typeof label === 'string' ? ['label'] : []),
		...Object.keys(settings).flatMap((field) =>
			(PERMISSION_SETTING_FIELDS as readonly string[]).includes(field)
				? []
				: [`settings.${field}`],
		),
		...Object.keys(inputs ?? {}).map((port) => `inputs.${port}`),
	];
	const verb = triggers.length === 1 ? 'is' : 'are';
	const left =
		dropped.length === 0 ? '' : ` Left unchanged: ${listed(dropped)}.`;

	return `Nothing changed or run. ${listed(triggers)} ${verb} a permission-table edit: a launch with no command text to check. Your bash permission is not allow for every command, so nothing in this call was applied.${left} Keep the node's current rolePreset and toolPermissions, put the role in systemPrompt, and record "settings pending". Other settings and inputs are not gated. Send them in a separate edit_node that omits rolePreset and toolPermissions. Retrying this permission-table edit will be refused the same way.`;
};

/**
 * Composer: find the node → check label, settings and input values as the
 * inspector does → the open workflow through the inspector's path
 * (`applyEditorUpdateNode`), or the file of a workflow that is not open.
 */
export const editNode = async (
	deps: EditNodeDeps,
	request: {
		readonly workflow?: unknown;
		readonly node?: unknown;
		readonly label?: unknown;
		readonly settings?: unknown;
		readonly inputs?: unknown;
	},
): Promise<WorkflowToolResult> => {
	// 1. Shape
	const { label, settings, inputs } = request;
	const shape = [
		typeof request.node === 'string' && request.node.trim() !== ''
			? undefined
			: '"node" is a node id or label.',
		label === undefined ||
		(typeof label === 'string' && label.trim() !== '')
			? undefined
			: '"label" is a non-empty string.',
		settings === undefined || isRecord(settings)
			? undefined
			: '"settings" is an object of setting → value.',
		inputs === undefined || isRecord(inputs)
			? undefined
			: '"inputs" is an object of input → value.',
		label === undefined && settings === undefined && inputs === undefined
			? 'Give "label", "settings" or "inputs".'
			: undefined,
	].filter((problem): problem is string => problem !== undefined);

	if (shape.length > 0 || typeof request.node !== 'string') {
		return failed(`Nothing changed.\n${shape.join('\n')}`);
	}

	// 2. The node
	const resolved = await resolveWorkflow(deps, request.workflow);

	if (!resolved.ok) {
		return failed(`Nothing changed.\n${resolved.message}`);
	}

	const { workflow } = resolved;
	const { document } = workflow;
	const found = findNode(document, request.node);

	if (!('node' in found)) {
		return failed(`Nothing changed.\n${found.message}`);
	}

	const { node } = found;
	const definition = deps.resolveDefinition(node);

	if (definition === undefined) {
		return failed(
			`Nothing changed. Node type ${node.type} is not available.`,
		);
	}

	// 3. Values, as the inspector allows them
	const givenSettings = isRecord(settings) ? settings : {};
	const givenInputs = isRecord(inputs) ? inputs : undefined;
	const problems = [
		...checkSettings('settings', definition, givenSettings),
		...definition.uiSchema.flatMap((item) =>
			item.type === PERMISSION_TABLE &&
			Object.hasOwn(givenSettings, item.field)
				? permissionProblems(
						permissionRows(item, deps, document, node),
						item.field,
						givenSettings[item.field],
					)
				: [],
		),
		...(givenInputs === undefined
			? []
			: inputProblems(document, node, definition, givenInputs)),
	];

	if (problems.length > 0) {
		return failed(`Nothing changed.\n${problems.join('\n')}`);
	}

	const raisesTable = PERMISSION_SETTING_FIELDS.some((field) =>
		Object.hasOwn(givenSettings, field),
	);

	if (raisesTable && deps.gateNoText !== undefined) {
		const refusal = await deps.gateNoText(node.type, undefined);

		if (refusal !== undefined) {
			return failed(
				permissionTableRefusal(givenSettings, label, givenInputs),
			);
		}
	}

	const payload: EditorUpdateNodeRequestedPayload = {
		nodeId: node.id as NodeId,
		...(isRecord(settings)
			? {
					params: nextParams(
						deps,
						document,
						node,
						definition,
						settings,
					),
				}
			: {}),
		...(givenInputs !== undefined
			? { inputs: { ...node.inputs, ...givenInputs } }
			: {}),
		...(typeof label === 'string' ? { ui: { label: label.trim() } } : {}),
	};
	const changed = [
		...(typeof label === 'string' ? ['label'] : []),
		...Object.keys(givenSettings).map((field) => `settings.${field}`),
		...Object.keys(givenInputs ?? {}).map((port) => `inputs.${port}`),
	].join(', ');
	const name = document.metadata.name;

	// 4a. A workflow that is not open: write the file
	if (workflow.kind === 'file') {
		const patched = patchPersistedNode(
			node,
			payload,
			deps.resolveDefinition,
		);
		const saved = await deps.workflowService.save({
			...document,
			metadata: {
				...document.metadata,
				updatedAt: new Date().toISOString(),
			},
			graph: {
				...document.graph,
				nodes: document.graph.nodes.map((item) =>
					item.id === node.id ? patched : item,
				),
			},
		});

		return saved.ok
			? {
					ok: true,
					fileChanged: true,
					text: `Saved "${name}": ${titleOf(patched)} — ${changed}.`,
				}
			: failed(`Nothing changed. ${saved.message}`);
	}

	// 4b. The open workflow: the inspector's path
	const running = deps.session.isGraphLocked();
	const applied = applyEditorUpdateNode(
		deps.session,
		payload,
		deps.resolveDefinition,
	);

	if (!applied.ok) {
		return failed(`Nothing changed. ${applied.reason}`);
	}

	// A called workflow (or any run with no person at the canvas): write the
	// open document's file too, so the change outlives the run.
	if (deps.openTarget === 'file') {
		const active = deps.session.activeWorkflow;
		const saved =
			active === null
				? { ok: false as const, message: 'No open workflow.' }
				: await deps.workflowService.save({
						...active,
						metadata: {
							...active.metadata,
							updatedAt: new Date().toISOString(),
						},
					});

		return saved.ok
			? {
					ok: true,
					openChanged: true,
					fileChanged: true,
					text: `Changed ${titleOf(applied.updated[0] ?? node)} in "${name}" — ${changed}, and saved its file (no one is at the canvas to save it).`,
				}
			: failed(`Nothing changed. ${saved.message}`);
	}

	return {
		ok: true,
		openChanged: true,
		text: [
			`Changed ${titleOf(applied.updated[0] ?? node)} in the open workflow "${name}" — ${changed}. Not saved; the user saves it.`,
			...(running && isRecord(settings)
				? [
						'The node takes the new settings from its next step (an agent on its next turn).',
					]
				: []),
			...(running && givenInputs !== undefined
				? ['The node gets the new input values now.']
				: []),
		].join('\n'),
	};
};
