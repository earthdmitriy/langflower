import type { RunId } from '@langflower/runtime';
import type { FeedEventFromSource, PortStreamItem } from '../types';
import { isClosesPreviousVisit, isVisitBoundaryClose } from '../types';
import { isToolLogEntry } from '@langflower/node-sdk/llm';
import {
	foldPortStream,
	isGrowingPresentation,
	toolInteractionId,
} from './fold-port-stream';

type NodeVisitKey = {
	readonly runId: RunId;
	readonly nodeId: string;
	readonly visitId: string;
	readonly isClosed: boolean;
};

/** Chronological port segment within a visit (same portId may re-enter). */
type PortSegmentKey = {
	readonly segmentId: string;
	readonly portId: string;
};

export type FeedProjection = {
	readonly visits: readonly NodeVisitKey[];
	readonly openVisits: ReadonlyMap<string, NodeVisitKey>;
	readonly portsByVisit: ReadonlyMap<string, readonly PortSegmentKey[]>;
	readonly itemsByPort: ReadonlyMap<string, readonly PortStreamItem[]>;
	/** Draft segments whose final text landed in a later visit. */
	readonly supersededDrafts: ReadonlySet<string>;
	readonly nextSeq: number;
};

export const emptyFeedProjection = (): FeedProjection => ({
	visits: [],
	openVisits: new Map(),
	portsByVisit: new Map(),
	itemsByPort: new Map(),
	supersededDrafts: new Set(),
	nextSeq: 0,
});

/** Items are keyed by segment id (not visitId+portId). */
export const portItemsKey = (segmentId: string): string => segmentId;

const nodeKey = (runId: RunId, nodeId: string): string => `${runId}:${nodeId}`;

type SequencedFeedFrame = FeedEventFromSource & { readonly seq: number };

/** Newest visit of one node in one run. */
const latestVisitOf = (
	state: FeedProjection,
	runId: RunId,
	nodeId: string,
): NodeVisitKey | undefined => {
	for (let index = state.visits.length - 1; index >= 0; index -= 1) {
		const visit = state.visits[index]!;
		if (visit.runId === runId && visit.nodeId === nodeId) {
			return visit;
		}
	}
	return undefined;
};

const lastSegmentOf = (
	state: FeedProjection,
	visit: NodeVisitKey | undefined,
): PortSegmentKey | undefined =>
	visit === undefined
		? undefined
		: (state.portsByVisit.get(visit.visitId) ?? []).at(-1);

/** Folding this frame updates an item instead of adding one. */
const updatesItem = (
	items: readonly PortStreamItem[],
	frame: SequencedFeedFrame,
): boolean => foldPortStream(items, frame).length === items.length;

/**
 * The segment that already shows the tool call this frame is about. A call
 * keeps its row for its whole life, whatever other nodes said meanwhile.
 */
const segmentOfToolCall = (
	state: FeedProjection,
	frame: SequencedFeedFrame,
): PortSegmentKey | undefined => {
	const identified =
		isToolLogEntry(frame.value) ||
		toolInteractionId(frame.meta) !== undefined;
	if (!identified) {
		return undefined;
	}

	for (let index = state.visits.length - 1; index >= 0; index -= 1) {
		const visit = state.visits[index]!;
		if (visit.runId !== frame.runId || visit.nodeId !== frame.nodeId) {
			continue;
		}
		const segment = (state.portsByVisit.get(visit.visitId) ?? []).find(
			(entry) =>
				entry.portId === frame.portId &&
				updatesItem(
					state.itemsByPort.get(portItemsKey(entry.segmentId)) ?? [],
					frame,
				),
		);
		if (segment !== undefined) {
			return segment;
		}
	}
	return undefined;
};

/** The frame is the next chunk of the text this visit is streaming. */
const continuesStream = (
	state: FeedProjection,
	visit: NodeVisitKey | undefined,
	frame: SequencedFeedFrame,
): boolean => {
	const segment = lastSegmentOf(state, visit);
	return (
		segment?.portId === frame.portId &&
		isGrowingPresentation(frame.meta.presentation) &&
		updatesItem(
			state.itemsByPort.get(portItemsKey(segment.segmentId)) ?? [],
			frame,
		)
	);
};

/** A result with no text: the node is done and has nothing to say. */
const isBlankResult = (event: FeedEventFromSource): boolean =>
	event.meta.presentation === 'result' &&
	typeof event.value === 'string' &&
	event.value.trim().length === 0;

/** The person's answer to something this visit asked; it stays with it. */
const answersVisit = (meta: FeedEventFromSource['meta']): boolean =>
	meta.presentation === 'permission-grant' ||
	meta.presentation === 'permission-deny' ||
	meta.presentation === 'ask-user-reply' ||
	(meta.presentation === 'hitl-user' && meta.origin === 'hitl-reply');

/** Close the visit the node has, wherever it is; never opens one. */
const closeLatestVisit = (
	state: FeedProjection,
	event: FeedEventFromSource,
): FeedProjection => {
	const visit = latestVisitOf(state, event.runId, event.nodeId);
	const openVisits = new Map(state.openVisits);
	openVisits.delete(nodeKey(event.runId, event.nodeId));
	return {
		...state,
		visits: state.visits.map((entry) =>
			entry === visit ? { ...entry, isClosed: true } : entry,
		),
		openVisits,
		nextSeq: state.nextSeq + 1,
	};
};

/** The last thing this node showed is a progress log it is still streaming. */
const isStreamingProgress = (
	state: FeedProjection,
	event: FeedEventFromSource,
): boolean => {
	const segment = lastSegmentOf(
		state,
		state.openVisits.get(nodeKey(event.runId, event.nodeId)),
	);
	return (
		segment !== undefined &&
		state.itemsByPort.get(portItemsKey(segment.segmentId))?.at(-1)?.meta
			.presentation === 'progress'
	);
};

