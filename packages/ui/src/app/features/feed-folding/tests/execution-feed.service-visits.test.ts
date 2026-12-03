import { describe, expect, it } from 'vitest';
import {
	createExecutionFeedHarness,
	inputEvent,
	outputEvent,
	paletteDefinition,
	readItems,
	readPorts,
} from './execution-feed.service.fixture';

const concat = paletteDefinition('concat', [
	{ portId: 'text', direction: 'out', role: 'result' },
]);

const agent = paletteDefinition('agent', [
	{ portId: 'tools', direction: 'in' },
	{ portId: 'userPrompt', direction: 'in' },
	{ portId: 'draft', direction: 'out', role: 'draft', streaming: true },
	{
		portId: 'reasoning',
		direction: 'out',
		role: 'reasoning',
		streaming: true,
	},
	{ portId: 'tool', direction: 'out', role: 'tool', streaming: true },
	{ portId: 'result', direction: 'out', role: 'result' },
]);

const subAgentPorts = [
	{ portId: 'draft', direction: 'out', role: 'draft', streaming: true },
	{
		portId: 'reasoning',
		direction: 'out',
		role: 'reasoning',
		streaming: true,
	},
	{ portId: 'tool', direction: 'out', role: 'tool', streaming: true },
] as const;

const subAgent = paletteDefinition('common-sub-agent', subAgentPorts, {
	feedVisitBoundary: true,
});

/** Same ports without the opt-in — must continue the caller's visit. */
const plainDelegate = paletteDefinition('pack/plain', subAgentPorts);

describe('ExecutionFeedService muted agents', () => {
	it('shows only the answer of a muted agent, from the next frame on', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ a: 'agent', b: 'agent' }, [agent]);
		const think = (node: string) =>
			harness.raw.runnerPort$.next(
				outputEvent(node, 'reasoning', 'thinking'),
			);
		const visits = () => harness.latestNodes().map((node) => node.nodeId);
		const setMuted = (muteStreaming: boolean) =>
			harness.raw.updateNodes$.next([
				{
					id: 'b',
					type: 'agent',
					params: { muteStreaming },
					inputs: {},
					ui: { position: { x: 0, y: 0 }, label: 'b' },
				},
			]);

		setMuted(true);
		think('a');
		think('b');
		harness.raw.runnerPort$.next(outputEvent('b', 'tool', '→ read({})'));
		think('a');
		expect(visits()).toEqual(['a']);

		harness.raw.runnerPort$.next(outputEvent('b', 'result', 'answer'));
		expect(visits()).toEqual(['a', 'b']);

		const reasoningOfB = async () =>
			(await readItems(harness.latestNodes()[1]!, 'reasoning')).map(
				(item) => item.value,
			);
		expect(await reasoningOfB()).toEqual([]);
		setMuted(false);
		think('b');
		expect(await reasoningOfB()).toEqual(['thinking']);
	});

	it('still shows errors and recovery notices', () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ b: 'agent' }, [agent]);
		harness.raw.updateNodes$.next([
			{
				id: 'b',
				type: 'agent',
				params: { muteStreaming: true },
				inputs: {},
				ui: { position: { x: 0, y: 0 }, label: 'b' },
			},
		]);

		harness.raw.runnerPort$.next(
			outputEvent('b', 'reasoning', 'boom', { state: 'error' }),
		);
		expect(harness.latestNodes()).toHaveLength(1);
	});
});

