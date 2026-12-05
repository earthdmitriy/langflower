import { describe, expect, it } from 'vitest';
import { parseWorkflowEdits } from './workflow-edit.js';

describe('parseWorkflowEdits', () => {
	it('needs a non-empty array', () => {
		expect(parseWorkflowEdits(undefined)).toEqual({
			ok: false,
			errors: ['"edits" must be a non-empty array.'],
		});
		expect(parseWorkflowEdits([]).ok).toBe(false);
	});

	it('accepts every op with its fields', () => {
		const edits = [
			{ op: 'addNode', ref: 'a', type: 'common-string', label: 'A' },
			{ op: 'addWire', from: 'a.value', to: 'b.input' },
			{ op: 'removeWire', from: 'a.value', to: 'b.input' },
			{ op: 'removeNode', node: 'a' },
		];

		expect(parseWorkflowEdits(edits)).toEqual({ ok: true, edits });
	});

	it('names every problem with its index', () => {
		const parsed = parseWorkflowEdits([
			{ op: 'moveNode' },
			{ op: 'addNode', type: 'x' },
			{ op: 'removeNode', node: 'a', force: true },
			{ op: 'addWire', from: '', to: 'b.input' },
			{ op: 'addNode', ref: 'a', type: 'x', position: { x: 1 } },
			{ op: 'updateNode', node: 'a' },
			{ op: 'addNode', ref: 'b', type: 'x', settings: {}, inputs: {} },
		]);

		expect(parsed).toEqual({
			ok: false,
			errors: [
				'edits[0]: needs "op", one of addNode, removeNode, addWire, removeWire.',
				'edits[1]: addNode needs "ref" (a non-empty string).',
				'edits[2]: removeNode has no field "force". Fields: node.',
				'edits[3]: "from" must be a non-empty string.',
				'edits[4]: "position" must be an object { x: number, y: number }.',
				"edits[5]: updateNode is gone. Change a node's label, settings and input values with edit_node.",
				'edits[6]: set "settings" with edit_node after the node exists.',
				'edits[6]: set "inputs" with edit_node after the node exists.',
			],
		});
	});
});