/**
 * Append one normalized feed frame into pre-computed projection state.
 * Snapshots rebuild by replaying this same function over the event sequence.
 *
 * New activity always lands in the last visit of the timeline: continue it
 * when it belongs to this node (reopening it if closed), otherwise close this
 * node's older visit and open a new one at the bottom. Only what is already in
 * progress stays in an older visit: the next chunk of a text it is streaming,
 * updates of a tool call it shows, and the person's answer to its question. So nodes working in parallel do not
 * write above each other, and interleaved tokens do not open a card each.
 * Close frames mark the visit closed; streaming frames leave it open. A blank
 * result only closes: it shows nothing and opens no visit. So does a value on
 * a hidden port after a progress log: the job the log was about is done.
 * A result that lands in a new visit supersedes the draft it was streamed as.
 * A `common-sub-agent` frame stamps `closesPreviousVisit` and closes the
 * timeline tail when it is a different node (parent while-open).
 *
 * Within a visit, continue the last port segment only while `portId` matches;
 * otherwise open a new segment so re-entered ports stay chronological.
 */
export const appendFeedFrame = (
	state: FeedProjection,
	event: FeedEventFromSource,
): FeedProjection => {
	if (event.meta.presentation === 'silent') {
		return isStreamingProgress(state, event)
			? closeLatestVisit(state, event)
			: state;
	}

	const seq = state.nextSeq;
	const frame = { ...event, seq };

	const callSegment = segmentOfToolCall(state, frame);
	if (callSegment !== undefined) {
		const callKey = portItemsKey(callSegment.segmentId);
		return {
			...state,
			itemsByPort: new Map(state.itemsByPort).set(
				callKey,
				foldPortStream(state.itemsByPort.get(callKey) ?? [], frame),
			),
			nextSeq: seq + 1,
		};
	}

	const key = nodeKey(event.runId, event.nodeId);
	if (isBlankResult(event)) {
		return closeLatestVisit(state, event);
	}

	const current = state.openVisits.get(key);
	const last = state.visits[state.visits.length - 1];
	const closes = isVisitBoundaryClose(event.meta);
	const closePrevious =
		isClosesPreviousVisit(event.meta) &&
		last !== undefined &&
		last.nodeId !== event.nodeId &&
		last.runId === event.runId &&
		!last.isClosed;
	const isTail = last?.runId === event.runId && last?.nodeId === event.nodeId;
	const inProgress =
		current !== undefined &&
		(answersVisit(event.meta) || continuesStream(state, current, frame));
	// This node moves on to a new visit: its older one is over.
	const leftBehind = isTail || inProgress ? undefined : current;
	const visitsStart = state.visits.map((entry) =>
		(closePrevious && entry === last) ||
		entry.visitId === leftBehind?.visitId
			? { ...entry, isClosed: true }
			: entry,
	);
	const visit = isTail
		? last!
		: inProgress
			? current!
			: ({
					runId: event.runId,
					nodeId: event.nodeId,
					visitId: `${event.runId}:${event.nodeId}:${seq}`,
					isClosed: false,
				} satisfies NodeVisitKey);
	const assigned = { ...visit, isClosed: closes };

	const openVisits = new Map(state.openVisits);
	if (closePrevious && last !== undefined) {
		openVisits.delete(nodeKey(last.runId, last.nodeId));
	}
	if (closes) {
		openVisits.delete(key);
	} else {
		openVisits.set(key, assigned);
	}

	const visitIndex = visitsStart.findIndex(
		(entry) => entry.visitId === assigned.visitId,
	);
	const visits =
		visitIndex === -1
			? [...visitsStart, assigned]
			: visitsStart.map((entry, index) =>
					index === visitIndex ? assigned : entry,
				);

	const priorSegments = state.portsByVisit.get(assigned.visitId) ?? [];
	const lastSegment = priorSegments[priorSegments.length - 1];
	const segment =
		lastSegment?.portId === event.portId
			? lastSegment
			: ({
					segmentId: `${assigned.visitId}:${seq}`,
					portId: event.portId,
				} satisfies PortSegmentKey);
	const portsByVisit =
		segment === lastSegment
			? state.portsByVisit
			: new Map(state.portsByVisit).set(assigned.visitId, [
					...priorSegments,
					segment,
				]);

	const earlierDraft =
		event.meta.presentation === 'result' && !isTail && !inProgress
			? lastSegmentOf(
					state,
					latestVisitOf(state, event.runId, event.nodeId),
				)
			: undefined;
	const supersedes =
		earlierDraft !== undefined &&
		state.itemsByPort.get(portItemsKey(earlierDraft.segmentId))?.at(-1)
			?.meta.presentation === 'draft';

	const itemsKey = portItemsKey(segment.segmentId);
	const priorItems = state.itemsByPort.get(itemsKey) ?? [];
	const itemsByPort = new Map(state.itemsByPort);
	itemsByPort.set(itemsKey, foldPortStream(priorItems, frame));

	return {
		visits,
		openVisits,
		portsByVisit,
		itemsByPort,
		supersededDrafts: supersedes
			? new Set(state.supersededDrafts).add(earlierDraft.segmentId)
			: state.supersededDrafts,
		nextSeq: seq + 1,
	};
};

/** Replay an ordered normalized sequence through {@link appendFeedFrame}. */
export const replayFeedProjection = (
	events: readonly FeedEventFromSource[],
): FeedProjection => events.reduce(appendFeedFrame, emptyFeedProjection());
