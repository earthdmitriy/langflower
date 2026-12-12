import { STEER_CONTROL_PORT_ID } from '../define-llm-node/steer-control.js';
import {
	gateHitlControlsForNode,
	hitlClosesOnOutput,
	type HitlDefinitionShape,
} from './hitl-controls.js';

/**
 * One-shot instruction carried in an agent's head only until `restore`.
 * Continue runs another turn from the saved history. Steer text is the
 * next user message. The head flush must not keep this key.
 */
export type InterruptedContinue =
	| { readonly kind: 'resume' }
	| {
			readonly kind: 'steer';
			readonly text: string;
			readonly files?: readonly unknown[];
	  };

export const INTERRUPTED_CONTINUE_KEY = 'interruptedContinue';

export type InterruptedContinuationNode = {
	readonly id: string;
	readonly stopsRun: boolean;
	readonly chatEntry: boolean;
	readonly inputsConfigs: HitlDefinitionShape['inputsConfigs'];
};

export type InterruptedContinuationEdge = {
	readonly fromNodeId: string;
	readonly toNodeId: string;
};

/** What an idle, unfinished session offers the person. */
export type InterruptedContinuation =
	| { readonly kind: 'none' }
	| { readonly kind: 'finished' }
	| { readonly kind: 'waiting'; readonly nodeId: string }
	| {
			readonly kind: 'handoff';
			readonly nodeId: string;
			readonly fromNodeId: string;
			readonly result: string;
	  }
	| { readonly kind: 'steer'; readonly nodeId: string };

const isRecord = (
	value: unknown,
): value is { readonly [key: string]: unknown } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isUnknownList = (value: unknown): value is readonly unknown[] =>
	Array.isArray(value);

const definitionOf = (
	node: InterruptedContinuationNode,
): HitlDefinitionShape => ({
	inputsConfigs: node.inputsConfigs,
});

const hasSteer = (node: InterruptedContinuationNode): boolean =>
	node.inputsConfigs.some((entry) => entry.portId === STEER_CONTROL_PORT_ID);

const isPersonGate = (node: InterruptedContinuationNode): boolean =>
	!node.chatEntry &&
	!hasSteer(node) &&
	!hitlClosesOnOutput(definitionOf(node)) &&
	gateHitlControlsForNode(node.id, definitionOf(node)).length > 0;

/**
 * A gate that also carries Steer (an agent) is not a person-gate.
 * `hasSteer` above excludes those. A Review Gate has no Steer port.
 */

const hitlPortIds = (node: InterruptedContinuationNode): ReadonlySet<string> =>
	new Set(
		node.inputsConfigs
			.filter((entry) => entry.hitl !== undefined)
			.map((entry) => String(entry.portId)),
	);

type FeedFrame = {
	readonly dir: 'in' | 'out' | 'done';
	readonly nodeId: string;
	readonly portId: string;
	readonly value: unknown;
	readonly hasValue: boolean;
	readonly pending: boolean;
	readonly streaming: boolean;
};

const framesOf = (events: readonly unknown[]): FeedFrame[] =>
	events.flatMap((event): FeedFrame[] => {
		if (!isUnknownList(event) || event.length === 0) {
			return [];
		}
		const dir = event[0];
		if (dir === 'done') {
			return [
				{
					dir: 'done',
					nodeId: '',
					portId: '',
					value: undefined,
					hasValue: false,
					pending: false,
					streaming: false,
				},
			];
		}
		if (dir !== 'in' && dir !== 'out') {
			return [];
		}
		const response = event[3];
		const hasValue = isRecord(response) && 'value' in response;
		const pending = isRecord(response) && 'pending' in response;
		const feed = event[6];
		return [
			{
				dir,
				nodeId: typeof event[1] === 'string' ? event[1] : '',
				portId: typeof event[2] === 'string' ? event[2] : '',
				value: hasValue ? response['value'] : undefined,
				hasValue,
				pending,
				streaming: isRecord(feed) && feed['streaming'] === true,
			},
		];
	});

const reachedFinish = (
	nodes: readonly InterruptedContinuationNode[],
	frames: readonly FeedFrame[],
): boolean => {
	if (frames.some((frame) => frame.dir === 'done')) {
		return true;
	}
	const finishIds = new Set(
		nodes.filter((node) => node.stopsRun).map((node) => node.id),
	);
	return frames.some(
		(frame) =>
			frame.dir === 'out' &&
			frame.hasValue &&
			!frame.streaming &&
			finishIds.has(frame.nodeId),
	);
};

const isWaiting = (
	frames: readonly FeedFrame[],
	node: InterruptedContinuationNode,
): boolean => {
	const hitlPorts = hitlPortIds(node);
	const latest = [...frames]
		.reverse()
		.find(
			(frame) =>
				frame.dir === 'in' &&
				frame.nodeId === node.id &&
				(frame.hasValue ||
					(frame.pending && !hitlPorts.has(frame.portId))),
		);
	return latest !== undefined && !hitlPorts.has(latest.portId);
};

const resultText = (value: unknown): string => {
	if (typeof value === 'string') {
		return value;
	}
	if (
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		typeof value === 'bigint'
	) {
		return String(value);
	}
	if (isRecord(value) && typeof value['text'] === 'string') {
		return value['text'];
	}
	return '';
};

