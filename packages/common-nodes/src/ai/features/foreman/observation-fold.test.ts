import type {
	AgentActivity,
	AgentActivityEvent,
} from '@langflower/node-sdk/llm';
import { describe, expect, it } from 'vitest';
import { decideCommand, isTurnSettled } from './foreman-control-tools.js';
import {
	initialObservationState,
	reduceObservation,
	type ObservationAction,
	type ObservationState,
} from './observation-fold.js';

const LIMITS = { maxArgChars: 20, maxResponseChars: 30 };

const reduceAll = (
	actions: readonly ObservationAction[],
	start: ObservationState = initialObservationState('boss', LIMITS),
): ObservationState => actions.reduce(reduceObservation, start);

/** Number events for one target from `from`. */
const activity = (
	nodeId: string,
	events: readonly AgentActivityEvent[],
	from = 1,
): readonly ObservationAction[] =>
	events.map((event, index) => ({
		kind: 'activity',
		nodeId,
		activity: { ...event, seq: from + index } as AgentActivity,
	}));

const attachCoder: ObservationAction = {
	kind: 'attached',
	nodeId: 'coder',
	title: 'Coder',
};

const briefing: readonly AgentActivityEvent[] = [
	{ kind: 'session', systemPrompt: 'You code.' },
	{ kind: 'input', source: 'userPrompt', text: 'Write plan.md' },
	{ kind: 'status', phase: 'working' },
];

