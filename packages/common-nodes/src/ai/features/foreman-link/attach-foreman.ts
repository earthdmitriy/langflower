import {
	isForemanHandle,
	type AgentActivityEvent,
	type ForemanControl,
	type ForemanHandle,
} from '@langflower/node-sdk/llm';
import {
	concatMap,
	defer,
	EMPTY,
	from,
	merge,
	share,
	type Observable,
} from 'rxjs';
import type { ForemanIdentity } from '../llm-loop/run-llm-loop.js';
import { activityEventsOf, numberActivity } from './agent-activity.js';

export const foremanIdentityOf = (
	value: unknown,
): ForemanIdentity | undefined =>
	isForemanHandle(value)
		? { nodeId: value.foremanNodeId, title: value.title }
		: undefined;

/**
 * This agent's briefing for its Foreman: the system prompt and the opening
 * prompt of the session.
 */
export const briefingEvents = (context: {
	readonly effectiveSystemPrompt: string;
	readonly prompt: string;
}): readonly AgentActivityEvent[] => [
	{ kind: 'session', systemPrompt: context.effectiveSystemPrompt },
	...(context.prompt.trim().length > 0
		? [
				{
					kind: 'input' as const,
					source: 'userPrompt' as const,
					text: context.prompt,
				},
			]
		: []),
];

/** Read the `foreman` input of one run: the Foreman's commands, or none. */
export type ForemanAttachments = (
	value: unknown,
	ec: { readonly nodeId: string; readonly nodeTitle?: string },
) => Observable<ForemanControl>;

/**
 * Attach this agent to each Foreman handle it is wired to, once per handle.
 *
 * A Foreman builds a new handle every run, so a node reused across runs
 * attaches again on the next Start; within a run the same handle maps to
 * the same attachment, however often the context is rebuilt. The
 * attachment happens when the loop first listens for control and stays
 * (`resetOnRefCountZero: false`): the loop listens only around provider
 * calls and waits, and must not re-attach each time. The briefing comes
 * from the context stream, which replays its latest value, so a late
 * attachment still gets it. `chunks$` is this node's cycle, read lazily.
 */
export const createForemanAttachments = (args: {
	readonly briefing$: Observable<readonly AgentActivityEvent[]>;
	readonly chunks$: Observable<{ readonly kind: string }>;
}): ForemanAttachments => {
	const byHandle = new WeakMap<ForemanHandle, Observable<ForemanControl>>();

	return (value, ec) => {
		if (!isForemanHandle(value)) {
			return EMPTY;
		}

		const known = byHandle.get(value);
		if (known !== undefined) {
			return known;
		}

		const control$ = defer(() =>
			value.attach({
				nodeId: ec.nodeId,
				title: ec.nodeTitle ?? ec.nodeId,
				activity$: merge(
					args.briefing$.pipe(concatMap((events) => from(events))),
					args.chunks$.pipe(
						concatMap((chunk) => from(activityEventsOf(chunk))),
					),
				).pipe(numberActivity()),
			}),
		).pipe(share({ resetOnRefCountZero: false }));
		byHandle.set(value, control$);
		return control$;
	};
};
