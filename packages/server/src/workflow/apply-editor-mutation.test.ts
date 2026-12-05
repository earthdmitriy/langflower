import { statefulObservable } from '@rx-evo/stateful-observable';
import { resolveWorkflowNodeDefinition } from '@langflower/common-nodes';
import {
	contextSymbol,
	defineNode,
	defineReactiveNode,
	defineToolRegistrations,
	type NodeStateHook,
	type NodeStateJson,
} from '@langflower/node-sdk';
import { firstValueFrom, isObservable, of, Subject } from 'rxjs';
import type {
	EdgeId,
	NodeId,
	RuntimeEdge,
	RuntimeLiveEdit,
} from '@langflower/runtime';
import type {
	EditorAddEdgeRequestedPayload,
	EditorUpdateNodeRequestedPayload,
} from '@langflower/shared/types/langflower-editor.js';
import type {
	WorkflowLoadedPayload,
	WorkflowNodePersisted,
} from '@langflower/shared/types/langflower-workflow.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LangflowerSession } from '../session/langflower-session.js';
import {
	applyEditorAddEdge,
	applyEditorAddNode,
	applyEditorArrange,
	applyEditorPaste,
	applyEditorRemoveEdge,
	applyEditorRemoveNode,
	applyEditorUpdateNode,
	applySessionGraphEdit,
	bindWorkflowToSessionEditor,
	normalizeEditorUpdateNodePayload,
	swapCustomNodesInEditor,
} from './apply-editor-mutation.js';
import type { ResolveNodeDefinition } from './workflow-document.js';

const resolveDefinition: ResolveNodeDefinition = resolveWorkflowNodeDefinition;

const stringNode = (id: string, value = 'hello'): WorkflowNodePersisted => ({
	id,
	type: 'common-string',
	params: {},
	inputs: { value },
	ui: { position: { x: 0, y: 0 } },
});

const previewNode = (id: string): WorkflowNodePersisted => ({
	id,
	type: 'common-preview',
	params: {},
	inputs: {},
	ui: { position: { x: 240, y: 0 } },
});

const numberNode = (id: string): WorkflowNodePersisted => ({
	id,
	type: 'common-number',
	params: {},
	inputs: { value: 0 },
	ui: { position: { x: 480, y: 0 } },
});

const delayNode = (id: string): WorkflowNodePersisted => ({
	id,
	type: 'common-delay',
	params: {},
	inputs: { delay: 0 },
	ui: { position: { x: 480, y: 0 } },
});

const seedActiveWorkflow = (
	session: LangflowerSession,
	nodes: readonly WorkflowNodePersisted[],
	edges: readonly RuntimeEdge[] = [],
	resolve: ResolveNodeDefinition = resolveDefinition,
): void => {
	const document: WorkflowLoadedPayload = {
		workflowId: 'test',
		metadata: {
			name: 'test',
			createdAt: '2026-06-25T00:00:00.000Z',
			updatedAt: '2026-06-25T00:00:00.000Z',
		},
		graph: { viewport: { x: 0, y: 0, scale: 1 }, nodes, edges },
	};

	session.activeWorkflow = document;
	session.activeWorkflowId = document.workflowId;

	const bindResult = bindWorkflowToSessionEditor(
		session.runtime.editor,
		document,
		resolve,
	);

	if (!bindResult.ok) {
		throw new Error(bindResult.message);
	}
};

/** Invariant: session document topology ids match RuntimeEditor after mutations. */
const expectEditorSessionTopologyMatch = (session: LangflowerSession): void => {
	const editorNodeIds = [
		...session.runtime.editor.getNodes().map((node) => node.nodeId),
	].sort();
	const sessionNodeIds = [
		...(session.activeWorkflow?.graph.nodes.map((node) => node.id) ?? []),
	].sort();
	expect(sessionNodeIds).toEqual(editorNodeIds);

	const editorEdgeIds = [
		...session.runtime.editor.getEdges().map((edge) => edge.edgeId),
	].sort();
	const sessionEdgeIds = [
		...(session.activeWorkflow?.graph.edges.map((edge) => edge.edgeId) ??
			[]),
	].sort();
	expect(sessionEdgeIds).toEqual(editorEdgeIds);
};

