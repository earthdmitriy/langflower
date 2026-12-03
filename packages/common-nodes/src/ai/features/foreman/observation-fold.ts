import type {
	AgentActivity,
	AgentActivityEvent,
	ForemanControl,
	ToolLogStatus,
} from '@langflower/node-sdk/llm';
import { verdictReminder } from './foreman-prompts.js';
import { renderObservation } from './render-observation.js';

type AgentPhase = Extract<AgentActivityEvent, { kind: 'status' }>['phase'];

export type TrackedCall = {
	readonly callId: string;
	readonly name: string;
	readonly status: ToolLogStatus;
	readonly args?: string;
	readonly chars?: number;
	/** Why it did not succeed. */
	readonly failed?: string;
	/** Reported in an earlier observation and unchanged since. */
	readonly seen: boolean;
};

export type TurnInput = {
	readonly source: 'userPrompt' | 'feedback' | 'steer';
	readonly text: string;
};

/**
 * This Foreman's hold on a target: it asked for a pause (`pausing`), the
 * pause took (`paused`), it holds an answer (`holding`), or the operator
 * continued the target first (`superseded`).
 */
type ForemanHold = 'none' | 'pausing' | 'paused' | 'holding' | 'superseded';

export type TargetView = {
	readonly nodeId: string;
	readonly title: string;
	readonly lastSeq: number;
	readonly status: AgentPhase;
	readonly pausedBy?: string;
	readonly systemPrompt?: string;
	readonly prompt?: string;
	/** Briefing (system and initial prompt) already sent. */
	readonly briefed: boolean;
	readonly newInputs: readonly TurnInput[];
	readonly calls: readonly TrackedCall[];
	readonly heldAnswer?: string;
	readonly answerShown: boolean;
	readonly reminded: boolean;
	readonly hold: ForemanHold;
	readonly news: boolean;
};

export type ObservationLimits = {
	readonly maxArgChars: number;
	readonly maxResponseChars: number;
};

export type ObservationState = {
	readonly foremanNodeId: string;
	readonly limits: ObservationLimits;
	readonly targets: readonly TargetView[];
	/** The Foreman is working on a turn; ticks wait. */
	readonly busy: boolean;
	/** Set only on the step that sends an observation turn. */
	readonly outbox?: string;
};

export type ObservationAction =
	| {
			readonly kind: 'attached';
			readonly nodeId: string;
			readonly title: string;
	  }
	| {
			readonly kind: 'activity';
			readonly nodeId: string;
			readonly activity: AgentActivity;
	  }
	| { readonly kind: 'tick' }
	| { readonly kind: 'turnEnded' }
	| {
			readonly kind: 'commandSent';
			readonly nodeId: string;
			readonly command: ForemanControl['kind'];
	  };

export const initialObservationState = (
	foremanNodeId: string,
	limits: ObservationLimits,
): ObservationState => ({
	foremanNodeId,
	limits,
	targets: [],
	busy: false,
});

const newTarget = (nodeId: string, title: string): TargetView => ({
	nodeId,
	title,
	lastSeq: 0,
	status: 'idle',
	briefed: false,
	newInputs: [],
	calls: [],
	answerShown: false,
	reminded: false,
	hold: 'none',
	news: false,
});

const upsertCall = (
	calls: readonly TrackedCall[],
	event: Extract<AgentActivityEvent, { kind: 'tool' }>,
): readonly TrackedCall[] => {
	const call: TrackedCall = {
		callId: event.callId,
		name: event.name,
		status: event.status,
		...(event.args !== undefined ? { args: event.args } : {}),
		...(event.chars !== undefined ? { chars: event.chars } : {}),
		...(event.failed !== undefined ? { failed: event.failed } : {}),
		seen: false,
	};
	const index = calls.findIndex((known) => known.callId === event.callId);
	if (index === -1) {
		return [...calls, call];
	}

	const known = calls[index]!;
	const merged: TrackedCall = {
		...call,
		...(call.args === undefined && known.args !== undefined
			? { args: known.args }
			: {}),
	};
	return calls.map((existing, at) => (at === index ? merged : existing));
};

const holdAfterStatus = (
	hold: ForemanHold,
	phase: AgentPhase,
	pausedByMe: boolean,
): ForemanHold => {
	if (pausedByMe && phase === 'paused') {
		return 'paused';
	}
	if (pausedByMe && phase === 'awaiting-accept') {
		return 'holding';
	}
	if (
		(phase === 'working' || phase === 'idle') &&
		(hold === 'paused' || hold === 'holding')
	) {
		return 'superseded';
	}
	return hold;
};

