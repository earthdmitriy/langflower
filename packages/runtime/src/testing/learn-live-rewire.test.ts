import {
	statefulConnection,
	statefulObservable,
} from '@rx-evo/stateful-observable';
import { filter, firstValueFrom, map, merge, Observable } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import type {
	NodeId,
	PortMeta,
	RuntimeNode,
	RuntimeRunnerEvent,
} from '../types.js';
import { isPortValueTelemetry } from '../types.js';
import { createMergeTestNode } from './nodes/merge-node.js';
import { createPreviewTestNode } from './nodes/preview-node.js';
import { createPushableTestNode } from './nodes/pushable-node.js';
import {
	createRuntimeHarness,
	wireEdge,
	type RuntimeHarness,
} from './workflows/workflow-events.js';

/**
 * Learning tests for live rewiring: what happens today when a running graph
 * gets a new node or wire. They pin current behaviour, not a design. See
 * docs/_archive/DONE/EPICS/55-runtime-live-rewiring.md.
 */

const id = (value: string): NodeId => value as NodeId;

const tick = (ms = 5): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** Records every success value one input receives (`in` telemetry). */
const inputValues = (
	harness: RuntimeHarness,
	nodeId: string,
	portId: string,
): { readonly values: unknown[]; readonly stop: () => void } => {
	const values: unknown[] = [];
	const subscription = harness.runner.events$
		.pipe(
			filter(
				(event: RuntimeRunnerEvent) =>
					isPortValueTelemetry(event) &&
					event[0] === 'in' &&
					event[1] === nodeId &&
					event[2] === portId,
			),
			map((event) =>
				isPortValueTelemetry(event) ? event[3].value : undefined,
			),
		)
		.subscribe((value) => values.push(value));
	return { values, stop: () => subscription.unsubscribe() };
};

/** Records every success value a node output gives, read directly. */
const outputValues = (
	node: RuntimeNode,
	portId: string,
): { readonly values: unknown[]; readonly stop: () => void } => {
	const values: unknown[] = [];
	const output = node.outputs[portId];
	if (output === undefined) {
		throw new Error(`no output ${portId}`);
	}
	const subscription = output.value$.subscribe((value) => values.push(value));
	return { values, stop: () => subscription.unsubscribe() };
};

describe('primitive: re-pointing a live connection', () => {
	it('connect() switches to the new source and replays its last value', () => {
		const first = createPushableTestNode({ nodeId: 'a' });
		const second = createPushableTestNode({ nodeId: 'b' });
		const input = statefulConnection<unknown, unknown, PortMeta>({
			meta: {
				dir: 'in',
				portId: 'text',
				wireType: 'any',
				mode: 'single',
			},
		});
		const seen: unknown[] = [];
		const subscription = input.value$.subscribe((value) =>
			seen.push(value),
		);
		const keepSecondHot = second.node.outputs['value']!.value$.subscribe();

		input.connect(first.node.outputs['value']!);
		first.next('a1');
		second.next('b1');
		input.connect(second.node.outputs['value']!);
		first.next('a2');
		second.next('b2');

		// The old source stops at once. The new source's last value (b1) is
		// delivered again on connect, before any new value.
		expect(seen).toEqual(['a1', 'b1', 'b2']);
		subscription.unsubscribe();
		keepSecondHot.unsubscribe();
	});

	it('a late subscriber to a live output gets its last value', () => {
		const source = createPushableTestNode({ nodeId: 'a' });
		const early = outputValues(source.node, 'value');
		source.next('a1');

		const late = outputValues(source.node, 'value');
		source.next('a2');

		expect(early.values).toEqual(['a1', 'a2']);
		expect(late.values).toEqual(['a1', 'a2']);
		early.stop();
		late.stop();
	});
});

