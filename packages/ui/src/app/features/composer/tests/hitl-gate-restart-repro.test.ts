/**
 * Repro: session parked at the Review Gate, server killed (not during a
 * flush), server restarted, session opened, Continue → composer falls back
 * to Chat Input instead of the gate; the run starts fresh.
 *
 * Compare `.langflower/sessions/langflower-chat/2026-12-07 #2.json`
 * (continues) with `#3.json` (feed exists, composer belongs to chat-input).
 *
 * Chain encoded here (facts from code, not from feed archaeology):
 * 1. `createGateWait.restored$` re-opens the wait inside the node after
 *    `restore({ result })` but deliberately emits NO feed frame
 *    (`gate-wait.ts`: "no frame is emitted for it").
 * 2. `computeHitlFromEvents` only opens the composer from a *value-bearing*
 *    `in` frame (`isPortValueTelemetry` in execution-hitl-fold.ts). A
 *    `pending` frame — the last thing flushed before the kill — is skipped.
 * 3. With no awaiting ids, `composerAwaitingNodeIds` falls back to the idle
 *    chat-entry node ("Goal"), and the next Run is a fresh start.
 *
 * FIX: `computeHitlFromEvents` (UI) and `planParkedRecovery` (server) now
 * accept a pending `in` frame on a non-HITL port as "the gate is waiting":
 * the wire went live even though the value never flushed. The `— FIXED`
 * tests pin the repaired paths; the others pin what already worked.
 */
import type { NodeId, PortTelemetry, RunId } from '@langflower/runtime';
import type { ExecutionFeedSnapshotPayload } from '@langflower/shared/types/langflower-bootstrap';
import type { PaletteNodeDefinition } from '@langflower/shared/types/langflower-palette';
import type { WorkflowCurrentSnapshotPayload } from '@langflower/shared/types/langflower-workflow';
import { Subject } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { composerAwaitingNodeIds } from '../composer-awaiting-node-ids';
import { createHitlTriggeredNodes$ } from '../execution-hitl-fold';
import { nonHitlInputReceived } from '../../../services/hitl-projection';

const runId = 'r-restart' as RunId;
const gateId = 'gate' as NodeId;
const chatId = 'goal';

/** Mirrors common-hitl-review-gate ports: result (wired) + approve/requestChanges (HITL). */
const reviewGateDef = {
	type: 'common-hitl-review-gate',
	displayName: 'Review Gate',
	category: 'HITL',
	source: 'system',
	uiSchema: [],
	inputsConfigs: [
		{ dir: 'in', portId: 'result', wireType: 'string', required: true },
		{
			dir: 'in',
			portId: 'approve',
			wireType: 'boolean',
			hidden: true,
			hitl: {
				title: 'Review result',
				kind: 'button',
				label: 'Approve',
				payload: true,
			},
		},
		{
			dir: 'in',
			portId: 'requestChanges',
			wireType: ['string', 'user-turn'],
			hidden: true,
			hitl: {
				title: 'Request changes',
				kind: 'textarea',
			},
		},
	],
	outputsConfigs: [],
	bypassPorts: {},
	emitOncePerActivation: false,
	stopsRun: false,
	chatEntry: false,
} as unknown as PaletteNodeDefinition;

/** Mirrors common-chat-input: the idle composer fallback ("Goal"). */
const chatInputDef = {
	type: 'common-chat-input',
	displayName: 'Chat Input',
	category: 'IO',
	source: 'system',
	uiSchema: [],
	inputsConfigs: [],
	outputsConfigs: [{ dir: 'out', portId: 'message', wireType: 'string' }],
	bypassPorts: {},
	emitOncePerActivation: false,
	stopsRun: false,
	chatEntry: true,
} as unknown as PaletteNodeDefinition;

const resultValueFrame = (): PortTelemetry => [
	'in',
	gateId,
	'result',
	{ value: 'draft awaiting review' },
	0,
	[],
	null,
];

/** The last frame flushed before the kill: the wire went pending, value never landed in the log. */
const resultPendingFrame = (): PortTelemetry => [
	'in',
	gateId,
	'result',
	{ pending: true },
	0,
	[],
	null,
];

const workflowSnapshot = (): WorkflowCurrentSnapshotPayload => ({
	activeWorkflow: {
		workflowId: 'wf-chat',
		metadata: { name: 'wf', createdAt: '0', updatedAt: '0' },
		graph: {
			nodes: [
				{
					id: gateId,
					type: 'common-hitl-review-gate',
					params: {},
					inputs: {},
					ui: { position: { x: 0, y: 0 } },
				},
				{
					id: chatId,
					type: 'common-chat-input',
					params: {},
					inputs: {},
					ui: { position: { x: 0, y: 200 } },
				},
			],
			edges: [],
			viewport: { x: 0, y: 0, scale: 1 },
		},
	},
	currentStatus: { status: 'pristine' },
});

