import { describe, expect, it } from 'vitest';
import {
	stronglyConnectedComponents,
	weaklyConnectedComponents,
} from './strongly-connected.js';

const edge = (from: string, to: string) => ({ from, to });

describe('stronglyConnectedComponents', () => {
	it('groups a cycle and keeps the rest single, independent of input order', () => {
		const edges = [
			edge('a', 'b'),
			edge('b', 'c'),
			edge('c', 'a'),
			edge('c', 'd'),
		];
		const expected = [['a', 'b', 'c'], ['d']];
		expect(
			stronglyConnectedComponents(['d', 'c', 'b', 'a'], edges),
		).toEqual(expected);
		expect(
			stronglyConnectedComponents(
				['a', 'b', 'c', 'd'],
				[...edges].reverse(),
			),
		).toEqual(expected);
	});

	it('finds a nested loop once the outer return wire is cut', () => {
		const inner = [edge('b', 'c'), edge('c', 'b'), edge('a', 'b')];
		expect(stronglyConnectedComponents(['a', 'b', 'c'], inner)).toEqual([
			['a'],
			['b', 'c'],
		]);
	});

	it('does not treat a self-loop as a component', () => {
		expect(stronglyConnectedComponents(['a'], [edge('a', 'a')])).toEqual([
			['a'],
		]);
	});
});

describe('weaklyConnectedComponents', () => {
	it('splits disconnected chains', () => {
		expect(
			weaklyConnectedComponents(
				['a', 'b', 'x', 'y'],
				[edge('b', 'a'), edge('x', 'y')],
			),
		).toEqual([
			['a', 'b'],
			['x', 'y'],
		]);
	});
});
