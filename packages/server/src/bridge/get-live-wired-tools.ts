import { flattenToolHandles } from '@langflower/common-nodes/tools/collect-agent-tool-handles';
import type { ToolHandle } from '@langflower/node-sdk';
import type { RuntimeNode } from '@langflower/runtime';
import type { Observable } from 'rxjs';
import type { LangflowerSession } from '../session/langflower-session.js';

const resolveToolsOutput = (
	outputs: RuntimeNode['outputs'],
	portId: string,
): { readonly value$: Observable<unknown> } | undefined => {
	const direct = outputs[portId];
	if (direct !== undefined) {
		return direct;
	}

	return Object.values(outputs).find((port) => port.meta.portId === portId);
};

/**
 * One-shot subscribe to activate a freshly swapped instance without
 * connecting into the LLM `tools` input.
 */
const peekPortValue = (port: {
	readonly value$: Observable<unknown>;
}): unknown => {
	let peeked: unknown;
	const sub = port.value$.subscribe((value) => {
		peeked = value;
	});
	sub.unsubscribe();
	return peeked;
};

/**
 * Activate current editor `tools` / `subagent-registration` outputs
 * (including post-swap instances) so a later inbound peek in
 * {@link getLiveWiredTools} sees live handles.
 */
export const refreshLiveWiredToolPacks = (session: LangflowerSession): void => {
	for (const node of session.runtime.editor.getNodes()) {
		for (const portId of ['tools', 'subagent-registration'] as const) {
			const port = resolveToolsOutput(node.outputs, portId);
			if (port !== undefined) {
				peekPortValue(port);
			}
		}
	}
};

/** Tools a canvas node offers right now on one of its outputs. */
export const readToolPack = (
	session: LangflowerSession,
	nodeId: RuntimeNode['nodeId'],
	portId: string,
): unknown => {
	const source = session.runtime.editor.getNode(nodeId);
	const port =
		source === false
			? undefined
			: resolveToolsOutput(source.outputs, portId);

	return port === undefined ? undefined : peekPortValue(port);
};

/**
 * Walk inbound `tools` edges on **current** editor instances (post-swap).
 * Does not emit on the LLM tools port (ADR-016 session must not reset).
 *
 * `lastPacks` (edge id → pack) belongs to one run. An edge whose source cannot
 * be read now, such as a hot-swapped node whose inputs are not wired, keeps the
 * tools it had, so "missing here" means "disconnected".
 */
export const getLiveWiredTools = (
	session: LangflowerSession,
	agentNodeId: string,
	lastPacks: Map<string, unknown>,
): readonly ToolHandle[] => {
	const editor = session.runtime.editor;
	const inbound = editor
		.getEdges()
		.filter(
			(edge) =>
				String(edge.toNodeId) === agentNodeId &&
				edge.toPort[0] === 'tools',
		);

	const packs = inbound.map(
		(edge) =>
			readToolPack(session, edge.fromNodeId, edge.fromPort[0]) ??
			lastPacks.get(edge.edgeId),
	);
	inbound.forEach((edge, index) => {
		lastPacks.set(edge.edgeId, packs[index]);
	});

	return flattenToolHandles(packs);
};