describe('applyEditorArrange', () => {
	const chain = (): WorkflowNodePersisted[] => [
		{ ...stringNode('a'), ui: { position: { x: 0, y: 0 } } },
		{ ...previewNode('b'), ui: { position: { x: 0, y: 0 } } },
		{ ...delayNode('c'), ui: { position: { x: 0, y: 0 } } },
	];
	const chainEdges = (): RuntimeEdge[] => [
		{
			edgeId: 'e1' as EdgeId,
			fromNodeId: 'a' as NodeId,
			fromPort: ['value', 0],
			toNodeId: 'b' as NodeId,
			toPort: ['input', 0],
		},
	];

	it('moves stacked nodes apart, marks dirty and keeps topology', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, chain(), chainEdges());

		const moved = applyEditorArrange(session, resolveDefinition);

		expect(moved.length).toBeGreaterThan(0);
		const positions = new Set(
			session.activeWorkflow?.graph.nodes.map(
				(node) => `${node.ui.position.x},${node.ui.position.y}`,
			),
		);
		expect(positions.size).toBe(3);
		expectEditorSessionTopologyMatch(session);
		expect(session.activeWorkflow?.graph.edges).toHaveLength(1);
		const a = session.activeWorkflow?.graph.nodes.find(
			(node) => node.id === 'a',
		);
		const b = session.activeWorkflow?.graph.nodes.find(
			(node) => node.id === 'b',
		);
		expect(a!.ui.position.x).toBeLessThan(b!.ui.position.x);
	});

	it('returns an empty array when nothing would improve', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, chain(), chainEdges());

		expect(
			applyEditorArrange(session, resolveDefinition).length,
		).toBeGreaterThan(0);
		expect(applyEditorArrange(session, resolveDefinition)).toEqual([]);
	});

	it('arranges during a run too: positions only', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, chain(), chainEdges());
		session.runnerStatus = 'running';

		expect(
			applyEditorArrange(session, resolveDefinition).length,
		).toBeGreaterThan(0);
		expect(session.activeWorkflow?.graph.edges).toHaveLength(1);
	});

	it('returns an empty array without an active workflow', () => {
		expect(
			applyEditorArrange(new LangflowerSession(), resolveDefinition),
		).toEqual([]);
	});
});

describe('applyEditorAddNode', () => {
	it('returns added node on success', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);

		const result = applyEditorAddNode(
			session,
			{
				type: 'common-string',
				position: { x: 0, y: 0 },
				inputs: { value: 'hello' },
			},
			resolveDefinition,
		);

		expect(result).toHaveLength(1);
		expect(result[0]?.type).toBe('common-string');
		expect(result[0]?.inputs).toEqual({ value: 'hello' });
		expect(
			session.runtime.editor.getNode(result[0]!.id as NodeId),
		).not.toBe(false);
	});

	it('persists empty inputs when omitted (defaults come from definition on load)', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);

		const result = applyEditorAddNode(
			session,
			{
				type: 'common-string',
				position: { x: 0, y: 0 },
			},
			resolveDefinition,
		);

		expect(result[0]?.inputs).toEqual({});
	});

	it('does not persist input values that match definition defaults', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);

		const result = applyEditorAddNode(
			session,
			{
				type: 'common-string',
				position: { x: 0, y: 0 },
				inputs: { value: '' },
			},
			resolveDefinition,
		);

		expect(result[0]?.inputs).toEqual({});
	});

	it('returns empty array when graph is locked', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);
		session.runnerStatus = 'running';

		const result = applyEditorAddNode(
			session,
			{
				type: 'common-string',
				position: { x: 0, y: 0 },
			},
			resolveDefinition,
		);

		expect(result).toEqual([]);
	});

	it('returns empty array for unknown node type', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);

		const result = applyEditorAddNode(
			session,
			{
				type: 'unknown-type',
				position: { x: 0, y: 0 },
			},
			resolveDefinition,
		);

		expect(result).toEqual([]);
	});
});