describe('runner: edits while locked change the graph, not the run', () => {
	let harness: RuntimeHarness;

	afterEach(() => {
		harness.runner.interrupt('cancel');
		harness.runner.dispose();
	});

	const startWith = async (
		nodes: readonly RuntimeNode[],
		edges: readonly Parameters<typeof wireEdge>[1][],
	): Promise<void> => {
		harness = createRuntimeHarness();
		nodes.forEach((node) => {
			expect(harness.editor.addNode(node)).not.toBe(false);
		});
		edges.forEach((edge) => wireEdge(harness.editor, edge));
		harness.runner.start();
		await tick();
	};

	it('a node and wire added during a run get nothing', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		const first = createPreviewTestNode({ nodeId: 'first' });
		await startWith(
			[source.node, first],
			[
				{
					fromNodeId: id('src'),
					fromPort: ['value', 0],
					toNodeId: id('first'),
					toPort: ['text', 0],
				},
			],
		);
		const firstIn = inputValues(harness, 'first', 'text');
		const addedIn = inputValues(harness, 'added', 'text');
		source.next('v1');

		const added = createPreviewTestNode({ nodeId: 'added' });
		expect(harness.editor.addNode(added, { whileLocked: true })).not.toBe(
			false,
		);
		expect(
			harness.editor.addEdge(
				{
					fromNodeId: id('src'),
					fromPort: ['value', 0],
					toNodeId: id('added'),
					toPort: ['text', 0],
				},
				{ whileLocked: true },
			),
		).not.toBe(false);
		source.next('v2');
		await tick();

		expect(firstIn.values).toEqual(['v1', 'v2']);
		expect(addedIn.values).toEqual([]);
		firstIn.stop();
		addedIn.stop();
	});

	it('a wire removed during a run keeps delivering', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		const sink = createPreviewTestNode({ nodeId: 'sink' });
		await startWith(
			[source.node, sink],
			[
				{
					fromNodeId: id('src'),
					fromPort: ['value', 0],
					toNodeId: id('sink'),
					toPort: ['text', 0],
				},
			],
		);
		const sinkIn = inputValues(harness, 'sink', 'text');
		source.next('v1');

		const [edge] = harness.editor.getEdges();
		expect(
			harness.editor.removeEdge(edge!.edgeId, { whileLocked: true }),
		).not.toEqual([]);
		source.next('v2');
		await tick();

		expect(harness.editor.getEdges()).toEqual([]);
		expect(sinkIn.values).toEqual(['v1', 'v2']);
		sinkIn.stop();
	});

	it('a source added to a merge input during a run is not merged', async () => {
		const one = createPushableTestNode({ nodeId: 'one' });
		const two = createPushableTestNode({ nodeId: 'two' });
		const merged = createMergeTestNode({ nodeId: 'merged' });
		await startWith(
			[one.node, two.node, merged],
			[
				{
					fromNodeId: id('one'),
					fromPort: ['value', 0],
					toNodeId: id('merged'),
					toPort: ['values', 0],
				},
			],
		);
		const mergedOut = outputValues(merged, 'value');
		one.next('one-1');

		expect(
			harness.editor.addEdge(
				{
					fromNodeId: id('two'),
					fromPort: ['value', 0],
					toNodeId: id('merged'),
					toPort: ['values', 1],
				},
				{ whileLocked: true },
			),
		).not.toBe(false);
		two.next('two-1');
		one.next('one-2');
		await tick();

		expect(mergedOut.values).toEqual(['one-1', 'one-2']);
		mergedOut.stop();
	});

	it('the next start wires what was added during the previous run', async () => {
		const source = createPushableTestNode({ nodeId: 'src' });
		await startWith([source.node], []);
		const added = createPreviewTestNode({ nodeId: 'added' });
		harness.editor.addNode(added, { whileLocked: true });
		harness.editor.addEdge(
			{
				fromNodeId: id('src'),
				fromPort: ['value', 0],
				toNodeId: id('added'),
				toPort: ['text', 0],
			},
			{ whileLocked: true },
		);

		harness.runner.interrupt('cancel');
		const addedIn = inputValues(harness, 'added', 'text');
		harness.runner.start();
		await tick();
		source.next('v1');
		await tick();

		expect(addedIn.values).toEqual(['v1']);
		addedIn.stop();
		await firstValueFrom(
			harness.runner.status$.pipe(filter((s) => s === 'running')),
		);
	});
});

/**
 * Candidate: only values that arrive after subscribing. Drops the replay a
 * live output gives a new subscriber, so a new wire does not deliver an old
 * value again.
 */
const freshOnly = <T>(source$: Observable<T>): Observable<T> =>
	new Observable<T>((subscriber) => {
		let live = false;
		const subscription = source$.subscribe({
			next: (value) => {
				if (live) {
					subscriber.next(value);
				}
			},
			error: (error: unknown) => subscriber.error(error),
			complete: () => subscriber.complete(),
		});
		live = true;
		return subscription;
	});