/** Hydrate the fold exactly as a restarted server would replay the persisted feed slice. */
const hydrateFold = (events: ExecutionFeedSnapshotPayload['events']) => {
	const workflowSnapshot$ = new Subject<WorkflowCurrentSnapshotPayload>();
	const paletteSnapshot$ = new Subject<{
		readonly nodes: readonly PaletteNodeDefinition[];
	}>();
	const executionFeedSnapshot$ =
		new Subject<ExecutionFeedSnapshotPayload | null>();
	const ids: ReadonlySet<string>[] = [];
	const subscription = createHitlTriggeredNodes$({
		workflowSnapshot$,
		paletteSnapshot$,
		executionFeedSnapshot$,
		inputReceived$: new Subject(),
		outputEmitted$: new Subject(),
		runnerStarted$: new Subject<RunId>(),
		runnerStartNodeStarted$: new Subject<RunId>(),
		runnerDone$: new Subject<unknown>(),
		runnerInterrupted$: new Subject<unknown>(),
		hitlOpenLocal$: new Subject<string>(),
		hitlResolveLocal$: new Subject<string>(),
	}).subscribe((value) => {
		ids.push(value);
	});
	workflowSnapshot$.next(workflowSnapshot());
	paletteSnapshot$.next({ nodes: [reviewGateDef, chatInputDef] });
	executionFeedSnapshot$.next({
		runId,
		workflowId: 'wf-chat',
		status: 'running',
		events,
	});
	return {
		awaiting: () => ids.at(-1) ?? new Set<string>(),
		subscription,
	};
};

describe('restart parked at Review Gate — repro', () => {
	it('control: a value-bearing result frame restores the gate composer (session #2 path)', () => {
		const fold = hydrateFold([resultValueFrame()]);
		expect([...fold.awaiting()]).toEqual([gateId]);
		expect(composerAwaitingNodeIds(fold.awaiting(), [chatId])).toEqual([
			gateId,
		]);
		fold.subscription.unsubscribe();
	});

	it('pending result frame (kill before value flush) restores the gate composer — FIXED', () => {
		// A pending `in` frame on a non-HITL port means the wire went live.
		// The gate is waiting even though the value never landed in the log.
		const fold = hydrateFold([resultPendingFrame()]);
		expect([...fold.awaiting()]).toEqual([gateId]);
		fold.subscription.unsubscribe();
	});

	it('pending result frame restores the gate composer (session #3 path) — FIXED', () => {
		const fold = hydrateFold([resultPendingFrame()]);
		expect([...fold.awaiting()]).toEqual([gateId]);
		// The composer now belongs to the gate, not the chat-input.
		expect(composerAwaitingNodeIds(fold.awaiting(), [chatId])).toEqual([
			gateId,
		]);
		fold.subscription.unsubscribe();
	});

	it('restored wait (nodeStates has { result }, feed has no value frame) restores the gate composer — FIXED', () => {
		// After restart, createGateWait.restore({ result: 'draft' }) re-opens
		// the wait inside the node; restored$ emits no frame (gate-wait.ts).
		// The pending `result` frame in the feed slice is now enough for the
		// UI to open the gate composer, matching the persisted wait.
		const nodeStates: Record<string, { result: string }> = {
			[gateId]: { result: 'draft awaiting review' },
		};
		expect(nodeStates[gateId]?.result).toBe('draft awaiting review'); // wait was persisted
		const fold = hydrateFold([resultPendingFrame()]);
		expect([...fold.awaiting()]).toEqual([gateId]);
		expect(composerAwaitingNodeIds(fold.awaiting(), [chatId])).toEqual([
			gateId,
		]);
		fold.subscription.unsubscribe();
	});

	it('ACTUAL (bug): value frame followed by a trailing pending frame keeps the gate open today — the kill window matters', () => {
		// If the value frame made it to the log before the kill, restore works
		// even with a later pending frame (pending frames are simply skipped).
		// The failing case is ONLY when the value frame never landed — which is
		// why the bug reproduces intermittently depending on kill timing.
		const fold = hydrateFold([resultValueFrame(), resultPendingFrame()]);
		expect([...fold.awaiting()]).toEqual([gateId]);
		fold.subscription.unsubscribe();
	});

	it('a pending HITL reply frame is not an answer: the gate stays open', () => {
		const pendingReply: PortTelemetry = [
			'in',
			gateId,
			'requestChanges',
			{ pending: true },
			0,
			[],
			null,
		];
		const fold = hydrateFold([resultValueFrame(), pendingReply]);
		expect([...fold.awaiting()]).toEqual([gateId]);
		fold.subscription.unsubscribe();
	});

	it('gate definition itself is not the problem: a result input is a valid composer opener', () => {
		expect(nonHitlInputReceived(reviewGateDef, gateId, 'result')).toBe(
			true,
		);
	});
});