describe('applyEditorPaste', () => {
	it('remaps clientIds and pastes nodes with edges and size', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);

		const result = applyEditorPaste(
			session,
			{
				nodes: [
					{
						clientId: 'tmp-src',
						type: 'common-string',
						position: { x: 10, y: 20, width: 200, height: 80 },
						inputs: { value: 'pasted' },
						label: 'Src',
					},
					{
						clientId: 'tmp-sink',
						type: 'common-preview',
						position: { x: 240, y: 20 },
					},
				],
				edges: [
					{
						fromClientId: 'tmp-src',
						fromPort: ['value', 0],
						toClientId: 'tmp-sink',
						toPort: ['input', 0],
					},
				],
			},
			resolveDefinition,
		);

		expect(result.nodes).toHaveLength(2);
		expect(result.edges).toHaveLength(1);
		expect(result.nodes[0]?.ui.position).toEqual({
			x: 10,
			y: 20,
			width: 200,
			height: 80,
		});
		expect(result.nodes[0]?.ui.label).toBe('Src');
		expect(result.edges[0]?.fromNodeId).toBe(result.nodes[0]?.id);
		expect(result.edges[0]?.toNodeId).toBe(result.nodes[1]?.id);
		expect(session.currentStatus).toBe('dirty');
	});

	it('pastes nothing when one wire does not fit', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);

		const result = applyEditorPaste(
			session,
			{
				nodes: [
					{
						clientId: 'tmp-src',
						type: 'common-string',
						position: { x: 0, y: 0 },
					},
					{
						clientId: 'tmp-sink',
						type: 'common-preview',
						position: { x: 240, y: 0 },
					},
				],
				edges: [
					{
						fromClientId: 'tmp-src',
						fromPort: ['value', 0],
						toClientId: 'tmp-sink',
						toPort: ['nope', 0],
					},
				],
			},
			resolveDefinition,
		);

		expect(result).toEqual({ nodes: [], edges: [] });
		expect(session.runtime.editor.getNodes()).toHaveLength(0);
		expect(session.activeWorkflow?.graph.nodes).toEqual([]);
		expect(session.currentStatus).toBe('pristine');
	});

	it('returns empty when graph is locked', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);
		session.runnerStatus = 'running';

		const result = applyEditorPaste(
			session,
			{
				nodes: [
					{
						clientId: 'tmp',
						type: 'common-string',
						position: { x: 0, y: 0 },
					},
				],
				edges: [],
			},
			resolveDefinition,
		);

		expect(result).toEqual({ nodes: [], edges: [] });
	});
});

describe('applyEditorAddEdge', () => {
	let session: LangflowerSession;

	beforeEach(() => {
		session = new LangflowerSession();
		seedActiveWorkflow(session, [
			stringNode('string-1'),
			previewNode('preview-1'),
		]);
	});

	it('returns persisted edge on success', () => {
		const payload: EditorAddEdgeRequestedPayload = {
			fromNodeId: 'string-1' as NodeId,
			fromPort: ['value', 0],
			toNodeId: 'preview-1' as NodeId,
			toPort: ['input', 0],
		};

		const result = applyEditorAddEdge(session, payload, resolveDefinition);

		expect(result.added).toHaveLength(1);
		expect(result.removed).toEqual([]);
		expect(result.added[0]?.fromNodeId).toBe('string-1');
		expect(result.added[0]?.toNodeId).toBe('preview-1');
	});

	it('returns empty result when graph is locked', () => {
		session.runnerStatus = 'running';

		const result = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);

		expect(result).toEqual({ removed: [], added: [] });
	});

	it('replaces edge on occupied target port', () => {
		seedActiveWorkflow(session, [
			stringNode('string-1'),
			stringNode('string-2'),
			previewNode('preview-1'),
		]);

		const first = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);

		const result = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-2' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);

		expect(result.removed).toEqual([first.added[0]]);
		expect(result.added).toHaveLength(1);
		expect(result.added[0]?.fromNodeId).toBe('string-2');
		expect(session.runtime.editor.getEdges()).toHaveLength(1);
		expect(session.runtime.editor.getEdges()[0]?.fromNodeId).toBe(
			'string-2',
		);
	});

	it('replaces incoming edge without removing downstream passthrough wire', () => {
		seedActiveWorkflow(session, [
			stringNode('string-1'),
			stringNode('string-2'),
			previewNode('preview-1'),
			delayNode('delay-1'),
		]);

		const incoming = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);
		const downstream = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'preview-1' as NodeId,
				fromPort: ['text', 0],
				toNodeId: 'delay-1' as NodeId,
				toPort: ['value', 0],
			},
			resolveDefinition,
		);

		expect(downstream.added).toHaveLength(1);

		const result = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-2' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);

		expect(result.removed).toEqual([incoming.added[0]]);
		expect(result.added).toHaveLength(1);
		expect(result.added[0]?.fromNodeId).toBe('string-2');
		expect(session.runtime.editor.getEdges()).toHaveLength(2);
		expect(
			session.runtime.editor
				.getEdges()
				.some((edge) => edge.edgeId === downstream.added[0]?.edgeId),
		).toBe(true);
		expect(session.activeWorkflow?.graph.edges).toHaveLength(2);
		expect(
			session.activeWorkflow?.graph.edges.filter(
				(edge) =>
					edge.toNodeId === ('preview-1' as NodeId) &&
					edge.toPort[0] === 'input',
			),
		).toHaveLength(1);
	});

	it('returns empty result for duplicate edge request', () => {
		applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);

		const result = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);

		expect(result).toEqual({ removed: [], added: [] });
	});
});

