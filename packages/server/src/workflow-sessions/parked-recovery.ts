import type { ReactiveNodeDefinition } from '@langflower/node-sdk';
import {
	isPortTelemetry,
	type RunId,
	type RuntimeRunnerEvent,
	type RuntimeSeedPortValue,
} from '@langflower/runtime';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerSession } from '../session/langflower-session.js';

type ResolveDefinition = (
	node: Pick<WorkflowNodePersisted, 'type' | 'params'>,
) => ReactiveNodeDefinition | undefined;

/**
 * What a recovered run keeps and seeds: the run id and work log to continue,
 * and the seeds that give the agents behind each chat entry their context.
 */
export type ParkedRecovery = {
	readonly runId: RunId;
	readonly events: readonly RuntimeRunnerEvent[];
	readonly seeds: Readonly<Record<string, readonly RuntimeSeedPortValue[]>>;
};

type InputFrame = {
	readonly nodeId: string;
	readonly portId: string;
	readonly value: unknown;
	/**
	 * True when the frame carried a resolved value. False when only a
	 * `pending` frame was flushed before the process died — the wire was
	 * live but the value never landed in the log.
	 */
	readonly hasValue: boolean;
};

/**
 * The `in` frames of the work log, newest first.
 * Includes `pending` frames: a gate whose latest input is a pending `result`
 * (process killed before the value flushed) is still waiting, and the UI
 * reads the log the same way. Seeds below still require a resolved value.
 */
const inputFrames = (events: readonly RuntimeRunnerEvent[]): InputFrame[] =>
	events
		.flatMap((event): InputFrame[] => {
			if (
				!isPortTelemetry(event) ||
				event[0] !== 'in' ||
				typeof event[2] !== 'string'
			) {
				return [];
			}
			const response = event[3];
			const hasValue = 'value' in response;
			const hasPending = 'pending' in response;
			if (!hasValue && !hasPending) {
				return [];
			}
			return [
				{
					nodeId: String(event[1]),
					portId: event[2],
					value: hasValue
						? (response as { readonly value: unknown }).value
						: undefined,
					hasValue,
				},
			];
		})
		.reverse();

/**
 * Whether the work log shows `nodeId` waiting on a person: it received an
 * input on a non-HITL port with no HITL reply after it. This is the same
 * reading the composer uses to show a restored gate.
 */
const isWaiting = (
	frames: readonly InputFrame[],
	nodeId: string,
	definition: ReactiveNodeDefinition,
): boolean => {
	const hitlPorts = new Set(
		definition.inputsConfigs
			.filter((config) => config.hitl !== undefined)
			.map((config) => String(config.portId)),
	);
	// A pending frame on a HITL port is not a delivered reply — skip it.
	// A pending frame on a wired port still means the gate is waiting.
	const latest = frames.find(
		(frame) =>
			frame.nodeId === nodeId &&
			(frame.hasValue || !hitlPorts.has(frame.portId)),
	);
	return latest !== undefined && !hitlPorts.has(latest.portId);
};

/**
 * Plan the recovery of a gate that the restored session still shows as
 * waiting. `undefined` means this reply is not for a waiting gate (a chat
 * entry, a node the log does not show waiting, or no restored work log), and
 * the caller starts a run the ordinary way.
 *
 * The run continues under its stored run id with the restored log, so the
 * log grows instead of being replaced. The nodes restore themselves from the
 * session head: a gate re-opens its own wait, an agent that saved this run id
 * waits for the next turn. Each chat entry is seeded silently with the last
 * message it received in this run, which gives the agents behind it their
 * context without a second user bubble.
 */
export const planParkedRecovery = (
	session: LangflowerSession,
	resolveDefinition: ResolveDefinition,
	nodeId: string,
): ParkedRecovery | undefined => {
	const feed = session.boundFeedSnapshot;
	const workflow = session.activeWorkflow;

	if (
		session.binding.kind !== 'workflowSession' ||
		feed === undefined ||
		feed === null ||
		workflow === null
	) {
		return undefined;
	}

	const target = workflow.graph.nodes.find((node) => node.id === nodeId);
	const targetDefinition =
		target === undefined ? undefined : resolveDefinition(target);
	const frames = inputFrames(feed.events);

	if (
		targetDefinition === undefined ||
		targetDefinition.chatEntry === true ||
		!isWaiting(frames, nodeId, targetDefinition)
	) {
		return undefined;
	}

	const seeds = Object.fromEntries(
		workflow.graph.nodes.flatMap((node) => {
			const input = resolveDefinition(node)?.inputsConfigs.find(
				(config) =>
					config.hitl?.kind === 'textarea' &&
					config.hitl.role === 'chat-start',
			);
			const message =
				typeof input?.portId === 'string'
					? frames.find(
							(frame) =>
								frame.hasValue &&
								frame.nodeId === node.id &&
								frame.portId === input.portId,
						)?.value
					: undefined;
			return typeof input?.portId === 'string' && message !== undefined
				? [
						[
							node.id,
							[
								{
									portId: input.portId,
									slotIndex: 0,
									value: message,
									silent: true,
								},
							],
						] as const,
					]
				: [];
		}),
	);

	return { runId: feed.runId, events: feed.events, seeds };
};
