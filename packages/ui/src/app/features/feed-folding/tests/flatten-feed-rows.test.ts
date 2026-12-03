import type { RunId } from '@langflower/runtime';
import { describe, expect, it } from 'vitest';
import { flattenFeedRows } from '../operators/feed-folding-operators';
import {
	appendFeedFrame,
	emptyFeedProjection,
} from '../operators/feed-projection';
import type { FeedEventFromSource, FeedItemRow, PortFrameMeta } from '../types';

const run = 'run-1' as RunId;

const event = (
	value: unknown,
	meta: PortFrameMeta,
	portId: string,
	nodeId = 'preview',
): FeedEventFromSource => ({
	source: 'port',
	kind: 'output-emitted',
	runId: run,
	nodeId,
	portId,
	state: 'value',
	value,
	meta,
});

describe('flattenFeedRows', () => {
	it('emits a header plus one row per result bubble in a single visit', () => {
		let state = emptyFeedProjection();
		state = appendFeedFrame(
			state,
			event('one', { presentation: 'result' }, 'text'),
		);
		state = appendFeedFrame(
			state,
			event('two', { presentation: 'result' }, 'text'),
		);
		state = appendFeedFrame(
			state,
			event('three', { presentation: 'result' }, 'text'),
		);

		const rows = flattenFeedRows(state);
		expect(rows.map((row) => row.kind)).toEqual([
			'header',
			'item',
			'item',
			'item',
		]);
		expect(rows[0]).toMatchObject({
			kind: 'header',
			nodeId: 'preview',
			rowId: `h:${state.visits[0]!.visitId}`,
		});
		const items = rows.slice(1) as FeedItemRow[];
		expect(items.map((row) => row.item.value)).toEqual([
			'one',
			'two',
			'three',
		]);
		expect(items.every((row) => row.isLastSegment)).toBe(true);
		expect(items[2]?.isLastInVisit).toBe(true);
		expect(items[0]?.isLastInVisit).toBe(false);
	});

	const rowsOf = (events: readonly FeedEventFromSource[]) =>
		flattenFeedRows(
			events.reduce(appendFeedFrame, emptyFeedProjection()),
		).map((row) =>
			row.kind === 'header'
				? `# ${row.nodeId}${row.isClosed ? '' : ' working'}`
				: row.item.value,
		);
	const call = (
		nodeId: string,
		callId: string,
		status: 'running' | 'done',
		text: string,
	) =>
		event(
			{ callId, status, text },
			{ presentation: 'tool' },
			'toolLog',
			nodeId,
		);
	const reasoning = (nodeId: string, text: string) =>
		event(text, { presentation: 'reasoning' }, 'reasoning', nodeId);
	const draft = (nodeId: string, text: string) =>
		event(text, { presentation: 'draft' }, 'draft', nodeId);
	const result = (nodeId: string, text: string) =>
		event(
			text,
			{ presentation: 'result', visitBoundary: 'close' },
			'response',
			nodeId,
		);

	it('shows an agent below the Foreman that spoke meanwhile', () => {
		expect(
			rowsOf([
				reasoning('coder', 'look around'),
				call('coder', 'c1', 'running', '→ read({})'),
				reasoning('foreman', 'fine so far'),
				// The running call finishes on its own row…
				call('coder', 'c1', 'done', '← read: ok'),
				result('foreman', ''),
				// …and the next step goes to the bottom.
				reasoning('coder', 'now '),
				reasoning('coder', 'compose'),
			]),
		).toEqual([
			'# coder',
			'look around',
			{ name: 'read', args: '{}', callId: 'c1', result: 'ok' },
			'# foreman',
			'fine so far',
			'# coder working',
			'now compose',
		]);
	});

	it('leaves no empty card when the Foreman ends after the answer arrived', () => {
		expect(
			rowsOf([
				call('foreman', 'f1', 'running', '→ accept({})'),
				result('coder', 'The answer'),
				call('foreman', 'f1', 'done', '← accept: ok'),
				result('foreman', ''),
			]),
		).toEqual([
			'# foreman',
			{ name: 'accept', args: '{}', callId: 'f1', result: 'ok' },
			'# coder',
			'The answer',
		]);
		expect(rowsOf([result('foreman', '')])).toEqual([]);
	});

	it('does not open a card per token when agents stream in parallel', () => {
		expect(
			rowsOf([
				reasoning('a', 'A1'),
				reasoning('b', 'B1'),
				reasoning('a', 'A2'),
				reasoning('b', 'B2'),
				call('a', 'a1', 'running', '→ read({})'),
				reasoning('b', 'B3'),
			]),
		).toEqual([
			'# a',
			'A1A2',
			'# b working',
			'B1B2B3',
			'# a working',
			{ name: 'read', args: '{}', callId: 'a1' },
		]);
	});

	it('moves a held answer below the Foreman instead of repeating it', () => {
		expect(
			rowsOf([
				reasoning('coder', 'done reading'),
				draft('coder', 'The answer'),
				reasoning('foreman', 'accept it'),
				result('coder', 'The answer'),
			]),
		).toEqual([
			'# coder',
			'done reading',
			'# foreman working',
			'accept it',
			'# coder',
			'The answer',
		]);
		// A visit that held nothing but that draft disappears with it.
		expect(
			rowsOf([
				draft('coder', 'Hi'),
				reasoning('foreman', 'accept it'),
				result('coder', 'Hi'),
			]),
		).toEqual(['# foreman working', 'accept it', '# coder', 'Hi']);
	});

	it('closes the visit on a blank result without showing a bubble', () => {
		const state = appendFeedFrame(
			appendFeedFrame(
				emptyFeedProjection(),
				event('thinking', { presentation: 'reasoning' }, 'reasoning'),
			),
			event(
				'',
				{ presentation: 'result', visitBoundary: 'close' },
				'response',
			),
		);

		const rows = flattenFeedRows(state);
		expect(rows.map((row) => row.kind)).toEqual(['header', 'item']);
		expect(rows[0]).toMatchObject({ isClosed: true });
		expect((rows[1] as FeedItemRow).item.value).toBe('thinking');
	});

	it('finishes a progress log on a value the log does not show', () => {
		const silent = event(true, { presentation: 'silent' }, 'ok', 'gate');
		const rowsAfter = (presentation: 'progress' | 'reasoning') =>
			rowsOf([event('line', { presentation }, 'log', 'gate'), silent]);

		expect(rowsAfter('progress')).toEqual(['# gate', 'line']);
		expect(rowsAfter('reasoning')).toEqual(['# gate working', 'line']);
		expect(rowsOf([silent])).toEqual([]);
	});

	it('omits the last draft segment when a result is present', () => {
		let state = emptyFeedProjection();
		state = appendFeedFrame(
			state,
			event('think', { presentation: 'draft' }, 'draft', 'agent'),
		);
		state = appendFeedFrame(
			state,
			event('hello', { presentation: 'result' }, 'result', 'agent'),
		);

		const rows = flattenFeedRows(state);
		expect(rows.map((row) => row.kind)).toEqual(['header', 'item']);
		expect((rows[1] as FeedItemRow).item.value).toBe('hello');
	});

	it('keeps earlier drafts when a later result lands', () => {
		let state = emptyFeedProjection();
		state = appendFeedFrame(
			state,
			event('d1', { presentation: 'draft' }, 'draft', 'agent'),
		);
		state = appendFeedFrame(
			state,
			event('t1', { presentation: 'tool' }, 'tool', 'agent'),
		);
		state = appendFeedFrame(
			state,
			event('d2', { presentation: 'draft' }, 'draft', 'agent'),
		);
		state = appendFeedFrame(
			state,
			event('ok', { presentation: 'result' }, 'result', 'agent'),
		);

		const rows = flattenFeedRows(state);
		const values = rows
			.filter((row): row is FeedItemRow => row.kind === 'item')
			.map((row) => row.item.value);
		expect(values).toEqual(['d1', 't1', 'ok']);
	});

	it('emits one row per sequential tool call', () => {
		let state = emptyFeedProjection();
		for (const frame of [
			event('→ echo({})', { presentation: 'tool' }, 'tool', 'agent'),
			event('← echo: v1', { presentation: 'tool' }, 'tool', 'agent'),
			event('→ write({})', { presentation: 'tool' }, 'tool', 'agent'),
			event('← write: ok', { presentation: 'tool' }, 'tool', 'agent'),
		]) {
			state = appendFeedFrame(state, frame);
		}

		const values = flattenFeedRows(state)
			.filter((row): row is FeedItemRow => row.kind === 'item')
			.map((row) => row.item.value);
		expect(values).toEqual([
			{ name: 'echo', args: '{}', result: 'v1' },
			{ name: 'write', args: '{}', result: 'ok' },
		]);
	});

	it('marks only the last visible segment as last', () => {
		let state = emptyFeedProjection();
		state = appendFeedFrame(
			state,
			event('r1', { presentation: 'reasoning' }, 'reasoning', 'agent'),
		);
		state = appendFeedFrame(
			state,
			event('d1', { presentation: 'draft' }, 'draft', 'agent'),
		);

		const rows = flattenFeedRows(state);
		const items = rows.filter(
			(row): row is FeedItemRow => row.kind === 'item',
		);
		expect(items).toHaveLength(2);
		expect(items[0]?.isLastSegment).toBe(false);
		expect(items[1]?.isLastSegment).toBe(true);
	});

	it('marks only the first visit header as first', () => {
		let state = emptyFeedProjection();
		state = appendFeedFrame(
			state,
			event('ones', { presentation: 'result' }, 'text', 'preview'),
		);
		state = appendFeedFrame(
			state,
			event('done', { presentation: 'result' }, 'text', 'finish'),
		);

		const headers = flattenFeedRows(state).filter(
			(row) => row.kind === 'header',
		);
		expect(headers).toHaveLength(2);
		expect(headers[0]).toMatchObject({
			nodeId: 'preview',
			isFirstVisit: true,
		});
		expect(headers[1]).toMatchObject({
			nodeId: 'finish',
			isFirstVisit: false,
		});
	});
});