describe('reduceObservation', () => {
	it('sends the briefing and new calls on a tick, then nothing without news', () => {
		const first = reduceAll([
			attachCoder,
			...activity('coder', [
				...briefing,
				{
					kind: 'tool',
					callId: 'c1',
					name: 'read',
					status: 'running',
					args: '{"path":"docs/README.md"}',
				},
			]),
			{ kind: 'tick' },
		]);
		expect(first.outbox).toBe(
			[
				'## Coder (node coder) — status: working',
				'### System prompt',
				'You code.',
				'### Initial prompt',
				'Write plan.md',
				'### Tool calls this turn',
				'- read({"path":"docs/README…[truncated]) — running',
			].join('\n'),
		);
		expect(first.busy).toBe(true);

		const quiet = reduceAll(
			[{ kind: 'turnEnded' }, { kind: 'tick' }],
			first,
		);
		expect(quiet.outbox).toBeUndefined();
	});

	it('coalesces ticks while busy and marks reported calls as seen', () => {
		const busy = reduceAll([
			attachCoder,
			...activity('coder', briefing),
			{ kind: 'tick' },
			...activity(
				'coder',
				[
					{
						kind: 'tool',
						callId: 'c1',
						name: 'write',
						status: 'generating',
						chars: 2048,
					},
				],
				4,
			),
			{ kind: 'tick' },
		]);
		expect(busy.outbox).toBeUndefined();

		const next = reduceAll([{ kind: 'turnEnded' }, { kind: 'tick' }], busy);
		expect(next.outbox).toBe(
			[
				'## Coder (node coder) — status: working',
				'### Tool calls this turn',
				'- write — generating arguments, 2.0 KB',
			].join('\n'),
		);

		const later = reduceAll(
			[
				{ kind: 'turnEnded' },
				...activity(
					'coder',
					[
						{
							kind: 'tool',
							callId: 'c2',
							name: 'read',
							status: 'running',
							args: '{}',
						},
					],
					5,
				),
				{ kind: 'tick' },
			],
			next,
		);
		expect(later.outbox).toContain(
			'- write — generating arguments, 2.0 KB (seen)',
		);
		expect(later.outbox).toContain('- read({}) — running');
	});

	it('flushes a held answer at once when idle, with the turn calls', () => {
		const state = reduceAll([
			attachCoder,
			...activity('coder', [
				...briefing,
				{ kind: 'status', phase: 'awaiting-accept', pausedBy: 'boss' },
				{ kind: 'response', text: 'Done. plan.md written.' },
			]),
		]);
		expect(state.outbox).toContain(
			'## Coder (node coder) — status: awaiting-accept (by you)',
		);
		expect(state.outbox).toContain(
			'### Answer awaiting acceptance\n"Done. plan.md written."',
		);
		expect(state.outbox).not.toContain('### Tool calls this turn');
		expect(state.targets[0]?.hold).toBe('holding');
	});

	it('never drops a flush: sends it right after the busy turn', () => {
		const busy = reduceAll([
			attachCoder,
			...activity('coder', briefing),
			{ kind: 'tick' },
			...activity(
				'coder',
				[
					{
						kind: 'status',
						phase: 'awaiting-accept',
						pausedBy: 'boss',
					},
					{ kind: 'response', text: 'All done.' },
				],
				4,
			),
		]);
		expect(busy.outbox).toBeUndefined();

		const after = reduceObservation(busy, { kind: 'turnEnded' });
		expect(after.outbox).toContain('"All done."');
	});

	it('reminds once about a held answer left without a verdict', () => {
		const shown = reduceAll([
			attachCoder,
			...activity('coder', [
				...briefing,
				{ kind: 'status', phase: 'awaiting-accept', pausedBy: 'boss' },
				{ kind: 'response', text: 'x' },
			]),
		]);
		const reminded = reduceObservation(shown, { kind: 'turnEnded' });
		expect(reminded.outbox).toBe(
			'An answer from Coder is still awaiting acceptance. Call accept or send for it.',
		);
		const again = reduceObservation(reminded, { kind: 'turnEnded' });
		expect(again.outbox).toBeUndefined();
	});

	it('drops events it has seen, and restarts numbering on re-attach', () => {
		const once = reduceAll([attachCoder, ...activity('coder', briefing)]);
		const replayed = reduceAll(activity('coder', briefing), once);
		expect(replayed.targets).toEqual(once.targets);

		const reattached = reduceAll(
			[
				attachCoder,
				...activity('coder', [
					{ kind: 'input', source: 'feedback', text: 'and tests' },
				]),
			],
			once,
		);
		expect(reattached.targets[0]?.newInputs).toEqual([
			{ source: 'feedback', text: 'and tests' },
		]);
	});

	it('marks calls that did not succeed', () => {
		const call = (
			callId: string,
			extra: {
				readonly status: 'running' | 'done';
				readonly failed?: string;
			},
		): AgentActivityEvent => ({
			kind: 'tool',
			callId,
			name: 'bash',
			args: callId,
			...extra,
		});
		const state = reduceAll([
			attachCoder,
			...activity('coder', [
				...briefing,
				call('npm test', { status: 'running' }),
				call('npm test', { status: 'done', failed: 'exit 1' }),
				call('ls', { status: 'done' }),
			]),
			{ kind: 'tick' },
		]);
		expect(state.outbox).toContain(
			'- bash(npm test) — failed (exit 1)\n- bash(ls)',
		);
	});

	it('does not wake the Foreman just because a target went idle', () => {
		const state = reduceAll([
			attachCoder,
			...activity('coder', briefing),
			{ kind: 'tick' },
			{ kind: 'turnEnded' },
			...activity('coder', [{ kind: 'status', phase: 'idle' }], 4),
			{ kind: 'tick' },
		]);
		expect(state.targets[0]?.status).toBe('idle');
		expect(state.outbox).toBeUndefined();
	});

	it('marks a target superseded when the operator continues it first', () => {
		const state = reduceAll([
			attachCoder,
			...activity('coder', briefing),
			{ kind: 'commandSent', nodeId: 'coder', command: 'pause' },
			...activity(
				'coder',
				[
					{ kind: 'status', phase: 'paused', pausedBy: 'boss' },
					{ kind: 'status', phase: 'working' },
				],
				4,
			),
		]);
		expect(state.targets[0]?.hold).toBe('superseded');
	});
});