const lastOutput = (frames: readonly FeedFrame[], nodeId: string): string => {
	let text = '';
	for (const frame of frames) {
		if (
			frame.dir === 'out' &&
			frame.nodeId === nodeId &&
			frame.hasValue &&
			!frame.streaming
		) {
			const next = resultText(frame.value);
			if (next.trim().length > 0) {
				text = next;
			}
		}
	}
	return text;
};

const nearestGate = (
	nodes: ReadonlyMap<string, InterruptedContinuationNode>,
	edges: readonly InterruptedContinuationEdge[],
	fromNodeId: string,
): InterruptedContinuationNode | undefined => {
	const outgoing = new Map<string, string[]>();
	for (const edge of edges) {
		const list = outgoing.get(edge.fromNodeId) ?? [];
		list.push(edge.toNodeId);
		outgoing.set(edge.fromNodeId, list);
	}
	const seen = new Set<string>([fromNodeId]);
	const queue = [...(outgoing.get(fromNodeId) ?? [])];
	while (queue.length > 0) {
		const nodeId = queue.shift();
		if (nodeId === undefined || seen.has(nodeId)) {
			continue;
		}
		seen.add(nodeId);
		const node = nodes.get(nodeId);
		if (node !== undefined && isPersonGate(node)) {
			return node;
		}
		for (const next of outgoing.get(nodeId) ?? []) {
			if (!seen.has(next)) {
				queue.push(next);
			}
		}
	}
	return undefined;
};

/**
 * Decide how an idle session continues.
 * A Finish output or a `done` frame closes the offer. A gate the log
 * already shows waiting keeps that composer. Otherwise the nearest
 * person-gate downstream of the last Steer node receives the last
 * completed output, or that Steer node opens as if it had been paused.
 */
export const planInterruptedContinuation = (args: {
	readonly runnerIdle: boolean;
	readonly nodes: readonly InterruptedContinuationNode[];
	readonly edges: readonly InterruptedContinuationEdge[];
	readonly events: readonly unknown[];
}): InterruptedContinuation => {
	if (!args.runnerIdle) {
		return { kind: 'none' };
	}
	const frames = framesOf(args.events);
	if (frames.length === 0) {
		return { kind: 'none' };
	}
	if (reachedFinish(args.nodes, frames)) {
		return { kind: 'finished' };
	}

	const byId = new Map(args.nodes.map((node) => [node.id, node]));
	const waiting = [...args.nodes]
		.reverse()
		.find((node) => isPersonGate(node) && isWaiting(frames, node));
	if (waiting !== undefined) {
		return { kind: 'waiting', nodeId: waiting.id };
	}

	let agentId = '';
	for (const frame of frames) {
		const node = byId.get(frame.nodeId);
		if (node !== undefined && hasSteer(node)) {
			agentId = node.id;
		}
	}
	if (agentId.length === 0) {
		return { kind: 'none' };
	}

	const gate = nearestGate(byId, args.edges, agentId);
	const result = lastOutput(frames, agentId);
	if (gate !== undefined && result.length > 0) {
		return {
			kind: 'handoff',
			nodeId: gate.id,
			fromNodeId: agentId,
			result,
		};
	}
	return { kind: 'steer', nodeId: agentId };
};

const messageRole = (value: unknown): string | undefined =>
	isRecord(value) && typeof value['role'] === 'string'
		? value['role']
		: undefined;

/**
 * Drop a trailing assistant tool call that never received its results.
 * A finished round stays. The same array is returned when nothing changes.
 */
export const dropUnfinishedToolCalls = (
	history: readonly unknown[],
): readonly unknown[] => {
	let lastAssistant = -1;
	for (let index = history.length - 1; index >= 0; index -= 1) {
		if (messageRole(history[index]) === 'assistant') {
			lastAssistant = index;
			break;
		}
	}
	if (lastAssistant < 0) {
		return history;
	}
	const message = history[lastAssistant];
	const calls =
		isRecord(message) && Array.isArray(message['tool_calls'])
			? message['tool_calls']
			: [];
	if (calls.length === 0) {
		return history;
	}
	const ids = calls.flatMap((call) =>
		isRecord(call) && typeof call['id'] === 'string' ? [call['id']] : [],
	);
	const answered = new Set(
		history.slice(lastAssistant + 1).flatMap((later) => {
			if (messageRole(later) !== 'tool' || !isRecord(later)) {
				return [];
			}
			return typeof later['tool_call_id'] === 'string'
				? [later['tool_call_id']]
				: [];
		}),
	);
	const open = ids.length === 0 || ids.some((id) => !answered.has(id));
	return open ? history.slice(0, lastAssistant) : history;
};

export const readInterruptedContinue = (
	value: unknown,
): InterruptedContinue | undefined => {
	if (!isRecord(value)) {
		return undefined;
	}
	const raw = value[INTERRUPTED_CONTINUE_KEY];
	if (!isRecord(raw)) {
		return undefined;
	}
	if (raw['kind'] === 'resume') {
		return { kind: 'resume' };
	}
	if (raw['kind'] === 'steer' && typeof raw['text'] === 'string') {
		const files = Array.isArray(raw['files']) ? raw['files'] : undefined;
		return files !== undefined && files.length > 0
			? { kind: 'steer', text: raw['text'], files }
			: { kind: 'steer', text: raw['text'] };
	}
	return undefined;
};
