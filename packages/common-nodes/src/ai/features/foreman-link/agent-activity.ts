import type {
	AgentActivity,
	AgentActivityEvent,
} from '@langflower/node-sdk/llm';
import { scan, type OperatorFunction } from 'rxjs';
import type {
	SharedLlmLoopChunk,
	ToolLogChunk,
} from '../llm-loop/run-llm-loop.js';

type AgentActivityChunk = Extract<
	SharedLlmLoopChunk,
	{ readonly kind: 'agentActivity' }
>;

/** Cycle chunks are wider unions; every member is tagged by `kind`. */
const isAgentActivityChunk = (chunk: {
	readonly kind: string;
}): chunk is AgentActivityChunk => chunk.kind === 'agentActivity';

const isToolLogChunk = (chunk: {
	readonly kind: string;
}): chunk is ToolLogChunk => chunk.kind === 'toolLog';

/**
 * Chunks that deliver a turn's outcome: an agent's `response`, a reviewer's
 * `accept` / `feedback`. They are the last chunk of the turn, so they also
 * tell the Foreman that the agent is idle.
 */
const TURN_OUTCOME_KINDS: readonly string[] = [
	'response',
	'accept',
	'feedback',
];

/** A tool line becomes a tool event only when it carries call facts. */
const toolEventOf = (chunk: ToolLogChunk): AgentActivityEvent | undefined =>
	chunk.callId === undefined ||
	chunk.status === undefined ||
	chunk.call === undefined
		? undefined
		: {
				kind: 'tool',
				callId: chunk.callId,
				name: chunk.call.name,
				status: chunk.status,
				...(chunk.call.args !== undefined
					? { args: chunk.call.args }
					: {}),
				...(chunk.call.chars !== undefined
					? { chars: chunk.call.chars }
					: {}),
				...(chunk.call.failed !== undefined
					? { failed: chunk.call.failed }
					: {}),
			};

/**
 * Activity events carried by one agent cycle chunk: the loop's own
 * `agentActivity` chunks, tool lines with call facts, and the turn's outcome
 * (idle). Every other chunk carries none.
 */
export const activityEventsOf = (chunk: {
	readonly kind: string;
}): readonly AgentActivityEvent[] => {
	if (isAgentActivityChunk(chunk)) {
		return [chunk.event];
	}

	if (isToolLogChunk(chunk)) {
		const event = toolEventOf(chunk);
		return event === undefined ? [] : [event];
	}

	return TURN_OUTCOME_KINDS.includes(chunk.kind)
		? [{ kind: 'status', phase: 'idle' }]
		: [];
};

/** Number events in order; one numbering per subscription to the stream. */
export const numberActivity = (): OperatorFunction<
	AgentActivityEvent,
	AgentActivity
> =>
	scan<AgentActivityEvent, AgentActivity, undefined>(
		(previous, event) => ({ ...event, seq: (previous?.seq ?? 0) + 1 }),
		undefined,
	);

/** Chunk an agent cycle emits to report one activity event. */
export const activityChunk = (
	event: AgentActivityEvent,
): AgentActivityChunk => ({
	kind: 'agentActivity',
	event,
});
