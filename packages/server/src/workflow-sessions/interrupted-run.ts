import type { NodeStateJson } from '@langflower/node-sdk';
import {
	INTERRUPTED_CONTINUE_KEY,
	dropUnfinishedToolCalls,
	planInterruptedContinuation,
	type InterruptedContinuation,
	type InterruptedContinue,
	type ReactiveNodeDefinition,
} from '@langflower/node-sdk';
import type {
	RunId,
	RuntimeRunnerEvent,
	RuntimeSeedPortValue,
} from '@langflower/runtime';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import { silentChatEntrySeeds } from './parked-recovery.js';

type ResolveDefinition = (
	node: Pick<WorkflowNodePersisted, 'type' | 'params'>,
) => ReactiveNodeDefinition | undefined;

const isNodeState = (
	value: unknown,
): value is { readonly [key: string]: NodeStateJson } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isRecord = (
	value: unknown,
): value is { readonly [key: string]: unknown } =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The continuation an idle bound session would offer, from its graph and
 * restored log. `none` while a run is live.
 */
const sessionInterruptedContinuation = (
	session: LangflowerSession,
	resolveDefinition: ResolveDefinition,
): InterruptedContinuation => {
	const workflow = session.activeWorkflow;
	const feed = session.boundFeedSnapshot;
	if (
		session.binding.kind !== 'workflowSession' ||
		workflow === null ||
		feed === undefined ||
		feed === null
	) {
		return { kind: 'none' };
	}

	return planInterruptedContinuation({
		runnerIdle: session.runnerStatus !== 'running',
		nodes: workflow.graph.nodes.map((node) => {
			const definition = resolveDefinition(node);
			return {
				id: node.id,
				stopsRun: definition?.stopsRun === true,
				chatEntry: definition?.chatEntry === true,
				inputsConfigs: definition?.inputsConfigs ?? [],
			};
		}),
		edges: workflow.graph.edges.map((edge) => ({
			fromNodeId: edge.fromNodeId,
			toNodeId: edge.toNodeId,
		})),
		events: feed.events,
	});
};

const writeHead = (
	session: LangflowerSession,
	nodeId: string,
	next: { readonly [key: string]: NodeStateJson },
): void => {
	session.headNodeStates = {
		...session.headNodeStates,
		[nodeId]: next,
	};
};

const cleanHistory = (session: LangflowerSession, nodeId: string): void => {
	const current = session.headNodeStates[nodeId];
	if (!isNodeState(current) || !Array.isArray(current['history'])) {
		return;
	}
	const history = dropUnfinishedToolCalls(current['history']);
	if (history === current['history']) {
		return;
	}
	writeHead(session, nodeId, {
		...current,
		history: history as NodeStateJson,
	});
};

const continuationOf = (payload: unknown): InterruptedContinue | undefined => {
	if (!isRecord(payload)) {
		return undefined;
	}
	if (payload['kind'] === 'resume') {
		return { kind: 'resume' };
	}
	if (payload['kind'] === 'steer' && typeof payload['text'] === 'string') {
		const files = Array.isArray(payload['files'])
			? payload['files']
			: undefined;
		return files !== undefined && files.length > 0
			? { kind: 'steer', text: payload['text'], files }
			: { kind: 'steer', text: payload['text'] };
	}
	return undefined;
};

export type InterruptedResume = {
	readonly runId: RunId;
	readonly events: readonly RuntimeRunnerEvent[];
	readonly seeds: Readonly<Record<string, readonly RuntimeSeedPortValue[]>>;
	/** When set, the reply is delivered on this port after resume. */
	readonly deliver:
		| {
				readonly nodeId: string;
				readonly portId: string;
				readonly payload: unknown;
		  }
		| undefined;
};

/**
 * Prepare the head for one reply on an interrupted session and describe
 * the resume. `undefined` means this reply is not that continuation
 * (a parked gate, a new chat entry, a finished run).
 */
export const prepareInterruptedResume = (
	session: LangflowerSession,
	resolveDefinition: ResolveDefinition,
	hitl: {
		readonly nodeId: string;
		readonly portId: string;
		readonly payload: unknown;
	},
): InterruptedResume | undefined => {
	const plan = sessionInterruptedContinuation(session, resolveDefinition);
	const feed = session.boundFeedSnapshot;
	const workflow = session.activeWorkflow;
	if (feed === undefined || feed === null || workflow === null) {
		return undefined;
	}

	if (plan.kind === 'handoff' && hitl.nodeId === plan.nodeId) {
		cleanHistory(session, plan.fromNodeId);
		const current = session.headNodeStates[plan.nodeId];
		const base = isNodeState(current) ? current : {};
		writeHead(session, plan.nodeId, { ...base, result: plan.result });
		return {
			runId: feed.runId,
			events: feed.events,
			seeds: silentChatEntrySeeds(
				workflow,
				resolveDefinition,
				feed.events,
			),
			deliver: {
				nodeId: hitl.nodeId,
				portId: hitl.portId,
				payload: hitl.payload,
			},
		};
	}

	if (
		plan.kind === 'steer' &&
		hitl.nodeId === plan.nodeId &&
		hitl.portId === 'steerControl'
	) {
		const action = continuationOf(hitl.payload);
		if (action === undefined) {
			return undefined;
		}
		cleanHistory(session, plan.nodeId);
		const current = session.headNodeStates[plan.nodeId];
		const base = isNodeState(current) ? current : {};
		const stored: NodeStateJson =
			action.kind === 'resume'
				? { kind: 'resume' }
				: action.files === undefined
					? { kind: 'steer', text: action.text }
					: {
							kind: 'steer',
							text: action.text,
							files: [...action.files] as NodeStateJson[],
						};
		writeHead(session, plan.nodeId, {
			...base,
			[INTERRUPTED_CONTINUE_KEY]: stored,
		});
		return {
			runId: feed.runId,
			events: feed.events,
			seeds: silentChatEntrySeeds(
				workflow,
				resolveDefinition,
				feed.events,
			),
			deliver: undefined,
		};
	}

	return undefined;
};

/**
 * Drop the one-shot continue flag after `restore` has read it, so a
 * later head flush does not start the turn again on the next open.
 */
export const stripInterruptedContinue = (
	session: LangflowerSession,
	nodeId: string,
): void => {
	const current = session.headNodeStates[nodeId];
	if (!isNodeState(current) || !(INTERRUPTED_CONTINUE_KEY in current)) {
		return;
	}
	const { [INTERRUPTED_CONTINUE_KEY]: _dropped, ...rest } = current;
	writeHead(session, nodeId, rest);
};
