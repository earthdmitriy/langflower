import {
	statefulConnection,
	statefulObservable,
} from '@rx-evo/stateful-observable';
import { filter, map, of } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { createFinishTestNode } from './testing/nodes/finish-node.js';
import { createMergeTestNode } from './testing/nodes/merge-node.js';
import { createPreviewTestNode } from './testing/nodes/preview-node.js';
import { createPushableTestNode } from './testing/nodes/pushable-node.js';
import {
	createRuntimeHarness,
	wireEdge,
	type RuntimeHarness,
} from './testing/workflows/workflow-events.js';
import type {
	EdgeId,
	NodeId,
	PortMeta,
	RuntimeEdge,
	RuntimeNode,
	RuntimeRunnerEvent,
} from './types.js';
import { isPortValueTelemetry, isRuntimeDone } from './types.js';

const id = (value: string): NodeId => value as NodeId;

const tick = (ms = 5): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

const edge = (
	from: string,
	fromPort: string,
	to: string,
	toPort: string,
	slot = 0,
): Omit<RuntimeEdge, 'edgeId'> => ({
	fromNodeId: id(from),
	fromPort: [fromPort, 0],
	toNodeId: id(to),
	toPort: [toPort, slot],
});

/** Passes values that contain "ok" on `ok`, the rest on `fail`. */
const createGateNode = (nodeId: string): RuntimeNode => {
	const trigger = statefulConnection<unknown, unknown, PortMeta>({
		meta: { dir: 'in', portId: 'trigger', wireType: 'any', mode: 'single' },
	});
	const passes = (value: unknown): boolean => String(value).includes('ok');

	return {
		nodeId: id(nodeId),
		inputs: { trigger },
		outputs: {
			ok: trigger.pipeValue(filter(passes)).with({
				meta: { dir: 'out', portId: 'ok', wireType: 'any' },
			}),
			fail: trigger
				.pipeValue(
					filter((value) => !passes(value)),
					map((value) => `rejected: ${String(value)}`),
				)
				.with({
					meta: { dir: 'out', portId: 'fail', wireType: 'any' },
				}),
		},
		bypassPorts: {},
	};
};

/** A constant: its output has its value as soon as something reads it. */
const createValueNode = (nodeId: string, value: string): RuntimeNode => ({
	nodeId: id(nodeId),
	inputs: {},
	outputs: {
		value: statefulObservable({
			loader: () => of(value),
			meta: { dir: 'out', portId: 'value', wireType: 'any' },
		}),
	},
	bypassPorts: {},
});

const createCombineInputNode = (nodeId: string): RuntimeNode => {
	const values = statefulConnection<unknown, unknown, PortMeta>({
		meta: { dir: 'in', portId: 'values', wireType: 'any', mode: 'combine' },
	});
	return {
		nodeId: id(nodeId),
		inputs: { values },
		outputs: {},
		bypassPorts: {},
	};
};