/** One activity event on one target; events already seen are dropped. */
const applyActivity = (
	target: TargetView,
	activity: AgentActivity,
	foremanNodeId: string,
): TargetView => {
	if (activity.seq <= target.lastSeq) {
		return target;
	}

	const base: TargetView = { ...target, lastSeq: activity.seq };
	switch (activity.kind) {
		case 'session':
			return { ...base, systemPrompt: activity.systemPrompt, news: true };
		case 'input': {
			if (
				activity.source === 'userPrompt' &&
				!base.briefed &&
				base.prompt === undefined
			) {
				return { ...base, prompt: activity.text, news: true };
			}
			const input: TurnInput = {
				source: activity.source,
				text: activity.text,
			};
			// A steer continues the turn; any other input starts a new one.
			return activity.source === 'steer'
				? { ...base, newInputs: [...base.newInputs, input], news: true }
				: {
						...base,
						newInputs: [...base.newInputs, input],
						calls: [],
						answerShown: false,
						reminded: false,
						news: true,
					};
		}
		case 'tool':
			return {
				...base,
				calls: upsertCall(base.calls, activity),
				news: true,
			};
		case 'response':
			return {
				...base,
				heldAnswer: activity.text,
				answerShown: false,
				reminded: false,
				news: true,
			};
		case 'status': {
			const pausedByMe = activity.pausedBy === foremanNodeId;
			const { pausedBy: _previous, heldAnswer, ...rest } = base;
			const keepAnswer = activity.phase === 'awaiting-accept';
			return {
				...rest,
				status: activity.phase,
				...(activity.pausedBy !== undefined
					? { pausedBy: activity.pausedBy }
					: {}),
				...(keepAnswer && heldAnswer !== undefined
					? { heldAnswer }
					: {}),
				hold: holdAfterStatus(base.hold, activity.phase, pausedByMe),
				// Working and idle are the normal states; a pause or a held
				// answer is news. Idle alone must not cost a model turn.
				news:
					base.news ||
					activity.phase === 'paused' ||
					activity.phase === 'awaiting-accept',
			};
		}
	}
};

const holdAfterCommand = (
	hold: ForemanHold,
	command: ForemanControl['kind'],
): ForemanHold => (command === 'pause' ? 'pausing' : 'none');

const needsObservation = (target: TargetView): boolean =>
	target.news || (target.heldAnswer !== undefined && !target.answerShown);

const markObserved = (target: TargetView): TargetView =>
	needsObservation(target)
		? {
				...target,
				news: false,
				briefed:
					target.briefed ||
					target.systemPrompt !== undefined ||
					target.prompt !== undefined,
				newInputs: [],
				calls: target.calls.map((call) => ({ ...call, seen: true })),
				answerShown: target.heldAnswer !== undefined,
			}
		: target;

/** Send one observation turn covering every target with news. */
const sendObservation = (state: ObservationState): ObservationState => {
	const due = state.targets.filter(needsObservation);
	if (due.length === 0) {
		return state;
	}

	return {
		...state,
		busy: true,
		outbox: renderObservation(due, state.foremanNodeId, state.limits),
		targets: state.targets.map(markObserved),
	};
};

/** Held answers the Foreman saw but has not decided on. */
const sendVerdictReminder = (state: ObservationState): ObservationState => {
	const pending = state.targets.filter(
		(target) =>
			target.hold === 'holding' &&
			target.heldAnswer !== undefined &&
			target.answerShown &&
			!target.reminded,
	);
	if (pending.length === 0) {
		return state;
	}

	return {
		...state,
		busy: true,
		outbox: verdictReminder(pending.map((target) => target.title)),
		targets: state.targets.map((target) =>
			pending.includes(target) ? { ...target, reminded: true } : target,
		),
	};
};

const hasUnshownAnswer = (state: ObservationState): boolean =>
	state.targets.some(
		(target) => target.heldAnswer !== undefined && !target.answerShown,
	);

const updateTarget = (
	state: ObservationState,
	nodeId: string,
	update: (target: TargetView) => TargetView,
): ObservationState => ({
	...state,
	targets: state.targets.map((target) =>
		target.nodeId === nodeId ? update(target) : target,
	),
});

/**
 * The Foreman's observation fold (foreman epic, Observation fold). Ticks
 * send news when the Foreman is idle and coalesce while it is busy; a held
 * answer is sent at once, or right after the busy turn, and never dropped.
 */
export const reduceObservation = (
	previous: ObservationState,
	action: ObservationAction,
): ObservationState => {
	const state: ObservationState = {
		foremanNodeId: previous.foremanNodeId,
		limits: previous.limits,
		targets: previous.targets,
		busy: previous.busy,
	};

	switch (action.kind) {
		case 'attached': {
			const known = state.targets.some(
				(target) => target.nodeId === action.nodeId,
			);
			// A re-attach numbers its activity from 1 again.
			return known
				? updateTarget(state, action.nodeId, (target) => ({
						...target,
						title: action.title,
						lastSeq: 0,
					}))
				: {
						...state,
						targets: [
							...state.targets,
							newTarget(action.nodeId, action.title),
						],
					};
		}
		case 'activity': {
			const next = updateTarget(state, action.nodeId, (target) =>
				applyActivity(target, action.activity, state.foremanNodeId),
			);
			return !next.busy && hasUnshownAnswer(next)
				? sendObservation(next)
				: next;
		}
		case 'tick':
			return state.busy ? state : sendObservation(state);
		case 'turnEnded': {
			const idle: ObservationState = { ...state, busy: false };
			return hasUnshownAnswer(idle)
				? sendObservation(idle)
				: sendVerdictReminder(idle);
		}
		case 'commandSent':
			return updateTarget(state, action.nodeId, (target) => ({
				...target,
				hold: holdAfterCommand(target.hold, action.command),
			}));
	}
};
