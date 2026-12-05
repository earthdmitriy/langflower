import type { ReactiveNodeDefinition } from '@langflower/node-sdk';
import {
	formatWireType,
	RuntimeEditor,
	type NodeId,
	type RuntimeEdge,
} from '@langflower/runtime';
import type { EditorAddNodeRequestedPayload } from '@langflower/shared/types/langflower-editor.js';
import type {
	WorkflowLoadedPayload,
	WorkflowNodePersisted,
	WorkflowPersistedGraph,
} from '@langflower/shared/types/langflower-workflow.js';
import {
	isLiveToolWire,
	isSelfContainedToolPack,
} from '@langflower/shared/workflow/live-tool-edit.js';
import {
	bindWorkflowToSessionEditor,
	buildPersistedNode,
	materializeRuntimeNode,
} from '../apply-editor-mutation.js';
import type { ResolveNodeDefinition } from '../workflow-document.js';
import { prunePersistedInputs } from '../workflow-persisted-inputs.js';
import type { WorkflowEdit } from './workflow-edit.js';

/** Where a batch lands: a file, the open workflow, or the running one. */
export type EditTarget = 'file' | 'idle' | 'running';

type Endpoints = Omit<RuntimeEdge, 'edgeId'>;

/** A checked edit. Node ids are those of the scratch graph. */
export type PlannedEdit = { readonly summary: string } & (
	| {
			readonly op: 'addNode';
			readonly nodeId: string;
			readonly ref: string;
			readonly payload: EditorAddNodeRequestedPayload;
	  }
	| {
			readonly op: 'updateNode';
			readonly nodeId: string;
			readonly params?: Readonly<Record<string, unknown>>;
			readonly inputs?: Readonly<Record<string, unknown>>;
			readonly label?: string;
	  }
	| { readonly op: 'removeNode'; readonly nodeId: string }
	| { readonly op: 'addWire'; readonly edge: Endpoints }
	| { readonly op: 'removeWire'; readonly edges: readonly Endpoints[] }
);

export type EditPlan =
	| {
			readonly ok: true;
			readonly graph: WorkflowPersistedGraph;
			readonly edits: readonly PlannedEdit[];
	  }
	| { readonly ok: false; readonly errors: readonly string[] };

const RUN_HINT =
	'During a run you can add tool nodes that have no inputs or settings, connect or disconnect agent tools, and change settings (they apply at the next start). Stop the run for other edits.';

const NEW_NODE_GAP_X = 320;
const NEW_NODE_GAP_Y = 160;

const titleOf = (node: WorkflowNodePersisted): string =>
	node.ui.label?.trim() || node.id;

const list = (items: readonly string[]): string =>
	items.length > 0 ? items.join(', ') : 'none';

const outputPortsOf = (definition: ReactiveNodeDefinition): string[] => [
	...definition.outputsConfigs.flatMap((port) =>
		typeof port.portId === 'string' ? [port.portId] : [],
	),
	...Object.keys(definition.bypassPorts),
];

const inputPortsOf = (definition: ReactiveNodeDefinition): string[] => [
	...definition.inputsConfigs.flatMap((port) =>
		typeof port.portId === 'string' ? [port.portId] : [],
	),
	...Object.keys(definition.bypassPorts),
];

const sameJson = (left: unknown, right: unknown): boolean =>
	JSON.stringify(left) === JSON.stringify(right);

type Choice = { readonly title: string; readonly value: unknown };

/** `undefined` when the value fits; otherwise what is allowed. */
const checkValue = (
	kind: string | undefined,
	value: unknown,
	options: readonly Choice[] | undefined,
	limits: { readonly min?: number; readonly max?: number },
): string | undefined => {
	if (options !== undefined && options.length > 0) {
		return options.some((option) => sameJson(option.value, value))
			? undefined
			: `one of ${options.map((option) => JSON.stringify(option.value)).join(', ')}`;
	}

	switch (kind) {
		case 'number':
			return typeof value !== 'number'
				? 'a number'
				: limits.min !== undefined && value < limits.min
					? `a number ≥ ${limits.min}`
					: limits.max !== undefined && value > limits.max
						? `a number ≤ ${limits.max}`
						: undefined;
		case 'boolean':
			return typeof value === 'boolean' ? undefined : 'true or false';
		case 'string':
		case 'text':
		case 'text-multiline':
		case 'markdown':
		case 'url':
		case 'file-path':
			return typeof value === 'string' ? undefined : 'a string';
		default:
			return undefined;
	}
};