describe('isTurnSettled', () => {
	const settled = (
		state: ObservationState,
		tools: readonly string[],
		results: readonly string[] = tools.map(() => 'ok'),
	) => isTurnSettled(state, { tools, results });
	const working = reduceAll([attachCoder, ...activity('coder', briefing)]);
	const command = (kind: 'pause' | 'accept') =>
		reduceObservation(working, {
			kind: 'commandSent',
			nodeId: 'coder',
			command: kind,
		});

	it('ends after a verdict that leaves nothing to decide, or wait', () => {
		expect(settled(command('accept'), ['accept'])).toBe(true);
		expect(settled(working, ['send'])).toBe(true);
		expect(settled(working, ['wait'])).toBe(true);
	});

	it('goes on when a paused agent needs instructions', () => {
		expect(settled(command('pause'), ['steer'])).toBe(false);
		expect(settled(command('pause'), ['accept'])).toBe(false);
	});

	it('goes on after a refused command or other tools', () => {
		expect(
			settled(
				working,
				['accept', 'wait'],
				['Error: unknown target', 'ok'],
			),
		).toBe(false);
		expect(settled(working, ['ask_user'])).toBe(false);
	});

	it('goes on while another shown answer waits for a verdict', () => {
		const holding = reduceAll(
			activity(
				'coder',
				[
					{
						kind: 'status',
						phase: 'awaiting-accept',
						pausedBy: 'boss',
					},
					{ kind: 'response', text: 'done' },
				],
				4,
			),
			working,
		);
		expect(settled(holding, ['accept'])).toBe(false);
	});
});

describe('decideCommand', () => {
	const working = reduceAll([attachCoder, ...activity('coder', briefing)]);

	it('resolves targets by title, case-insensitive, or node id', () => {
		expect(
			decideCommand(working, 'steer', { target: 'coder' }),
		).toMatchObject({
			ok: true,
			nodeId: 'coder',
			command: { kind: 'pause', by: 'boss' },
		});
		expect(decideCommand(working, 'steer', { target: 'nobody' })).toEqual({
			ok: false,
			text: 'Error: unknown target "nobody". Targets: Coder.',
		});
	});

	it('delivers send only to a target this Foreman paused or holds', () => {
		expect(
			decideCommand(working, 'send', { target: 'Coder', text: 'fix it' }),
		).toEqual({ ok: false, text: 'Error: Coder is not paused by you.' });

		const pausing = reduceObservation(working, {
			kind: 'commandSent',
			nodeId: 'coder',
			command: 'pause',
		});
		expect(
			decideCommand(pausing, 'send', { target: 'Coder', text: 'fix it' }),
		).toMatchObject({
			ok: true,
			command: { kind: 'steer', text: 'fix it', by: 'boss' },
		});
		expect(decideCommand(pausing, 'steer', { target: 'Coder' })).toEqual({
			ok: false,
			text: 'Error: Coder is already paused.',
		});
	});

	it('wants a verdict, not resume, on a held answer', () => {
		const holding = reduceAll(
			activity(
				'coder',
				[
					{
						kind: 'status',
						phase: 'awaiting-accept',
						pausedBy: 'boss',
					},
					{ kind: 'response', text: 'done' },
				],
				4,
			),
			working,
		);
		expect(decideCommand(holding, 'resume', { target: 'Coder' })).toEqual({
			ok: false,
			text: 'Error: Coder holds an answer; use accept or send.',
		});
		expect(
			decideCommand(holding, 'accept', { target: 'Coder' }),
		).toMatchObject({
			ok: true,
			command: { kind: 'accept', by: 'boss' },
		});
		expect(decideCommand(working, 'accept', { target: 'Coder' })).toEqual({
			ok: false,
			text: 'Error: no answer from Coder is awaiting acceptance.',
		});
	});

	it('refuses to pause an idle target', () => {
		const idle = reduceAll(
			activity('coder', [{ kind: 'status', phase: 'idle' }], 4),
			working,
		);
		expect(decideCommand(idle, 'steer', { target: 'Coder' })).toEqual({
			ok: false,
			text: 'Error: Coder is idle (its turn ended).',
		});
	});
});
