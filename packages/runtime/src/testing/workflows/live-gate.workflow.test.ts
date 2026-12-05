import { statefulConnection } from '@rx-evo/stateful-observable';
import { filter, map } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
	EdgeId,
	NodeId,
	PortMeta,
	RuntimeEdge,
	RuntimeNode,
	RuntimeRunnerEvent,
} from '../../types.js';
import { isPortValueTelemetry } from '../../types.js';
import { createAgentTestNode } from '../nodes/agent-node.js';
import { createPreviewTestNode } from '../nodes/preview-node.js';
import { createPushableTestNode } from '../nodes/pushable-node.js';
import {
	createRuntimeHarness,
	wireEdge,
	type RuntimeHarness,
} from './workflow-events.js';

/**
 * Live edit scenarios: a hard gate inserted after an agent's answer while the
 * run goes on (Runtime live rewiring, step 3).
 */

const id = (value: string): NodeId => value as NodeId;

const tick = (ms = 20): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

/** The agent answers after a delay, and a retry takes several; wait for the result. */
const until = (done: () => boolean): Promise<void> =>
	vi.waitFor(
		() => {
			if (!done()) {
				throw new Error('not yet');
			}
		},
		{ timeout: 2000, interval: 5 },
	);

const edge = (
	from: string,
	fromPort: string,
	to: string,
	toPort: string,
): Omit<RuntimeEdge, 'edgeId'> => ({
	fromNodeId: id(from),
	fromPort: [fromPort, 0],
	toNodeId: id(to),
	toPort: [toPort, 0],
});

/** Values that pass go out on `ok`; the rest go out on `fail` as a rejection. */
const createGateNode = (
	nodeId: string,
	passes: (text: string) => boolean,
): RuntimeNode => {
	const trigger = statefulConnection<unknown, unknown, PortMeta>({
		meta: { dir: 'in', portId: 'trigger', wireType: 'any', mode: 'single' },
	});

	return {
		nodeId: id(nodeId),
		inputs: { trigger },
		outputs: {
			ok: trigger
				.pipeValue(filter((value) => passes(String(value))))
				.with({
					meta: { dir: 'out', portId: 'ok', wireType: 'any' },
				}),
			fail: trigger
				.pipeValue(
					filter((value) => !passes(String(value))),
					map((value) => `rejected by ${nodeId}: ${String(value)}`),
				)
				.with({
					meta: { dir: 'out', portId: 'fail', wireType: 'any' },
				}),
		},
		bypassPorts: {},
	};
};

type PortLog = {
	readonly values: unknown[];
	readonly edgeIds: (readonly EdgeId[])[];
	readonly stop: () => void;
};