describe('applyEditorRemoveNode', () => {
	it('returns removed node snapshot', () => {
		const session = new LangflowerSession();
		const node = stringNode('string-1');
		seedActiveWorkflow(session, [node, previewNode('preview-1')]);

		const result = applyEditorRemoveNode(session, 'string-1' as NodeId);

		expect(result).toEqual([node]);
		expect(session.runtime.editor.getNode('string-1' as NodeId)).toBe(
			false,
		);
	});

	it('returns empty array for unknown node id', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [stringNode('string-1')]);

		expect(applyEditorRemoveNode(session, 'missing' as NodeId)).toEqual([]);
	});

	it('splices a preview passthrough between string and delay', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [
			stringNode('string-1'),
			previewNode('preview-1'),
			delayNode('delay-1'),
		]);
		applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);
		applyEditorAddEdge(
			session,
			{
				fromNodeId: 'preview-1' as NodeId,
				fromPort: ['output', 0],
				toNodeId: 'delay-1' as NodeId,
				toPort: ['value', 0],
			},
			resolveDefinition,
		);

		applyEditorRemoveNode(session, 'preview-1' as NodeId);

		expect(session.runtime.editor.getEdges()).toEqual([
			expect.objectContaining({
				fromNodeId: 'string-1',
				fromPort: ['value', 0],
				toNodeId: 'delay-1',
				toPort: ['value', 0],
			}),
		]);
		expect(session.activeWorkflow?.graph.edges).toEqual(
			session.runtime.editor.getEdges(),
		);
	});
});

describe('applyEditorRemoveEdge', () => {
	it('returns removed edge snapshots', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [
			stringNode('string-1'),
			previewNode('preview-1'),
		]);
		const { added } = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);
		const edge = added[0]!;

		const result = applyEditorRemoveEdge(
			session,
			edge.edgeId,
			resolveDefinition,
		);

		expect(result).toEqual([edge]);
		expect(session.runtime.editor.getEdges()).toEqual([]);
	});

	it('returns empty array when edge id is missing', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [stringNode('string-1')]);

		expect(
			applyEditorRemoveEdge(
				session,
				'missing-edge' as EdgeId,
				resolveDefinition,
			),
		).toEqual([]);
	});
});