describe('ExecutionFeedService visit reuse', () => {
	it('appends consecutive non-streaming frames while the visit remains last', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ concat: 'concat' }, [concat]);

		harness.raw.runnerPort$.next(outputEvent('concat', 'text', 'one'));
		harness.raw.runnerPort$.next(outputEvent('concat', 'text', 'two'));

		expect(harness.latestNodes()).toHaveLength(1);
		expect(
			(await readItems(harness.latestNodes()[0]!, 'text')).map(
				(item) => item.value,
			),
		).toEqual(['one', 'two']);
	});

	it('omits unmarked setup inputs and opens the visit on the first visible port', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ agent: 'agent' }, [agent]);

		harness.raw.runnerPort$.next(inputEvent('agent', 'userPrompt', 'hi'));
		harness.raw.runnerPort$.next(
			outputEvent('agent', 'reasoning', 'think'),
		);
		harness.raw.runnerPort$.next(outputEvent('agent', 'result', 'hello'));

		const visits = harness.latestNodes();
		expect(visits).toHaveLength(1);
		expect(await readItems(visits[0]!, 'userPrompt')).toEqual([]);
		expect((await readItems(visits[0]!, 'reasoning'))[0]?.value).toBe(
			'think',
		);
		expect((await readItems(visits[0]!, 'result'))[0]?.value).toBe('hello');
	});

	it('opens a new streaming visit at the bottom after other nodes intervene', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ orchestrator: 'agent', explorer: 'agent' }, [
			agent,
		]);

		harness.raw.runnerPort$.next(
			outputEvent('orchestrator', 'result', 'plan'),
		);
		harness.raw.runnerPort$.next(
			outputEvent('explorer', 'draft', 'explore'),
		);
		harness.raw.runnerPort$.next(
			outputEvent('orchestrator', 'reasoning', 'think'),
		);

		const visits = harness.latestNodes();
		expect(visits.map((node) => node.nodeId)).toEqual([
			'orchestrator',
			'explorer',
			'orchestrator',
		]);
		expect(visits[0]!.visitId).not.toBe(visits[2]!.visitId);
		expect((await readItems(visits[0]!, 'result'))[0]?.value).toBe('plan');
		expect(await readItems(visits[0]!, 'reasoning')).toEqual([]);
		expect((await readItems(visits[2]!, 'reasoning'))[0]?.value).toBe(
			'think',
		);
	});

	it('keeps interleaved open visits for streaming ports', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ a: 'agent', b: 'agent' }, [agent]);

		for (const event of [
			outputEvent('a', 'draft', 'A1'),
			outputEvent('b', 'draft', 'B1'),
			outputEvent('a', 'draft', 'A2'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		expect(harness.latestNodes().map((node) => node.nodeId)).toEqual([
			'a',
			'b',
		]);
		expect(
			(await readItems(harness.latestNodes()[0]!, 'draft')).map(
				(item) => item.value,
			),
		).toEqual(['A1A2']);
		expect(
			(await readItems(harness.latestNodes()[1]!, 'draft')).map(
				(item) => item.value,
			),
		).toEqual(['B1']);
	});

	it('keeps LLM multi-phase timeline as chronological port segments', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ agent: 'agent' }, [agent]);

		for (const event of [
			outputEvent('agent', 'reasoning', 'r1'),
			outputEvent('agent', 'draft', 'd1'),
			outputEvent('agent', 'tool', 't1'),
			outputEvent('agent', 'reasoning', 'r2'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		const visit = harness.latestNodes()[0]!;
		expect((await readPorts(visit)).map((port) => port.portId)).toEqual([
			'reasoning',
			'draft',
			'tool',
			'reasoning',
		]);
		expect(
			(await readItems(visit, 'reasoning')).map((item) => item.value),
		).toEqual(['r1', 'r2']);
	});

	it('tracks last draft segment when result lands after tool rounds', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ agent: 'agent' }, [agent]);

		for (const event of [
			outputEvent('agent', 'draft', 'd1'),
			outputEvent('agent', 'tool', 't1'),
			outputEvent('agent', 'draft', 'd2'),
			outputEvent('agent', 'result', 'final'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		const visit = harness.latestNodes()[0]!;
		const ports = await readPorts(visit);
		expect(ports.map((port) => port.portId)).toEqual([
			'draft',
			'tool',
			'draft',
			'result',
		]);
		expect(visit.hasResult).toBe(true);
		expect(visit.lastDraftSegmentId).toBe(ports[2]!.segmentId);
		expect(visit.lastDraftSegmentId).not.toBe(ports[0]!.segmentId);
	});

	it('opens a new visit for non-streaming nodes when they are no longer last', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ concat: 'concat', agent: 'agent' }, [
			concat,
			agent,
		]);

		for (const event of [
			outputEvent('concat', 'text', 'c1'),
			outputEvent('agent', 'draft', 'a1'),
			outputEvent('concat', 'text', 'c2'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		const visits = harness.latestNodes();
		expect(visits.map((node) => node.nodeId)).toEqual([
			'concat',
			'agent',
			'concat',
		]);
		expect(visits[0]!.visitId).not.toBe(visits[2]!.visitId);
		expect((await readItems(visits[0]!, 'text'))[0]?.value).toBe('c1');
		expect((await readItems(visits[2]!, 'text'))[0]?.value).toBe('c2');
	});

	it('closes the caller visit when a Sub-Agent node emits', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ parent: 'agent', writer: 'common-sub-agent' }, [
			agent,
			subAgent,
		]);

		for (const event of [
			outputEvent('parent', 'draft', 'plan'),
			outputEvent(
				'parent',
				'tool',
				'→ Researcher_subagent({"task":"hi"})',
				{ feed: { role: 'tool', streaming: true } },
			),
			outputEvent('writer', 'draft', 'writing', {
				feed: {
					role: 'draft',
					streaming: true,
					closesPreviousVisit: true,
				},
			}),
			outputEvent('parent', 'tool', '← Researcher_subagent: hello'),
			outputEvent('parent', 'draft', 'thanks'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		const visits = harness.latestNodes();
		expect(visits.map((node) => [node.nodeId, node.isClosed])).toEqual([
			['parent', true],
			['writer', false],
			['parent', false],
		]);
		expect(visits[0]!.visitId).not.toBe(visits[2]!.visitId);
		expect(
			(await readItems(visits[0]!, 'tool')).map((item) => item.value),
		).toEqual([{ name: 'Researcher_subagent', args: '{"task":"hi"}' }]);
		expect(
			(await readItems(visits[2]!, 'draft')).map((item) => item.value),
		).toEqual(['thanks']);
	});

	it('closes the caller visit for any node declaring feedVisitBoundary', () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ parent: 'agent', helper: 'pack/delegate' }, []);

		for (const event of [
			outputEvent('parent', 'draft', 'plan'),
			outputEvent('helper', 'draft', 'writing', {
				feed: {
					role: 'draft',
					streaming: true,
					closesPreviousVisit: true,
				},
			}),
			outputEvent('parent', 'draft', 'thanks'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		expect(
			harness.latestNodes().map((node) => [node.nodeId, node.isClosed]),
		).toEqual([
			['parent', true],
			['helper', false],
			['parent', false],
		]);
	});

	it('continues the caller visit without the feedVisitBoundary opt-in', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ parent: 'agent', helper: 'pack/plain' }, [
			agent,
			plainDelegate,
		]);

		for (const event of [
			outputEvent('parent', 'draft', 'plan'),
			outputEvent('helper', 'draft', 'writing'),
			outputEvent('parent', 'draft', 'thanks'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		const visits = harness.latestNodes();
		expect(visits.map((node) => [node.nodeId, node.isClosed])).toEqual([
			['parent', false],
			['helper', false],
		]);
		expect(
			(await readItems(visits[0]!, 'draft')).map((item) => item.value),
		).toEqual(['planthanks']);
	});

	it('keeps ordinary streaming tool rounds on one visit', async () => {
		const harness = createExecutionFeedHarness();
		harness.seedCatalog({ parent: 'agent' }, [agent]);

		for (const event of [
			outputEvent('parent', 'draft', 'plan'),
			outputEvent('parent', 'tool', '→ echo({})'),
			outputEvent('parent', 'tool', '← echo: ok'),
			outputEvent('parent', 'draft', 'thanks'),
		]) {
			harness.raw.runnerPort$.next(event);
		}

		const visits = harness.latestNodes();
		expect(visits).toHaveLength(1);
		expect(visits[0]!.isClosed).toBe(false);
		expect(
			(await readPorts(visits[0]!)).map((port) => port.portId),
		).toEqual(['draft', 'tool', 'draft']);
		expect(
			(await readItems(visits[0]!, 'tool')).map((item) => item.value),
		).toEqual([{ name: 'echo', args: '{}', result: 'ok' }]);
	});
});
