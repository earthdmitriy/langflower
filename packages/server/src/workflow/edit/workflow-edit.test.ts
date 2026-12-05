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
			{ op: 'addNode', ref: 'a', type: 'common-string', inputs: {} },
			{ op: 'updateNode', node: 'a', settings: { op: 'eq' } },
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
		]);

		expect(parsed).toEqual({
			ok: false,
			errors: [
				'edits[0]: needs "op", one of addNode, updateNode, removeNode, addWire, removeWire.',
				'edits[1]: addNode needs "ref" (a non-empty string).',
				'edits[2]: removeNode has no field "force". Fields: node.',
				'edits[3]: "from" must be a non-empty string.',
				'edits[4]: "position" must be an object { x: number, y: number }.',
			],
		});
	});
});