describe('applyEditorUpdateNode', () => {
	const updatedBy = (
		result: ReturnType<typeof applyEditorUpdateNode>,
	): readonly WorkflowNodePersisted[] => (result.ok ? result.updated : []);

	it('updates position and ui without runtime rebind', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [stringNode('string-1')]);

		const payload: EditorUpdateNodeRequestedPayload = {
			nodeId: 'string-1' as NodeId,
			position: { x: 120, y: 48 },
			ui: { width: 200, height: 96, label: 'Moved' },
		};

		const result = updatedBy(
			applyEditorUpdateNode(session, payload, resolveDefinition),
		);

		expect(result).toHaveLength(1);
		expect(result[0]?.ui.position).toEqual({
			x: 120,
			y: 48,
			width: 200,
			height: 96,
		});
		expect(result[0]?.ui.label).toBe('Moved');
	});

	it('coerces numeric inline inputs on the server before persisting', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [numberNode('number-1')]);

		const result = updatedBy(
			applyEditorUpdateNode(
				session,
				{
					nodeId: 'number-1' as NodeId,
					inputs: { value: '1000' },
				},
				resolveDefinition,
			),
		);

		expect(result).toHaveLength(1);
		expect(result[0]?.inputs).toEqual({ value: 1000 });
	});

	it('normalizes incoming update payloads before they are applied', () => {
		const normalized = normalizeEditorUpdateNodePayload(
			{
				nodeId: 'number-1' as NodeId,
				inputs: { value: '1000' },
			},
			numberNode('number-1'),
			resolveDefinition,
		);

		expect(normalized.inputs).toEqual({ value: 1000 });
	});

	it('says there is nothing to change when no update fields are present', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [stringNode('string-1')]);

		expect(
			applyEditorUpdateNode(
				session,
				{ nodeId: 'string-1' as NodeId },
				resolveDefinition,
			),
		).toEqual({ ok: false, reason: 'Nothing to change.' });
	});

	it('says which node is missing', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [stringNode('string-1')]);

		expect(
			applyEditorUpdateNode(
				session,
				{ nodeId: 'ghost' as NodeId, ui: { label: 'X' } },
				resolveDefinition,
			),
		).toEqual({ ok: false, reason: 'No node ghost.' });
	});

	it('moves a node while the graph is locked', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [stringNode('string-1')]);
		session.runnerStatus = 'running';

		expect(
			updatedBy(
				applyEditorUpdateNode(
					session,
					{
						nodeId: 'string-1' as NodeId,
						position: { x: 10, y: 10 },
					},
					resolveDefinition,
				),
			)[0]?.ui.position,
		).toMatchObject({ x: 10, y: 10 });
	});

	it('applies params-only while graph is locked without rebind', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [
			{
				id: 'llm-1',
				type: 'common-fake-llm',
				params: {
					rolePreset: 'custom',
					maxIterations: 8,
					maxFeedbackTurns: 0,
				},
				inputs: {},
				ui: { position: { x: 0, y: 0 } },
			},
		]);
		session.runnerStatus = 'running';
		session.runtime.editor.setLocked(true);

		const result = updatedBy(
			applyEditorUpdateNode(
				session,
				{
					nodeId: 'llm-1' as NodeId,
					params: {
						rolePreset: 'custom',
						maxIterations: 7,
						maxFeedbackTurns: 3,
					},
				},
				resolveDefinition,
			),
		);

		expect(result).toHaveLength(1);
		expect(result[0]?.params).toEqual({
			rolePreset: 'custom',
			maxIterations: 7,
			maxFeedbackTurns: 3,
		});
		expect(
			session.activeWorkflow?.graph.nodes.find(
				(node) => node.id === 'llm-1',
			)?.params,
		).toEqual({
			rolePreset: 'custom',
			maxIterations: 7,
			maxFeedbackTurns: 3,
		});
		expect(session.currentStatus).toBe('dirty');
	});

	it('connects a new input value to the same node while the graph is locked', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [numberNode('number-1')]);
		session.runnerStatus = 'running';
		const node = session.runtime.editor.getNode('number-1' as NodeId);
		const seen: unknown[] = [];
		const sub =
			node === false
				? undefined
				: node.inputs['value']?.value$.subscribe((value) =>
						seen.push(value),
					);

		const result = applyEditorUpdateNode(
			session,
			{ nodeId: 'number-1' as NodeId, inputs: { value: 42 } },
			resolveDefinition,
		);
		sub?.unsubscribe();

		expect(result.ok).toBe(true);
		expect(session.runtime.editor.getNode('number-1' as NodeId)).toBe(node);
		expect(seen).toEqual([0, 42]);
		expect(
			session.activeWorkflow?.graph.nodes.find(
				(item) => item.id === 'number-1',
			)?.inputs,
		).toEqual({ value: 42 });
	});

	it('persists idle params-only without requiring inputs rebind', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [
			{
				id: 'llm-1',
				type: 'common-fake-llm',
				params: {
					rolePreset: 'custom',
					maxIterations: 8,
					maxFeedbackTurns: 0,
				},
				inputs: {},
				ui: { position: { x: 0, y: 0 } },
			},
		]);

		const result = updatedBy(
			applyEditorUpdateNode(
				session,
				{
					nodeId: 'llm-1' as NodeId,
					params: {
						rolePreset: 'custom',
						maxIterations: 12,
						maxFeedbackTurns: 2,
					},
				},
				resolveDefinition,
			),
		);

		expect(result).toHaveLength(1);
		expect(result[0]?.params.maxIterations).toBe(12);
		expect(result[0]?.params.maxFeedbackTurns).toBe(2);
		expect(session.currentStatus).toBe('dirty');
	});

	it('applies idle params when RuntimeEditor is locked (session still idle)', () => {
		// OLD path: isGraphLocked() false → params forced bindWorkflowToSessionEditor
		// → removeNode/addNode fail while editor.locked → silent [].
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [
			{
				id: 'proposer',
				type: 'common-openai-llm',
				params: {
					rolePreset: 'custom',
					providerId: 'lmstudio',
					model: 'test-model',
					toolPermissions: {
						read: 'allow',
						glob: 'allow',
						grep: 'allow',
					},
					maxIterations: 6,
					maxFeedbackTurns: 3,
				},
				inputs: {},
				ui: { position: { x: 0, y: 0 } },
			},
		]);
		expect(session.isGraphLocked()).toBe(false);
		session.runtime.editor.setLocked(true);

		const bindWhileLocked = bindWorkflowToSessionEditor(
			session.runtime.editor,
			session.activeWorkflow!,
			resolveDefinition,
		);
		expect(bindWhileLocked.ok).toBe(false);

		const result = updatedBy(
			applyEditorUpdateNode(
				session,
				{
					nodeId: 'proposer' as NodeId,
					params: {
						rolePreset: 'custom',
						providerId: 'lmstudio',
						model: 'test-model',
						toolPermissions: {
							read: 'allow',
							glob: 'allow',
							grep: 'allow',
						},
						maxIterations: 7,
						maxFeedbackTurns: 3,
					},
				},
				resolveDefinition,
			),
		);

		expect(result).toHaveLength(1);
		expect(result[0]?.params.maxIterations).toBe(7);
		expect(result[0]?.params.maxFeedbackTurns).toBe(3);
		expect(
			session.activeWorkflow?.graph.nodes.find(
				(node) => node.id === 'proposer',
			)?.params.maxIterations,
		).toBe(7);
	});
});

