import { statefulConnection } from '@rx-evo/stateful-observable';
import { describe, expect, it } from 'vitest';
import { RuntimeEditor } from './runtime-editor.js';
import { createPreviewTestNode } from './testing/nodes/preview-node.js';
import { createPushableTestNode } from './testing/nodes/pushable-node.js';
import type { NodeId, PortMeta, RuntimeEdge, RuntimeNode } from './types.js';

const id = (value: string): NodeId => value as NodeId;

const edge = (
	from: string,
	to: string,
	toPort = 'text',
): Omit<RuntimeEdge, 'edgeId'> => ({
	fromNodeId: id(from),
	fromPort: ['value', 0],
	toNodeId: id(to),
	toPort: [toPort, 0],
});

/** Its output continues `value`, so removing it splices its wires. */
const passNode = (nodeId: string): RuntimeNode => {
	const value = statefulConnection<unknown, unknown, PortMeta>({
		meta: {
			dir: 'in',
			portId: 'value',
			wireType: 'dynamic',
			mode: 'single',
		},
	});
	return {
		nodeId: id(nodeId),
		inputs: { value },
		outputs: {
			value: value.with({
				meta: {
					dir: 'out',
					portId: 'value',
					wireType: 'dynamic',
					fromInput: 'value',
				},
			}),
		},
		bypassPorts: {},
	};
};

/** Takes numbers only, so a string wire into it does not fit. */
const numberSink = (): Omit<RuntimeNode, 'nodeId'> => ({
	inputs: {
		text: statefulConnection<unknown, unknown, PortMeta>({
			meta: {
				dir: 'in',
				portId: 'text',
				wireType: 'number',
				mode: 'single',
			},
		}),
	},
	outputs: {},
	bypassPorts: {},
});

/** src → a; b stands alone. */
const sampleEditor = (): RuntimeEditor => {
	const editor = new RuntimeEditor();
	editor.addNode(createPushableTestNode({ nodeId: 'src' }).node);
	editor.addNode(createPreviewTestNode({ nodeId: 'a' }));
	editor.addNode(createPreviewTestNode({ nodeId: 'b' }));
	editor.addEdge(edge('src', 'a'));
	return editor;
};

const edgeIdOf = (editor: RuntimeEditor, from: string, to: string) =>
	editor
		.getEdges()
		.find((item) => item.fromNodeId === from && item.toNodeId === to)
		?.edgeId;

describe('RuntimeEditor.apply (graph transaction)', () => {
	it('one wire is a one-step transaction', () => {
		const editor = sampleEditor();

		const result = editor.apply({
			addEdges: [edge('src', 'b')],
		});

		expect(
			result.ok && result.addedEdges.map((item) => item.toNodeId),
		).toEqual(['b']);
		expect(result.ok && result.removedEdges).toEqual([]);
		expect(editor.getEdges()).toHaveLength(2);
	});

	it('a failing step puts the graph back with the same edge ids', () => {
		const editor = sampleEditor();
		const before = editor.getAll();

		const result = editor.apply({
			addNodes: [createPreviewTestNode({ nodeId: 'c' })],
			removeEdges: [edgeIdOf(editor, 'src', 'a')!],
			addEdges: [edge('src', 'c'), edge('src', 'c')],
		});

		expect(result.ok).toBe(false);
		expect(editor.getAll()).toEqual(before);
		expect(editor.getClusterByNodeId(id('c'))).toBe(false);
	});

	it('removing a node reports its wires and the splice the editor adds', () => {
		const editor = new RuntimeEditor();
		editor.addNode(createPushableTestNode({ nodeId: 'src' }).node);
		editor.addNode(passNode('pass'));
		editor.addNode(createPreviewTestNode({ nodeId: 'sink' }));
		editor.addEdge(edge('src', 'pass', 'value'));
		editor.addEdge(edge('pass', 'sink'));

		const result = editor.apply({
			removeNodes: [id('pass')],
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.removedNodes.map((node) => node.nodeId)).toEqual([
			'pass',
		]);
		expect(result.removedEdges).toHaveLength(2);
		expect(
			result.addedEdges.map(
				(item) => `${item.fromNodeId}→${item.toNodeId}`,
			),
		).toEqual(['src→sink']);
	});

	it('a node removed with all its wires leaves no splice', () => {
		const editor = new RuntimeEditor();
		editor.addNode(createPushableTestNode({ nodeId: 'src' }).node);
		editor.addNode(passNode('pass'));
		editor.addNode(createPreviewTestNode({ nodeId: 'sink' }));
		editor.addEdge(edge('src', 'pass', 'value'));
		editor.addEdge(edge('pass', 'sink'));

		const result = editor.apply({
			removeEdges: editor.getEdges().map((item) => item.edgeId),
			removeNodes: [id('pass')],
		});

		expect(result.ok && result.addedEdges).toEqual([]);
		expect(editor.getEdges()).toEqual([]);
	});

	it('a swap that drops a wire can be refused, and the old instance comes back', () => {
		const editor = sampleEditor();
		const before = editor.getAll();
		const oldA = editor.getNode(id('a'));
		const seen: string[] = [];

		const result = editor.apply(
			{ swapNodes: [{ nodeId: id('a'), next: numberSink() }] },
			{
				check: (change) => {
					seen.push(
						`swapped ${change.swappedNodes.map((node) => node.nodeId).join()}`,
						`dropped ${change.removedEdges.map((item) => item.toNodeId).join()}`,
					);
					return 'Not now.';
				},
			},
		);

		expect(seen).toEqual(['swapped a', 'dropped a']);
		expect(result).toEqual({ ok: false, reason: 'Not now.' });
		expect(editor.getNode(id('a'))).toBe(oldA);
		expect(editor.getAll()).toEqual(before);
	});

	it('a locked graph takes edits, node removals included, only when asked', () => {
		const editor = sampleEditor();
		editor.setLocked(true);

		expect(editor.apply({ addEdges: [edge('src', 'b')] }).ok).toBe(false);
		expect(
			editor.apply(
				{ addEdges: [edge('src', 'b')] },
				{ whileLocked: true },
			).ok,
		).toBe(true);
		expect(editor.apply({ removeNodes: [id('b')] }).ok).toBe(false);
		expect(editor.getNode(id('b'))).not.toBe(false);
		expect(
			editor.apply({ removeNodes: [id('b')] }, { whileLocked: true }).ok,
		).toBe(true);
		expect(editor.getNode(id('b'))).toBe(false);
	});
});
