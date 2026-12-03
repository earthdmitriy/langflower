import type { Observable } from 'rxjs';
import {
	isSteerControlPayload,
	type SteerControlPayload,
} from './steer-control.js';
import type { ToolLogStatus } from './default-llm-ports.js';

/**
 * Foreman relation (epic `docs/_work/TODO/EPICS/foreman.md`). A Foreman node
 * emits one {@link ForemanHandle} on its `foreman` output; every agent it is
 * wired to calls {@link ForemanHandle.attach} with its activity and merges
 * the returned control stream into its own steer stream.
 */

/** Agent inventory input that receives the handle. */
export const FOREMAN_PORT_ID = 'foreman' as const;

export const FOREMAN_HANDLE_WIRE_TYPE = 'foreman-handle';

/** What a watched agent tells its Foreman, in order. */
export type AgentActivityEvent =
	| { readonly kind: 'session'; readonly systemPrompt: string }
	| {
			readonly kind: 'input';
			readonly source: 'userPrompt' | 'feedback' | 'steer';
			readonly text: string;
	  }
	| {
			readonly kind: 'tool';
			readonly callId: string;
			readonly name: string;
			readonly status: ToolLogStatus;
			/** Complete arguments; absent while generating. */
			readonly args?: string;
			/** Argument size so far while generating. */
			readonly chars?: number;
			/** Why a finished call did not succeed: `error`, `exit 1`, `not run`. */
			readonly failed?: string;
	  }
	/** A final answer the agent holds until it is accepted. */
	| { readonly kind: 'response'; readonly text: string }
	| {
			readonly kind: 'status';
			readonly phase: 'working' | 'paused' | 'awaiting-accept' | 'idle';
			/** Foreman node id when the Foreman paused or holds the agent. */
			readonly pausedBy?: string;
	  };

/** `seq` increases per agent; a reader drops a `seq` it has seen. */
export type AgentActivity = { readonly seq: number } & AgentActivityEvent;

/** Release a held answer. */
export type ForemanAccept = { readonly kind: 'accept' };

/** A Foreman's command to one agent. `by` is the Foreman node id. */
export type ForemanControl = (SteerControlPayload | ForemanAccept) & {
	readonly by: string;
};

/** What an agent's loop listens to: operator payloads and Foreman commands. */
export type AgentControlPayload = SteerControlPayload | ForemanControl;

export type ForemanTarget = {
	readonly nodeId: string;
	readonly title: string;
	readonly activity$: Observable<AgentActivity>;
};

export type ForemanHandle = {
	readonly foremanNodeId: string;
	readonly title: string;
	/**
	 * Register one watched agent. Called once per agent run; a second call
	 * for the same `nodeId` replaces the first. The returned stream carries
	 * only commands for this agent and does not replay old ones.
	 */
	readonly attach: (target: ForemanTarget) => Observable<ForemanControl>;
};

/** Port value of an agent's `foreman` input; `false` when nothing is wired. */
export type ForemanPortValue = ForemanHandle | false;

export const isForemanHandle = (value: unknown): value is ForemanHandle => {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const record = value as Record<string, unknown>;
	return (
		typeof record['foremanNodeId'] === 'string' &&
		typeof record['title'] === 'string' &&
		typeof record['attach'] === 'function'
	);
};

export const isForemanControl = (value: unknown): value is ForemanControl => {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const record = value as Record<string, unknown>;
	if (typeof record['by'] !== 'string') {
		return false;
	}

	return record['kind'] === 'accept' || isSteerControlPayload(value);
};

/** Foreman node id of a control payload, or `undefined` for the operator. */
export const controlIssuer = (
	payload: AgentControlPayload,
): string | undefined => ('by' in payload ? payload.by : undefined);