describe('editor ↔ session topology single-writer', () => {
	it('keeps node/edge ids aligned after add/update/remove mutations', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, []);
		expectEditorSessionTopologyMatch(session);

		const [added] = applyEditorAddNode(
			session,
			{
				type: 'common-string',
				position: { x: 0, y: 0 },
				inputs: { value: 'hello' },
			},
			resolveDefinition,
		);
		const [preview] = applyEditorAddNode(
			session,
			{
				type: 'common-preview',
				position: { x: 240, y: 0 },
			},
			resolveDefinition,
		);

		expect(added).toBeDefined();
		expect(preview).toBeDefined();
		expectEditorSessionTopologyMatch(session);

		const { added: edges } = applyEditorAddEdge(
			session,
			{
				fromNodeId: added!.id as NodeId,
				fromPort: ['value', 0],
				toNodeId: preview!.id as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);
		expect(edges).toHaveLength(1);
		expectEditorSessionTopologyMatch(session);

		applyEditorUpdateNode(
			session,
			{
				nodeId: added!.id as NodeId,
				position: { x: 40, y: 40 },
				inputs: { value: 'updated' },
			},
			resolveDefinition,
		);
		expectEditorSessionTopologyMatch(session);

		applyEditorRemoveEdge(session, edges[0]!.edgeId, resolveDefinition);
		expectEditorSessionTopologyMatch(session);

		applyEditorRemoveNode(session, preview!.id as NodeId);
		expectEditorSessionTopologyMatch(session);
	});

	it('keeps topology aligned after paste and edge replace', () => {
		const session = new LangflowerSession();
		seedActiveWorkflow(session, [
			stringNode('string-1'),
			stringNode('string-2'),
			previewNode('preview-1'),
		]);
		expectEditorSessionTopologyMatch(session);

		applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);
		expectEditorSessionTopologyMatch(session);

		applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-2' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);
		expectEditorSessionTopologyMatch(session);

		applyEditorPaste(
			session,
			{
				nodes: [
					{
						clientId: 'tmp-a',
						type: 'common-string',
						position: { x: 10, y: 10 },
						inputs: { value: 'paste' },
					},
					{
						clientId: 'tmp-b',
						type: 'common-preview',
						position: { x: 200, y: 10 },
					},
				],
				edges: [
					{
						fromClientId: 'tmp-a',
						fromPort: ['value', 0],
						toClientId: 'tmp-b',
						toPort: ['input', 0],
					},
				],
			},
			resolveDefinition,
		);
		expectEditorSessionTopologyMatch(session);
	});
});

const swapFixture = (outputs: {
	readonly extra?: boolean;
}): ReturnType<typeof defineNode> =>
	defineNode({
		type: 'swap-fixture',
		displayName: 'Swap Fixture',
		uiSchema: [] as const,
		inputs: {
			trigger: { wireType: 'any', required: true, dynamic: true },
		},
		outputs: {
			out: { wireType: 'string' },
			...(outputs.extra === true
				? { extra: { wireType: 'string' } }
				: {}),
		},
		execute() {
			return outputs.extra === true
				? { out: 'v1', extra: 'x' }
				: { out: 'v2' };
		},
	});

const resolveSwapFixture = (
	fixture: ReturnType<typeof defineNode>,
): ResolveNodeDefinition => {
	return (node) => {
		if (node.type === 'swap-fixture') {
			return fixture;
		}

		return resolveDefinition(node);
	};
};