const portLog = (
	harness: RuntimeHarness,
	dir: 'in' | 'out',
	nodeId: string,
	portId: string,
): PortLog => {
	const values: unknown[] = [];
	const edgeIds: (readonly EdgeId[])[] = [];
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

/** user → agent.prompt; agent.response → next. */
const startAgentRun = async (): Promise<{
	readonly harness: RuntimeHarness;
	readonly ask: (text: string) => void;
}> => {
	const harness = createRuntimeHarness();
	const user = createPushableTestNode({ nodeId: 'user' });
	harness.editor.addNode(user.node);
	harness.editor.addNode(createAgentTestNode({ nodeId: 'agent' }));
	harness.editor.addNode(createPreviewTestNode({ nodeId: 'next' }));
	wireEdge(harness.editor, edge('user', 'value', 'agent', 'prompt'));
	wireEdge(harness.editor, edge('agent', 'response', 'next', 'text'));
	expect(harness.runner.start()).not.toBe(false);
	// The runner wires the run after start returns.
	await tick();

	return { harness, ask: user.next };
};

const edgeIdOf = (
	harness: RuntimeHarness,
	from: string,
	to: string,
): EdgeId => {
	const found = harness.editor
		.getEdges()
		.find((item) => item.fromNodeId === from && item.toNodeId === to);
	if (found === undefined) {
		throw new Error(`no edge ${from} → ${to}`);
	}
	return found.edgeId;
};

/** Gate between the agent's answer and `next`; its rejection is the agent's feedback. */
const insertGate = (
	harness: RuntimeHarness,
	gate: RuntimeNode,
): ReturnType<RuntimeHarness['runner']['applyLiveEdit']> =>
	harness.runner.applyLiveEdit({
		addNodes: [{ node: gate }],
		removeEdges: [edgeIdOf(harness, 'agent', 'next')],
		addEdges: [
			edge('agent', 'response', gate.nodeId, 'trigger'),
			edge(gate.nodeId, 'ok', 'next', 'text'),
			edge(gate.nodeId, 'fail', 'agent', 'feedback'),
		],
	});

// A retry answers the rejection, so the gate passes it.
const passesRetry = (text: string): boolean => text.includes('rejected');

describe('live gate workflow', () => {
	let harness: RuntimeHarness;

	afterEach(() => {
		if (harness.runner.status === 'running') {
			harness.runner.interrupt('cancel');
		}
		harness.runner.dispose();
	});

	it('a gate inserted after the answer: no repeat, a rejection becomes feedback, the retry passes', async () => {
		const started = await startAgentRun();
		harness = started.harness;
		const nextIn = portLog(harness, 'in', 'next', 'text');
		const feedbackIn = portLog(harness, 'in', 'agent', 'feedback');
		const responseOut = portLog(harness, 'out', 'agent', 'response');

		started.ask('task-1');
		await until(() => nextIn.values.length === 1);
		const result = insertGate(harness, createGateNode('gate', passesRetry));
		await tick();

		// The last answer is not sent again through the new wires.
		expect(result.ok).toBe(true);
		expect(nextIn.values).toEqual(['Final: task-1']);
		expect(feedbackIn.values).toEqual([]);

		started.ask('task-2');
		await until(() => nextIn.values.length === 2);

		expect(feedbackIn.values).toEqual(['rejected by gate: Final: task-2']);
		expect(nextIn.values).toEqual([
			'Final: task-1',
			'Final: rejected by gate: Final: task-2',
		]);
		// The work log names the gate wire, not the removed one.
		const gateWire = edgeIdOf(harness, 'agent', 'gate');
		expect(responseOut.edgeIds.at(-1)).toEqual([gateWire]);
		expect(harness.runner.status).toBe('running');
		[nextIn, feedbackIn, responseOut].forEach((log) => log.stop());
	});

	it('a second gate after the first', async () => {
		const started = await startAgentRun();
		harness = started.harness;
		const nextIn = portLog(harness, 'in', 'next', 'text');
		const styleFail = portLog(harness, 'out', 'style', 'fail');
		insertGate(harness, createGateNode('gate', passesRetry));

		const second = harness.runner.applyLiveEdit({
			addNodes: [
				{
					node: createGateNode(
						'style',
						(text) => !text.includes('secret'),
					),
				},
			],
			removeEdges: [edgeIdOf(harness, 'gate', 'next')],
			addEdges: [
				edge('gate', 'ok', 'style', 'trigger'),
				edge('style', 'ok', 'next', 'text'),
			],
		});
		started.ask('task-1');
		await until(() => nextIn.values.length === 1);

		// task-1 passes the first gate after one retry, then the second gate.
		expect(second.ok).toBe(true);
		expect(nextIn.values).toEqual([
			'Final: rejected by gate: Final: task-1',
		]);
		expect(styleFail.values).toEqual([]);
		[nextIn, styleFail].forEach((log) => log.stop());
	});

	it('a second gate stops what the first let through', async () => {
		const started = await startAgentRun();
		harness = started.harness;
		const nextIn = portLog(harness, 'in', 'next', 'text');
		const styleFail = portLog(harness, 'out', 'style', 'fail');
		insertGate(harness, createGateNode('gate', passesRetry));
		harness.runner.applyLiveEdit({
			addNodes: [
				{
					node: createGateNode(
						'style',
						(text) => !text.includes('secret'),
					),
				},
			],
			removeEdges: [edgeIdOf(harness, 'gate', 'next')],
			addEdges: [
				edge('gate', 'ok', 'style', 'trigger'),
				edge('style', 'ok', 'next', 'text'),
			],
		});

		started.ask('secret plan');
		await until(() => styleFail.values.length === 1);

		expect(nextIn.values).toEqual([]);
		expect(styleFail.values).toEqual([
			'rejected by style: Final: rejected by gate: Final: secret plan',
		]);
		[nextIn, styleFail].forEach((log) => log.stop());
	});

	it('after interrupt, the next start runs through the gate', async () => {
		const started = await startAgentRun();
		harness = started.harness;
		insertGate(harness, createGateNode('gate', passesRetry));
		harness.runner.interrupt('cancel');

		const nextIn = portLog(harness, 'in', 'next', 'text');
		expect(harness.runner.start()).not.toBe(false);
		await tick();
		started.ask('task-3');
		await until(() => nextIn.values.length === 1);

		expect(nextIn.values).toEqual([
			'Final: rejected by gate: Final: task-3',
		]);
		nextIn.stop();
	});
});
