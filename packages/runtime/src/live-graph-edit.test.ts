import { describe, expect, it } from 'vitest';
import { applyLiveGraphEdit, type LiveRunView } from './live-graph-edit.js';
import { RuntimeEditor } from './runtime-editor.js';
import { createPreviewTestNode } from './testing/nodes/preview-node.js';
import { createPushableTestNode } from './testing/nodes/pushable-node.js';
import type { NodeId } from './types.js';

const id = (value: string): NodeId => value as NodeId;

/** A run that holds every node and reads every output. */
const wholeRun: LiveRunView = {
	inRun: () => true,
	readsOutput: () => true,
	userFeeds: () => false,
};

const lockedEditor = (): RuntimeEditor => {
	const editor = new RuntimeEditor();
	editor.addNode(createPushableTestNode({ nodeId: 'src' }).node);
	editor.addNode(createPreviewTestNode({ nodeId: 'b' }));
	editor.setLocked(true);
	return editor;
};

describe('applyLiveGraphEdit', () => {
	it('edits a locked graph', () => {
		const editor = lockedEditor();

		const result = applyLiveGraphEdit(editor, wholeRun, {
			addEdges: [
				{
					fromNodeId: id('src'),
					fromPort: ['value', 0],
					toNodeId: id('b'),
					toPort: ['text', 0],
				},
			],
		});

		expect(result.ok).toBe(true);
		expect(editor.getEdges()).toHaveLength(1);
	});

	it('the run view refuses what the editor allows', () => {
		const editor = lockedEditor();
		const before = editor.getAll();

		const result = applyLiveGraphEdit(
			editor,
			{ ...wholeRun, userFeeds: (nodeId) => nodeId === 'b' },
			{
				addEdges: [
					{
						fromNodeId: id('src'),
						fromPort: ['value', 0],
						toNodeId: id('b'),
						toPort: ['text', 0],
					},
				],
			},
		);

		expect(result).toEqual({
			ok: false,
			reason: 'Input b.text is fed by the user; it cannot take a wire during this run.',
		});
		expect(editor.getAll()).toEqual(before);
	});
});