describe('swapCustomNodesInEditor', () => {
	it('drops vanished-port edges, keeps other nodes, works while locked', () => {
		const session = new LangflowerSession();
		const v1 = swapFixture({ extra: true });
		seedActiveWorkflow(
			session,
			[
				stringNode('string-1'),
				{
					id: 'swap-1',
					type: 'swap-fixture',
					params: {},
					inputs: {},
					ui: { position: { x: 240, y: 0 } },
				},
				previewNode('preview-1'),
			],
			[],
			resolveSwapFixture(v1),
		);

		const trigger = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'string-1' as NodeId,
				fromPort: ['value', 0],
				toNodeId: 'swap-1' as NodeId,
				toPort: ['trigger', 0],
			},
			resolveDefinition,
		);
		const extra = applyEditorAddEdge(
			session,
			{
				fromNodeId: 'swap-1' as NodeId,
				fromPort: ['extra', 0],
				toNodeId: 'preview-1' as NodeId,
				toPort: ['input', 0],
			},
			resolveDefinition,
		);

		expect(trigger.added).toHaveLength(1);
		expect(extra.added).toHaveLength(1);

		const stringRuntime = session.runtime.editor.getNode(
			'string-1' as NodeId,
		);
		session.currentStatus = 'pristine';
		session.runnerStatus = 'running';
		session.runtime.editor.setLocked(true);

		const dropped = swapCustomNodesInEditor(
			session,
			resolveSwapFixture(swapFixture({})),
			new Set(['swap-fixture']),
		);

		expect(dropped.map((edge) => edge.edgeId)).toEqual(
			extra.added.map((edge) => edge.edgeId),
		);
		expect(session.runtime.editor.getNode('string-1' as NodeId)).toBe(
			stringRuntime,
		);
		expect(
			session.activeWorkflow?.graph.edges.map((edge) => edge.edgeId),
		).toEqual(trigger.added.map((edge) => edge.edgeId));
		expect(session.currentStatus).toBe('dirty');
		expectEditorSessionTopologyMatch(session);
	});

	it('skips vanished types and does not dirty a compatible swap', () => {
		const session = new LangflowerSession();
		const v1 = swapFixture({ extra: true });
		seedActiveWorkflow(
			session,
			[
				{
					id: 'swap-1',
					type: 'swap-fixture',
					params: {},
					inputs: {},
					ui: { position: { x: 0, y: 0 } },
				},
				stringNode('string-1'),
			],
			[],
			resolveSwapFixture(v1),
		);
		const before = session.runtime.editor.getNode('swap-1' as NodeId);
		session.currentStatus = 'pristine';

		const skipped = swapCustomNodesInEditor(
			session,
			resolveSwapFixture(v1),
			new Set(),
		);

		expect(skipped).toEqual([]);
		expect(session.runtime.editor.getNode('swap-1' as NodeId)).toBe(before);
		expect(session.currentStatus).toBe('pristine');

		const sameShape = swapCustomNodesInEditor(
			session,
			resolveSwapFixture(v1),
			new Set(['swap-fixture']),
		);

		expect(sameShape).toEqual([]);
		expect(session.runtime.editor.getNode('swap-1' as NodeId)).not.toBe(
			before,
		);
		expect(session.currentStatus).toBe('pristine');
	});
});

describe('materializeRuntimeNode state hook', () => {
	it('keeps state on the runtime node', () => {
		const persist$ = new Subject<NodeStateJson>();
		const hook: NodeStateHook = {
			persist$,
			restore: () => ({ ok: true }),
		};
		const definition = defineReactiveNode({
			type: 'state-hook-test',
			displayName: 'State hook',
			uiSchema: [] as const,
			bind(_ctx, { configureOutput }) {
				return {
					inputs: [],
					outputs: [
						configureOutput(
							'out',
							statefulObservable({ loader: () => of('ok') }),
							{ wireType: 'string' },
						),
					],
					state: hook,
				};
			},
		});
		const session = new LangflowerSession();

		seedActiveWorkflow(
			session,
			[
				{
					id: 'n1',
					type: 'state-hook-test',
					params: {},
					inputs: {},
					ui: { position: { x: 0, y: 0 } },
				},
			],
			[],
			(node) =>
				node.type === 'state-hook-test' ? definition : undefined,
		);

		const runtimeNode = session.runtime.editor.getNode('n1' as NodeId);

		if (runtimeNode === false) {
			throw new Error('expected runtime node');
		}

		expect(runtimeNode.state).toBe(hook);
	});
});

