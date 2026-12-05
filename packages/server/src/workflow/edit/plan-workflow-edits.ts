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
	bindWorkflowToSessionEditor,
	buildPersistedNode,
	materializeRuntimeNode,
} from '../apply-editor-mutation.js';
import type { ResolveNodeDefinition } from '../workflow-document.js';
import type { WorkflowEdit } from './workflow-edit.js';

/** Where a batch lands: a file, the open workflow, or the running one. */
export type EditTarget = 'file' | 'idle' | 'running';

type Endpoints = Omit<RuntimeEdge, 'edgeId'>;

/**
 * A checked edit, for the result text. The change itself is the planned
 * `graph`; new nodes keep the ids they have there.
 */
export type PlannedEdit = { readonly summary: string } & (
	| {
			readonly op: 'addNode';
			readonly nodeId: string;
			readonly ref: string;
	  }
	| { readonly op: 'removeNode' | 'addWire' | 'removeWire' }
);

export type EditPlan =
	| {
			readonly ok: true;
			readonly graph: WorkflowPersistedGraph;
			readonly edits: readonly PlannedEdit[];
	  }
	| { readonly ok: false; readonly errors: readonly string[] };

const RUN_HINT =
	'During a run you can add nodes and wires, such as a gate beside an agent loop, and connect or disconnect agent tools (in an edit of their own). Removing nodes needs the run stopped. Settings and input values change with edit_node.';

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
					params: {},
				});

				if (definition === undefined) {
					errors.push(
						`${at}: unknown node type "${edit.type}". Call describe_node_types to list the types.`,
					);
					return;
				}

				const payload: EditorAddNodeRequestedPayload = {
					type: edit.type,
					position: edit.position ?? newPosition(),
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
					summary: `added ${titleOf(persisted)} (${edit.type}) as "${edit.ref}"${running ? ' (live now)' : ''}`,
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

				matches.forEach((edge) => scratch.removeEdge(edge.edgeId));
				planned.push({
					op: 'removeWire',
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