export const checkSettings = (
	at: string,
	definition: ReactiveNodeDefinition,
	settings: Readonly<Record<string, unknown>>,
): string[] => {
	const fields = new Map(
		definition.uiSchema.map((item) => [item.field, item]),
	);

	return Object.entries(settings).flatMap(([field, value]) => {
		const item = fields.get(field);

		if (item === undefined) {
			return [
				`${at}: ${definition.type} has no setting "${field}". Settings: ${list([...fields.keys()])}.`,
			];
		}

		// Options read from the project at run time cannot be listed here.
		const allowed = checkValue(
			item.type,
			value,
			item.optionsSource === undefined ? item.options : undefined,
			item,
		);

		return allowed === undefined
			? []
			: [`${at}: setting "${field}" must be ${allowed}.`];
	});
};

const inlineKind = (
	inline: unknown,
):
	| {
			readonly kind: string;
			readonly options?: readonly Choice[];
			readonly min?: number;
			readonly max?: number;
	  }
	| undefined => {
	if (typeof inline === 'string') {
		return inline.startsWith('preview') ? undefined : { kind: inline };
	}

	if (typeof inline !== 'object' || inline === null || !('type' in inline)) {
		return undefined;
	}

	const kind = String(inline.type);

	return kind.startsWith('preview')
		? undefined
		: {
				kind,
				...('options' in inline && Array.isArray(inline.options)
					? { options: inline.options.filter(isChoice) }
					: {}),
				...('min' in inline && typeof inline.min === 'number'
					? { min: inline.min }
					: {}),
				...('max' in inline && typeof inline.max === 'number'
					? { max: inline.max }
					: {}),
			};
};

const isChoice = (value: unknown): value is Choice =>
	typeof value === 'object' && value !== null && 'value' in value;

/**
 * Check every edit of a batch on a scratch copy of the graph, with the same
 * checks the canvas uses, and say why each failing edit fails. Nothing real
 * changes here. During a run only the edits a running workflow can take pass.
 */