/** Its output takes the type of whatever feeds `value`; unfed, it has none. */
const createPassNode = (nodeId: string): RuntimeNode => {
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

const portValues = (
	harness: RuntimeHarness,
	dir: 'in' | 'out',
	nodeId: string,
	portId: string,
): {
	readonly values: unknown[];
	readonly edgeIds: (readonly string[])[];
	readonly stop: () => void;
} => {
	const values: unknown[] = [];
	const edgeIds: (readonly string[])[] = [];
	const subscription = harness.runner.events$
		.pipe(
			filter(
				(event: RuntimeRunnerEvent) =>
					isPortValueTelemetry(event) &&
					event[0] === dir &&
					event[1] === nodeId &&
					event[2] === portId,
			),
		)
		.subscribe((event) => {
			if (isPortValueTelemetry(event)) {
				values.push(event[3].value);
				edgeIds.push(event[5]);
			}
		});
	return { values, edgeIds, stop: () => subscription.unsubscribe() };
};

describe('RuntimeRunner.applyLiveEdit', () => {
	let harness: RuntimeHarness;

	afterEach(() => {
		if (harness.runner.status === 'running') {
			harness.runner.interrupt('cancel');
		}
		harness.runner.dispose();
	});

	const run = async (
		nodes: readonly RuntimeNode[],
		edges: readonly Omit<RuntimeEdge, 'edgeId'>[],
	): Promise<void> => {
		harness = createRuntimeHarness();
		nodes.forEach((node) => {
			expect(harness.editor.addNode(node)).not.toBe(false);
		});
		edges.forEach((item) => wireEdge(harness.editor, item));
		expect(harness.runner.start()).not.toBe(false);
		await tick();
	};

	const edgeIdOf = (from: string, to: string): EdgeId => {
		const found = harness.editor
			.getEdges()
			.find((item) => item.fromNodeId === from && item.toNodeId === to);
		if (found === undefined) {
			throw new Error(`no edge ${from} → ${to}`);
		}
		return found.edgeId;
	};

	it('refuses without an active run', () => {
		harness = createRuntimeHarness();

		expect(harness.runner.applyLiveEdit({})).toEqual({
			ok: false,
			reason: 'No run is active.',
		});
	});

	it('a node wired to a live output gets its last value, then new ones; the old consumer gets no repeat', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		await run(
			[source.node, createPreviewTestNode({ nodeId: 'first' })],
			[edge('src', 'value', 'first', 'text')],
		);
		source.next('v1');
		const addedIn = portValues(harness, 'in', 'added', 'text');
		const firstIn = portValues(harness, 'in', 'first', 'text');
		const sourceOut = portValues(harness, 'out', 'src', 'value');

		const result = harness.runner.applyLiveEdit({
			addNodes: [{ node: createPreviewTestNode({ nodeId: 'added' }) }],
			addEdges: [edge('src', 'value', 'added', 'text')],
		});
		source.next('v2');
		await tick();

		expect(result.ok).toBe(true);
		expect(addedIn.values).toEqual(['v1', 'v2']);
		expect(firstIn.values).toEqual(['v2']);
		// The source's telemetry names both wires now.
		expect(sourceOut.edgeIds.at(-1)).toHaveLength(2);
		[addedIn, firstIn, sourceOut].forEach((log) => log.stop());
	});

	it('a branch of new nodes gets the first value of its new source', async () => {
		await run([createPreviewTestNode({ nodeId: 'show' })], []);
		const showIn = portValues(harness, 'in', 'show', 'text');

		const result = harness.runner.applyLiveEdit({
			addNodes: [
				{ node: createValueNode('value', 'build ok') },
				{ node: createGateNode('gate') },
			],
			addEdges: [
				edge('value', 'value', 'gate', 'trigger'),
				edge('gate', 'ok', 'show', 'text'),
			],
		});
		await tick();

		expect(result.ok).toBe(true);
		expect(showIn.values).toEqual(['build ok']);
		showIn.stop();
	});

	it('inserting a gate before an input: it checks the last value, then only gated values pass', async () => {
		const agent = createPushableTestNode({ nodeId: 'agent' });
		await run(
			[agent.node, createPreviewTestNode({ nodeId: 'next' })],
			[edge('agent', 'value', 'next', 'text')],
		);
		const nextIn = portValues(harness, 'in', 'next', 'text');
		agent.next('answer-1');

		const result = harness.runner.applyLiveEdit({
			addNodes: [{ node: createGateNode('gate') }],
			removeEdges: [edgeIdOf('agent', 'next')],
			addEdges: [
				edge('agent', 'value', 'gate', 'trigger'),
				edge('gate', 'ok', 'next', 'text'),
			],
		});
		agent.next('answer-2 bad');
		agent.next('answer-3 ok');
		await tick();

		expect(result.ok).toBe(true);
		expect(nextIn.values).toEqual(['answer-1', 'answer-3 ok']);
		nextIn.stop();
	});

	it("a gate's fail joins a merge input with its value; the others do not repeat", async () => {
		const agent = createPushableTestNode({ nodeId: 'agent' });
		const user = createPushableTestNode({ nodeId: 'user' });
		await run(
			[
				agent.node,
				user.node,
				createMergeTestNode({ nodeId: 'feedback' }),
			],
			[edge('user', 'value', 'feedback', 'values')],
		);
		const feedbackIn = portValues(harness, 'in', 'feedback', 'values');
		user.next('user-1');
		agent.next('answer-0 bad');

		const result = harness.runner.applyLiveEdit({
			addNodes: [{ node: createGateNode('gate') }],
			addEdges: [
				edge('agent', 'value', 'gate', 'trigger'),
				edge('gate', 'fail', 'feedback', 'values', 1),
			],
		});
		agent.next('answer bad');
		user.next('user-2');
		agent.next('answer ok');
		await tick();

		expect(result.ok).toBe(true);
		expect(feedbackIn.values).toEqual([
			'user-1',
			'rejected: answer-0 bad',
			'rejected: answer bad',
			'user-2',
		]);
		feedbackIn.stop();
	});

	it('a removed wire stops delivering', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		await run(
			[source.node, createPreviewTestNode({ nodeId: 'sink' })],
			[edge('src', 'value', 'sink', 'text')],
		);
		const sinkIn = portValues(harness, 'in', 'sink', 'text');
		source.next('v1');

		const result = harness.runner.applyLiveEdit({
			removeEdges: [edgeIdOf('src', 'sink')],
		});
		source.next('v2');
		await tick();

		expect(result.ok).toBe(true);
		expect(harness.editor.getEdges()).toEqual([]);
		expect(sinkIn.values).toEqual(['v1']);
		sinkIn.stop();
	});

	it('removing the last wire of a merge input stops it', async () => {
		const user = createPushableTestNode({ nodeId: 'user' });
		const merged = createMergeTestNode({ nodeId: 'feedback' });
		await run(
			[user.node, merged],
			[edge('user', 'value', 'feedback', 'values')],
		);
		const feedbackIn = portValues(harness, 'in', 'feedback', 'values');
		user.next('user-1');

		harness.runner.applyLiveEdit({
			removeEdges: [edgeIdOf('user', 'feedback')],
		});
		user.next('user-2');
		await tick();

		expect(feedbackIn.values).toEqual(['user-1']);
		feedbackIn.stop();
	});

	it('a node added without wires stays outside until a wire joins it; then it gets its seeds', async () => {
		const user = createPushableTestNode({ nodeId: 'user' });
		await run(
			[user.node, createMergeTestNode({ nodeId: 'feedback' })],
			[edge('user', 'value', 'feedback', 'values')],
		);
		const addedOut = portValues(harness, 'out', 'added', 'text');
		const feedbackIn = portValues(harness, 'in', 'feedback', 'values');

		const added = harness.runner.applyLiveEdit({
			addNodes: [
				{
					node: createPreviewTestNode({ nodeId: 'added' }),
					seeds: [{ portId: 'text', slotIndex: 0, value: 'seeded' }],
				},
			],
		});
		await tick();

		expect(added.ok).toBe(true);
		expect(addedOut.values).toEqual([]);

		const joined = harness.runner.applyLiveEdit({
			addEdges: [edge('added', 'text', 'feedback', 'values', 1)],
		});
		await tick();

		expect(joined.ok).toBe(true);
		expect(addedOut.values).toEqual(['seeded']);
		expect(feedbackIn.values).toEqual(['seeded']);
		addedOut.stop();
		feedbackIn.stop();
	});

	it('wires between nodes outside the run change the graph only', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		await run([source.node], []);
		const outside = createPushableTestNode({ nodeId: 'outside' });
		const sinkIn = portValues(harness, 'in', 'sink', 'text');

		const result = harness.runner.applyLiveEdit({
			addNodes: [
				{ node: outside.node },
				{ node: createPreviewTestNode({ nodeId: 'sink' }) },
			],
			addEdges: [edge('outside', 'value', 'sink', 'text')],
		});
		outside.next('x');
		await tick();

		expect(result.ok).toBe(true);
		expect(harness.editor.getEdges()).toHaveLength(1);
		expect(sinkIn.values).toEqual([]);
		sinkIn.stop();
	});

	it('a wire the caller reads live is added to the graph but not wired', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		await run([source.node, createPreviewTestNode({ nodeId: 'sink' })], []);
		const sinkIn = portValues(harness, 'in', 'sink', 'text');

		const result = harness.runner.applyLiveEdit({
			addEdges: [edge('src', 'value', 'sink', 'text')],
			readsLive: () => true,
		});
		source.next('v1');
		await tick();

		expect(result.ok).toBe(true);
		expect(harness.editor.getEdges()).toHaveLength(1);
		expect(sinkIn.values).toEqual([]);
		sinkIn.stop();
	});

	describe('removing a node added during the run', () => {
		it('from a merge input: the other wires keep delivering', async () => {
			const user = createPushableTestNode({ nodeId: 'user' });
			await run(
				[user.node, createMergeTestNode({ nodeId: 'feedback' })],
				[edge('user', 'value', 'feedback', 'values')],
			);
			const extra = createPushableTestNode({ nodeId: 'extra' });
			const feedbackIn = portValues(harness, 'in', 'feedback', 'values');
			harness.runner.applyLiveEdit({
				addNodes: [{ node: extra.node }],
				addEdges: [edge('extra', 'value', 'feedback', 'values', 1)],
			});
			extra.next('extra-1');

			const result = harness.runner.applyLiveEdit({
				removeNodes: [id('extra')],
			});
			extra.next('extra-2');
			user.next('user-1');
			await tick();

			expect(result.ok).toBe(true);
			expect(harness.editor.getNode(id('extra'))).toBe(false);
			expect(harness.editor.getEdges()).toHaveLength(1);
			expect(feedbackIn.values).toEqual(['extra-1', 'user-1']);
			feedbackIn.stop();
		});

		it('from a single input: it stops delivering', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			await run(
				[source.node, createPreviewTestNode({ nodeId: 'sink' })],
				[],
			);
			const extra = createPushableTestNode({ nodeId: 'extra' });
			const sinkIn = portValues(harness, 'in', 'sink', 'text');
			harness.runner.applyLiveEdit({
				addNodes: [{ node: extra.node }],
				addEdges: [edge('extra', 'value', 'sink', 'text')],
			});
			extra.next('a');

			const result = harness.runner.applyLiveEdit({
				removeNodes: [id('extra')],
			});
			extra.next('b');
			await tick();

			expect(result.ok).toBe(true);
			expect(sinkIn.values).toEqual(['a']);
			sinkIn.stop();
		});

		it('its outputs stop being watched', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			await run([source.node], []);
			const addedOut = portValues(harness, 'out', 'added', 'text');
			harness.runner.applyLiveEdit({
				addNodes: [
					{ node: createPreviewTestNode({ nodeId: 'added' }) },
				],
				addEdges: [edge('src', 'value', 'added', 'text')],
			});
			source.next('v1');
			await tick();

			harness.runner.applyLiveEdit({ removeNodes: [id('added')] });
			source.next('v2');
			await tick();

			expect(addedOut.values).toEqual(['v1']);
			addedOut.stop();
		});
	});

	it('a finish node added during the run ends it', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		await run([source.node], []);
		const done: RuntimeRunnerEvent[] = [];
		const subscription = harness.runner.events$
			.pipe(filter(isRuntimeDone))
			.subscribe((event) => done.push(event));

		harness.runner.applyLiveEdit({
			addNodes: [{ node: createFinishTestNode({ nodeId: 'finish' }) }],
			addEdges: [edge('src', 'value', 'finish', 'value')],
		});
		source.next('last');
		await tick();

		expect(done).toHaveLength(1);
		expect(harness.runner.status).toBe('idle');
		subscription.unsubscribe();
	});

	const startPassChain = async (): Promise<{
		readonly source: ReturnType<typeof createPushableTestNode>;
		readonly other: ReturnType<typeof createPushableTestNode>;
	}> => {
		const source = createPushableTestNode({ nodeId: 'src' });
		const other = createPushableTestNode({ nodeId: 'other' });
		await run(
			[
				source.node,
				other.node,
				createPassNode('pass'),
				createPreviewTestNode({ nodeId: 'sink' }),
			],
			[
				edge('src', 'value', 'pass', 'value'),
				edge('pass', 'value', 'sink', 'text'),
			],
		);
		return { source, other };
	};

	it('a wire the editor drops with a removed one is unwired too', async () => {
		const { other } = await startPassChain();
		const passToSink = edgeIdOf('pass', 'sink');
		const passIn = portValues(harness, 'in', 'pass', 'value');
		const sinkIn = portValues(harness, 'in', 'sink', 'text');

		// Without its source, pass.value has no type, so pass → sink goes too.
		const removed = harness.runner.applyLiveEdit({
			removeEdges: [edgeIdOf('src', 'pass')],
		});
		const rewired = harness.runner.applyLiveEdit({
			addEdges: [edge('other', 'value', 'pass', 'value')],
		});
		other.next('o1');
		await tick();

		expect(
			removed.ok && removed.removedEdges.map((item) => item.edgeId),
		).toContain(passToSink);
		expect(rewired.ok).toBe(true);
		expect(harness.editor.getEdge(passToSink)).toBe(false);
		expect(passIn.values).toEqual(['o1']);
		expect(sinkIn.values).toEqual([]);
		passIn.stop();
		sinkIn.stop();
	});

	it('a wire replaced in the same edit keeps what depends on it', async () => {
		const { source, other } = await startPassChain();
		const passToSink = edgeIdOf('pass', 'sink');
		const sinkIn = portValues(harness, 'in', 'sink', 'text');

		// The edit is checked on the final graph, where pass still has a type.
		const result = harness.runner.applyLiveEdit({
			removeEdges: [edgeIdOf('src', 'pass')],
			addEdges: [edge('other', 'value', 'pass', 'value')],
		});
		source.next('s1');
		other.next('o1');
		await tick();

		expect(result.ok && result.removedEdges).toHaveLength(1);
		expect(harness.editor.getEdge(passToSink)).not.toBe(false);
		expect(sinkIn.values).toEqual(['o1']);
		sinkIn.stop();
	});

	describe('refusals change nothing', () => {
		it('a wire the editor would drop that the run cannot rewire', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			await run(
				[
					source.node,
					createPassNode('pass'),
					createCombineInputNode('pair'),
				],
				[
					edge('src', 'value', 'pass', 'value'),
					edge('pass', 'value', 'pair', 'values'),
				],
			);
			const before = harness.editor.getEdges();

			const result = harness.runner.applyLiveEdit({
				removeEdges: [edgeIdOf('src', 'pass')],
			});

			expect(result).toEqual({
				ok: false,
				reason: 'This edit also removes pass.value → pair.values, because its wire types no longer match. Input pair.values pairs its wires (combine); it cannot change during a run.',
			});
			// The same edges, ids included.
			expect(harness.editor.getEdges()).toEqual(before);
		});

		it('an input that pairs its wires', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			await run([source.node, createCombineInputNode('pair')], []);

			const result = harness.runner.applyLiveEdit({
				addNodes: [
					{ node: createPreviewTestNode({ nodeId: 'added' }) },
				],
				addEdges: [edge('src', 'value', 'pair', 'values')],
			});

			expect(result).toEqual({
				ok: false,
				reason: 'Input pair.values pairs its wires (combine); it cannot change during a run.',
			});
			expect(harness.editor.getNode(id('added'))).toBe(false);
			expect(harness.editor.getEdges()).toEqual([]);
		});

		it('a wire into an input that already has one, after a removal', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			const other = createPushableTestNode({ nodeId: 'other' });
			await run(
				[
					source.node,
					other.node,
					createPreviewTestNode({ nodeId: 'sink' }),
				],
				[edge('src', 'value', 'sink', 'text')],
			);
			const before = harness.editor.getEdges();
			const sinkIn = portValues(harness, 'in', 'sink', 'text');

			const result = harness.runner.applyLiveEdit({
				addNodes: [
					{ node: createPreviewTestNode({ nodeId: 'added' }) },
				],
				removeEdges: [edgeIdOf('src', 'sink')],
				addEdges: [
					edge('other', 'value', 'added', 'text'),
					edge('other', 'value', 'sink', 'text'),
					edge('other', 'value', 'sink', 'text'),
				],
			});
			source.next('still wired');
			await tick();

			expect(result.ok).toBe(false);
			expect(harness.editor.getNode(id('added'))).toBe(false);
			expect(harness.editor.getEdges()).toEqual(before);
			expect(sinkIn.values).toEqual(['still wired']);
			sinkIn.stop();
		});

		it('removing a node the run started with', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			await run([source.node], []);

			expect(
				harness.runner.applyLiveEdit({ removeNodes: [id('src')] }),
			).toEqual({
				ok: false,
				reason: 'Node src was in the run from its start; remove it after the run stops.',
			});
			expect(harness.editor.getNode(id('src'))).not.toBe(false);
		});

		it('a node that does not exist', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			await run([source.node], []);

			expect(
				harness.runner.applyLiveEdit({
					addEdges: [edge('src', 'value', 'nowhere', 'text')],
				}),
			).toEqual({
				ok: false,
				reason: 'src.value → nowhere.text: there is no node nowhere.',
			});
		});

		it('a seed for an input the node does not have', async () => {
			const source = createPushableTestNode({ nodeId: 'src' });
			await run([source.node], []);

			expect(
				harness.runner.applyLiveEdit({
					addNodes: [
						{
							node: createPreviewTestNode({ nodeId: 'added' }),
							seeds: [{ portId: 'nope', slotIndex: 0, value: 1 }],
						},
					],
				}),
			).toEqual({
				ok: false,
				reason: 'Node added has no input slot nope[0] to seed.',
			});
			expect(harness.editor.getNode(id('added'))).toBe(false);
		});
	});

	it('after interrupt, the next start wires what was added live', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		await run([source.node], []);
		harness.runner.applyLiveEdit({
			addNodes: [{ node: createPreviewTestNode({ nodeId: 'added' }) }],
			addEdges: [edge('src', 'value', 'added', 'text')],
		});
		harness.runner.interrupt('cancel');

		const addedIn = portValues(harness, 'in', 'added', 'text');
		harness.runner.start();
		await tick();
		source.next('v1');
		await tick();

		expect(addedIn.values).toEqual(['v1']);
		addedIn.stop();
	});
});