describe('candidate: wire into a live graph with fresh values only', () => {
	const singleInput = () =>
		statefulConnection<unknown, unknown, PortMeta>({
			meta: {
				dir: 'in',
				portId: 'text',
				wireType: 'any',
				mode: 'single',
			},
		});

	it('a new wire from a live output gets only new values', () => {
		const source = createPushableTestNode({ nodeId: 'agent' });
		const existing = outputValues(source.node, 'value');
		source.next('answer-1');

		const gateIn = singleInput();
		const seen: unknown[] = [];
		const subscription = gateIn.value$.subscribe((value) =>
			seen.push(value),
		);
		gateIn.connect(freshOnly(source.node.outputs['value']!.value$));
		source.next('answer-2');

		expect(existing.values).toEqual(['answer-1', 'answer-2']);
		expect(seen).toEqual(['answer-2']);
		subscription.unsubscribe();
		existing.stop();
	});

	it('inserting a gate in front of a single input: no repeat, then gated values', () => {
		const agent = createPushableTestNode({ nodeId: 'agent' });
		const watched = outputValues(agent.node, 'value');
		const next = singleInput();
		const nextSeen: unknown[] = [];
		const subscription = next.value$.subscribe((value) =>
			nextSeen.push(value),
		);
		next.connect(agent.node.outputs['value']!);
		agent.next('answer-1');

		// Gate: passes answers that say "ok".
		const gateIn = singleInput();
		const gateOk = gateIn.pipeValue(
			filter((value) => String(value).includes('ok')),
		);
		gateIn.connect(freshOnly(agent.node.outputs['value']!.value$));
		next.connect(freshOnly(gateOk.value$));
		agent.next('answer-2 bad');
		agent.next('answer-3 ok');

		expect(nextSeen).toEqual(['answer-1', 'answer-3 ok']);
		subscription.unsubscribe();
		watched.stop();
	});

	it('without fresh-only, a watched source repeats its last answer downstream', () => {
		const agent = createPushableTestNode({ nodeId: 'agent' });
		// The runner watches every output during a run, which keeps it hot.
		const watched = outputValues(agent.node, 'value');
		const next = singleInput();
		const nextSeen: unknown[] = [];
		const subscription = next.value$.subscribe((value) =>
			nextSeen.push(value),
		);
		next.connect(agent.node.outputs['value']!);
		agent.next('answer-1 ok');

		const gateIn = singleInput();
		const gateOk = gateIn.pipeValue(
			map((value) => `checked: ${String(value)}`),
		);
		gateIn.connect(agent.node.outputs['value']!);
		next.connect(gateOk);

		expect(nextSeen).toEqual(['answer-1 ok', 'checked: answer-1 ok']);
		subscription.unsubscribe();
		watched.stop();
	});

	it('an unwatched source does not replay after its last subscriber left', () => {
		const agent = createPushableTestNode({ nodeId: 'agent' });
		const next = singleInput();
		const nextSeen: unknown[] = [];
		const subscription = next.value$.subscribe((value) =>
			nextSeen.push(value),
		);
		next.connect(agent.node.outputs['value']!);
		agent.next('answer-1 ok');

		// switchMap leaves the old chain first, so the output has no
		// subscriber for a moment and forgets its last value.
		const gateIn = singleInput();
		const gateOk = gateIn.pipeValue(
			map((value) => `checked: ${String(value)}`),
		);
		gateIn.connect(agent.node.outputs['value']!);
		next.connect(gateOk);

		expect(nextSeen).toEqual(['answer-1 ok']);
		subscription.unsubscribe();
	});

	it('a connection does not drop equal values in a row', () => {
		const agent = createPushableTestNode({ nodeId: 'agent' });
		const next = singleInput();
		const nextSeen: unknown[] = [];
		const subscription = next.value$.subscribe((value) =>
			nextSeen.push(value),
		);
		next.connect(agent.node.outputs['value']!);
		agent.next('same');
		agent.next('same');
		agent.next('other');

		expect(nextSeen).toEqual(['same', 'same', 'other']);
		subscription.unsubscribe();
	});

	it('joining a merge input: rebuild the merge from fresh sources, no repeats', () => {
		const one = createPushableTestNode({ nodeId: 'one' });
		const two = createPushableTestNode({ nodeId: 'two' });
		const watchedOne = outputValues(one.node, 'value');
		const watchedTwo = outputValues(two.node, 'value');
		const feedback = statefulConnection<unknown, unknown, PortMeta>({
			meta: {
				dir: 'in',
				portId: 'feedback',
				wireType: 'any',
				mode: 'merge',
			},
		});
		const seen: unknown[] = [];
		const subscription = feedback.value$.subscribe((value) =>
			seen.push(value),
		);
		const mergeOf = (sources: readonly Observable<unknown>[]) =>
			statefulObservable({ loader: () => merge(...sources) });

		feedback.connect(mergeOf([one.node.outputs['value']!.value$]));
		one.next('one-1');
		feedback.connect(
			mergeOf([
				freshOnly(one.node.outputs['value']!.value$),
				freshOnly(two.node.outputs['value']!.value$),
			]),
		);
		two.next('two-1');
		one.next('one-2');

		expect(seen).toEqual(['one-1', 'two-1', 'one-2']);
		subscription.unsubscribe();
		watchedOne.stop();
		watchedTwo.stop();
	});

	it('rebuilding the merge without fresh-only repeats the old source', () => {
		const one = createPushableTestNode({ nodeId: 'one' });
		const two = createPushableTestNode({ nodeId: 'two' });
		const watchedOne = outputValues(one.node, 'value');
		const feedback = statefulConnection<unknown, unknown, PortMeta>({
			meta: {
				dir: 'in',
				portId: 'feedback',
				wireType: 'any',
				mode: 'merge',
			},
		});
		const seen: unknown[] = [];
		const subscription = feedback.value$.subscribe((value) =>
			seen.push(value),
		);
		const mergeOf = (sources: readonly Observable<unknown>[]) =>
			statefulObservable({ loader: () => merge(...sources) });

		feedback.connect(mergeOf([one.node.outputs['value']!.value$]));
		one.next('one-1');
		feedback.connect(
			mergeOf([
				one.node.outputs['value']!.value$,
				two.node.outputs['value']!.value$,
			]),
		);

		expect(seen).toEqual(['one-1', 'one-1']);
		subscription.unsubscribe();
		watchedOne.stop();
	});
});