export const planWorkflowEdits = (options: {
	readonly document: WorkflowLoadedPayload;
	readonly edits: readonly WorkflowEdit[];
	readonly resolveDefinition: ResolveNodeDefinition;
	readonly target: EditTarget;
}): EditPlan => {
	const { document, edits, resolveDefinition, target } = options;
	const scratch = new RuntimeEditor();
	const bound = bindWorkflowToSessionEditor(
		scratch,
		document,
		resolveDefinition,
	);

	if (!bound.ok) {
		return { ok: false, errors: [bound.message] };
	}

	const nodes = new Map(document.graph.nodes.map((node) => [node.id, node]));
	const refs = new Map<string, string>();
	const errors: string[] = [];
	const planned: PlannedEdit[] = [];
	const running = target === 'running';
	let added = 0;

	const findNode = (
		at: string,
		name: string,
	): WorkflowNodePersisted | undefined => {
		const id = refs.get(name) ?? (nodes.has(name) ? name : undefined);
		const byLabel = [...nodes.values()].filter(
			(node) => node.ui.label?.trim() === name.trim(),
		);
		const found =
			id !== undefined
				? nodes.get(id)
				: byLabel.length === 1
					? byLabel[0]
					: undefined;

		if (found === undefined) {
			errors.push(
				byLabel.length > 1
					? `${at}: more than one node is labelled "${name}". Use its id: ${list(byLabel.map((node) => node.id))}.`
					: `${at}: no node "${name}". Nodes: ${list([...nodes.values()].map((node) => `${titleOf(node)} (${node.id})`))}.`,
			);
		}

		return found;
	};

	const definitionOf = (node: WorkflowNodePersisted) =>
		resolveDefinition(node);

	const parseEnd = (
		at: string,
		text: string,
		side: 'output' | 'input',
	):
		| {
				readonly node: WorkflowNodePersisted;
				readonly definition: ReactiveNodeDefinition;
				readonly port: string;
		  }
		| undefined => {
		const dot = text.lastIndexOf('.');

		if (dot <= 0) {
			errors.push(
				`${at}: write the ${side} as "node.port", not "${text}".`,
			);
			return undefined;
		}

		const node = findNode(at, text.slice(0, dot));
		const definition = node === undefined ? undefined : definitionOf(node);

		if (node === undefined || definition === undefined) {
			return undefined;
		}

		const port = text.slice(dot + 1).replace(/@\d+$/, '');
		const ports =
			side === 'output'
				? outputPortsOf(definition)
				: inputPortsOf(definition);

		if (!ports.includes(port)) {
			errors.push(
				`${at}: ${titleOf(node)} (type ${node.type}) has no ${side} "${port}". ${side === 'output' ? 'Outputs' : 'Inputs'}: ${list(ports)}.`,
			);
			return undefined;
		}

		return { node, definition, port };
	};

	const wiresInto = (nodeId: string, port?: string) =>
		scratch
			.getEdges()
			.filter(
				(edge) =>
					edge.toNodeId === nodeId &&
					(port === undefined || edge.toPort[0] === port),
			);

	const wireText = (edge: Endpoints): string => {
		const from = nodes.get(edge.fromNodeId);
		const to = nodes.get(edge.toNodeId);
		return `${from === undefined ? edge.fromNodeId : titleOf(from)}.${edge.fromPort[0]} → ${to === undefined ? edge.toNodeId : titleOf(to)}.${edge.toPort[0]}`;
	};

	const refuseWhileRunning = (at: string, what: string): void => {
		errors.push(`${at}: ${what} is not possible while the workflow runs.`);
	};

	const checkInputs = (
		at: string,
		node: { readonly id: string; readonly type: string },
		definition: ReactiveNodeDefinition,
		inputs: Readonly<Record<string, unknown>>,
	): string[] =>
		Object.entries(inputs).flatMap(([port, value]) => {
			const config = definition.inputsConfigs.find(
				(item) => item.portId === port,
			);
			const editable = inlineKind(config?.inline);

			if (config === undefined || editable === undefined) {
				const valued = definition.inputsConfigs.flatMap((item) =>
					typeof item.portId === 'string' &&
					inlineKind(item.inline) !== undefined
						? [item.portId]
						: [],
				);
				return [
					`${at}: ${node.type} has no input "${port}" that takes a value. Inputs with a value: ${list(valued)}. Other inputs take wires.`,
				];
			}

			const wired = wiresInto(node.id, port)[0];

			if (wired !== undefined) {
				return [
					`${at}: input "${port}" gets its value from the wire ${wireText(wired)}. Remove the wire first.`,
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
				: [`${at}: input "${port}" must be ${allowed}.`];
		});

	const newPosition = (): { readonly x: number; readonly y: number } => {
		const positions = [...nodes.values()].map((node) => node.ui.position);
		const x =
			positions.length === 0
				? 0
				: Math.max(...positions.map((position) => position.x)) +
					NEW_NODE_GAP_X;
		const y =
			(positions.length === 0
				? 0
				: Math.min(...positions.map((position) => position.y))) +
			added * NEW_NODE_GAP_Y;
		return { x, y };
	};

	const plan = (edit: WorkflowEdit, at: string): void => {
		switch (edit.op) {
			case 'addNode': {
				if (refs.has(edit.ref) || nodes.has(edit.ref)) {
					errors.push(
						`${at}: ref "${edit.ref}" is already used. Give each new node its own ref.`,
					);
					return;
				}

				const definition = resolveDefinition({
					type: edit.type,
					params: edit.settings ?? {},
				});

				if (definition === undefined) {
					errors.push(
						`${at}: unknown node type "${edit.type}". Call describe_node_types to list the types.`,
					);
					return;
				}

				if (running && !isSelfContainedToolPack(definition)) {
					refuseWhileRunning(at, `adding a ${edit.type} node`);
					return;
				}

				const problems = [
					...checkSettings(at, definition, edit.settings ?? {}),
					...checkInputs(
						at,
						{ id: '', type: edit.type },
						definition,
						edit.inputs ?? {},
					),
				];

				if (problems.length > 0) {
					errors.push(...problems);
					return;
				}

				const payload: EditorAddNodeRequestedPayload = {
					type: edit.type,
					position: edit.position ?? newPosition(),
					...(edit.settings !== undefined
						? { params: edit.settings }
						: {}),
					...(edit.inputs !== undefined
						? { inputs: edit.inputs }
						: {}),
					...(edit.label !== undefined ? { label: edit.label } : {}),
				};
				const persisted = buildPersistedNode(definition, payload);
				const runtimeNode = materializeRuntimeNode(
					persisted,
					resolveDefinition,
				);

				if (
					runtimeNode === undefined ||
					scratch.addNode(runtimeNode) === false
				) {
					errors.push(`${at}: could not create a ${edit.type} node.`);
					return;
				}

				nodes.set(persisted.id, persisted);
				refs.set(edit.ref, persisted.id);
				added += 1;
				planned.push({
					op: 'addNode',
					nodeId: persisted.id,
					ref: edit.ref,
					payload,
					summary: `added ${titleOf(persisted)} (${edit.type}) as "${edit.ref}"`,
				});
				return;
			}
			case 'updateNode': {
				const node = findNode(at, edit.node);
				const definition =
					node === undefined ? undefined : definitionOf(node);

				if (node === undefined || definition === undefined) {
					return;
				}

				if (running && edit.label !== undefined) {
					refuseWhileRunning(at, 'renaming a node');
					return;
				}

				if (running && edit.inputs !== undefined) {
					refuseWhileRunning(at, 'changing input values');
					return;
				}

				const problems = [
					...checkSettings(at, definition, edit.settings ?? {}),
					...checkInputs(at, node, definition, edit.inputs ?? {}),
				];

				if (problems.length > 0) {
					errors.push(...problems);
					return;
				}

				const params =
					edit.settings === undefined
						? undefined
						: { ...node.params, ...edit.settings };
				const inputs =
					edit.inputs === undefined
						? undefined
						: prunePersistedInputs(
								{ ...node.inputs, ...edit.inputs },
								definition,
							);
				const label = edit.label?.trim();

				nodes.set(node.id, {
					...node,
					...(params !== undefined ? { params } : {}),
					...(inputs !== undefined ? { inputs } : {}),
					...(label !== undefined
						? { ui: { ...node.ui, label } }
						: {}),
				});
				planned.push({
					op: 'updateNode',
					nodeId: node.id,
					...(params !== undefined ? { params } : {}),
					...(inputs !== undefined ? { inputs } : {}),
					...(label !== undefined ? { label } : {}),
					summary: `updated ${titleOf(node)}${
						running && params !== undefined
							? ' (settings apply at the next start)'
							: ''
					}`,
				});
				return;
			}
			case 'removeNode': {
				const node = findNode(at, edit.node);

				if (node === undefined) {
					return;
				}

				if (running) {
					refuseWhileRunning(at, 'removing a node');
					return;
				}

				scratch.removeNode(node.id as NodeId);
				nodes.delete(node.id);
				planned.push({
					op: 'removeNode',
					nodeId: node.id,
					summary: `removed ${titleOf(node)} and its wires`,
				});
				return;
			}
			case 'addWire': {
				const from = parseEnd(at, edit.from, 'output');
				const to = parseEnd(at, edit.to, 'input');

				if (from === undefined || to === undefined) {
					return;
				}

				if (
					running &&
					!isLiveToolWire({
						from: from.definition,
						fromPortId: from.port,
						to: to.definition,
						toPortId: to.port,
					})
				) {
					refuseWhileRunning(at, `wiring ${edit.from} → ${edit.to}`);
					return;
				}

				const existing = wiresInto(to.node.id, to.port);
				const inputConfig = to.definition.inputsConfigs.find(
					(item) => item.portId === to.port,
				);
				const single =
					inputConfig !== undefined &&
					(inputConfig.mode ?? 'single') === 'single';
				const first = existing[0];

				if (single && first !== undefined) {
					errors.push(
						`${at}: input ${titleOf(to.node)}.${to.port} already has the wire ${wireText(first)}. Remove it first, or wire to another input.`,
					);
					return;
				}

				if (
					existing.some(
						(edge) =>
							edge.fromNodeId === from.node.id &&
							edge.fromPort[0] === from.port,
					)
				) {
					errors.push(
						`${at}: ${edit.from} → ${edit.to} is already wired.`,
					);
					return;
				}

				const edge: Endpoints = {
					fromNodeId: from.node.id as NodeId,
					fromPort: [from.port, 0],
					toNodeId: to.node.id as NodeId,
					toPort: [
						to.port,
						single
							? 0
							: Math.max(
									-1,
									...existing.map((item) => item.toPort[1]),
								) + 1,
					],
				};

				if (scratch.addEdge(edge) === false) {
					const outputType = from.definition.outputsConfigs.find(
						(item) => item.portId === from.port,
					)?.wireType;
					errors.push(
						`${at}: ${edit.from} (${outputType === undefined ? 'type unknown' : formatWireType(outputType)}) cannot go into ${edit.to} (accepts ${inputConfig === undefined ? 'unknown' : formatWireType(inputConfig.wireType)}).`,
					);
					return;
				}

				planned.push({
					op: 'addWire',
					edge,
					summary: `wired ${wireText(edge)}${running ? ' (live now)' : ''}`,
				});
				return;
			}
			case 'removeWire': {
				const from = parseEnd(at, edit.from, 'output');
				const to = parseEnd(at, edit.to, 'input');

				if (from === undefined || to === undefined) {
					return;
				}

				const matches = wiresInto(to.node.id, to.port).filter(
					(edge) =>
						edge.fromNodeId === from.node.id &&
						edge.fromPort[0] === from.port,
				);

				if (matches.length === 0) {
					errors.push(
						`${at}: there is no wire ${edit.from} → ${edit.to}. Wires into ${titleOf(to.node)}: ${list(wiresInto(to.node.id).map(wireText))}.`,
					);
					return;
				}

				if (
					running &&
					!isLiveToolWire({
						from: from.definition,
						fromPortId: from.port,
						to: to.definition,
						toPortId: to.port,
					})
				) {
					refuseWhileRunning(
						at,
						`removing ${edit.from} → ${edit.to}`,
					);
					return;
				}

				matches.forEach((edge) => scratch.removeEdge(edge.edgeId));
				planned.push({
					op: 'removeWire',
					edges: matches,
					summary: `removed ${matches.map(wireText).join(', ')}${running ? ' (live now)' : ''}`,
				});
				return;
			}
		}
	};

	edits.forEach((edit, index) => plan(edit, `edits[${index}]`));

	const graph: WorkflowPersistedGraph = {
		...document.graph,
		nodes: scratch
			.getNodes()
			.flatMap((node) => nodes.get(node.nodeId) ?? []),
		edges: scratch.getEdges(),
	};
	scratch.dispose();

	if (errors.length === 0) {
		return { ok: true, graph, edits: planned };
	}

	return {
		ok: false,
		errors:
			running &&
			errors.some((error) => error.endsWith('while the workflow runs.'))
				? [...errors, RUN_HINT]
				: errors,
	};
};