describe('edits during a run', () => {
	const toolPack = defineToolRegistrations({
		type: 'test-tools',
		displayName: 'Test tools',
		category: 'Tools',
		tools: [
			{
				toolId: 'echo',
				description: 'Echo',
				inputSchema: { type: 'object' },
				handler: async () => 'ok',
			},
		],
	});
	const resolve: ResolveNodeDefinition = (node) =>
		node.type === toolPack.type ? toolPack : resolveDefinition(node);
	const agent: WorkflowNodePersisted = {
		...stringNode('agent'),
		type: 'common-fake-llm',
		inputs: {},
	};
	const toolWire: EditorAddEdgeRequestedPayload = {
		fromNodeId: 'tools' as NodeId,
		fromPort: ['tools', 0],
		toNodeId: 'agent' as NodeId,
		toPort: ['tools', 0],
	};

	const runningSession = (runnerStatus: 'running' | 'idle' = 'running') => {
		const session = new LangflowerSession();
		seedActiveWorkflow(
			session,
			[
				agent,
				{ ...stringNode('tools'), type: toolPack.type, inputs: {} },
				stringNode('text'),
			],
			[],
			resolve,
		);
		session.runnerStatus = 'running';
		session.runtime.editor.setLocked(true);
		vi.spyOn(session.runtime.runner, 'status', 'get').mockReturnValue(
			runnerStatus,
		);
		return session;
	};

	/** The runner refuses: these tests have no real run. */
	const spyLiveEdit = (session: LangflowerSession) =>
		vi
			.spyOn(session.runtime.runner, 'applyLiveEdit')
			.mockReturnValue({ ok: false, reason: 'No run is active.' });

	const textWire: EditorAddEdgeRequestedPayload = {
		fromNodeId: 'text' as NodeId,
		fromPort: ['value', 0],
		toNodeId: 'agent' as NodeId,
		toPort: ['userPrompt', 0],
	};

	it('adds a tool pack to the graph only; other nodes go to the runner', () => {
		const session = runningSession();
		const liveEdit = spyLiveEdit(session);
		const add = (type: string) =>
			applyEditorAddNode(
				session,
				{ type, position: { x: 0, y: 0 } },
				resolve,
			);

		expect(add(toolPack.type)).toHaveLength(1);
		expect(liveEdit).not.toHaveBeenCalled();
		expect(add('common-string')).toEqual([]);
		expect(liveEdit).toHaveBeenCalledTimes(1);
		expectEditorSessionTopologyMatch(session);
	});

	it('changes agent tool wires in the graph only; other wires go to the runner', () => {
		const session = runningSession();
		const liveEdit = spyLiveEdit(session);

		const { added } = applyEditorAddEdge(session, toolWire, resolve);
		expect(added).toHaveLength(1);
		expect(
			applyEditorRemoveEdge(session, added[0]!.edgeId, resolve),
		).toHaveLength(1);
		expect(liveEdit).not.toHaveBeenCalled();
		expectEditorSessionTopologyMatch(session);

		expect(applyEditorAddEdge(session, textWire, resolve).added).toEqual(
			[],
		);
		expect(liveEdit.mock.calls[0]?.[0].addEdges).toEqual([textWire]);
	});

	it('refuses tool wires and other wires in one edit', () => {
		const session = runningSession();
		const liveEdit = spyLiveEdit(session);

		const result = applySessionGraphEdit(
			session,
			{ addEdges: [toolWire, textWire] },
			resolve,
		);

		expect(result).toEqual({
			ok: false,
			reason: 'While the workflow runs, change agent tool wires in an edit of their own.',
		});
		expect(liveEdit).not.toHaveBeenCalled();
		expect(session.runtime.editor.getEdges()).toEqual([]);
	});

	it('gives a node that joins the run a context from the run', async () => {
		const session = runningSession();
		const liveEdit = spyLiveEdit(session);
		const contextOf = vi.fn(async (node: WorkflowNodePersisted) => ({
			nodeId: node.id,
		}));
		session.setRunResources({ contextOf });

		applyEditorAddNode(
			session,
			{ type: 'common-string', position: { x: 0, y: 0 } },
			resolve,
		);

		const edit: RuntimeLiveEdit | undefined = liveEdit.mock.calls[0]?.[0];
		const addition = edit?.addNodes?.[0];
		const seed = addition?.seeds?.[0];
		expect(seed?.portId).toBe(contextSymbol);
		// Built when the runner wires the node, not before.
		expect(contextOf).not.toHaveBeenCalled();
		const value = seed?.value;
		expect(isObservable(value) && (await firstValueFrom(value))).toEqual({
			nodeId: addition?.node.nodeId,
		});
	});

	it('refuses everything while the start is still preparing', () => {
		const session = runningSession('idle');

		expect(applyEditorAddEdge(session, toolWire, resolve).added).toEqual(
			[],
		);
		expect(
			applyEditorAddNode(
				session,
				{ type: toolPack.type, position: { x: 0, y: 0 } },
				resolve,
			),
		).toEqual([]);
	});
});
