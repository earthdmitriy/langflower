import type { SteerControlPayload } from '@langflower/node-sdk/llm';
import type { HitlUserFileRef } from '../../services/execution-catalog';
import type {
	PortTelemetry,
	RunId,
	RuntimeRunnerEvent,
} from '@langflower/runtime';
import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette';
import type { ExecutionFeedSnapshotPayload } from '@langflower/shared/types/langflower-bootstrap';
import type { PaletteConfigPayload } from '@langflower/shared/types/langflower-palette';
import type {
	RunnerAskUserAskPayload,
	RunnerAskUserReplyPayload,
	RunnerPermissionAskPayload,
	RunnerPermissionReplyPayload,
} from '@langflower/shared/types/langflower-config';
import type {
	WorkflowCurrentSnapshotPayload,
	WorkflowNodePersisted,
} from '@langflower/shared/types/langflower-workflow';
import type { Observable } from 'rxjs';

type FeedPresentation =
	| 'data'
	| 'tool-request'
	| 'tool-response'
	| 'reasoning'
	| 'progress'
	| 'draft'
	| 'tool'
	| 'hitl-user'
	| 'steering-pause'
	| 'steering-resume'
	| 'permission-ask'
	| 'permission-grant'
	| 'permission-deny'
	| 'ask-user-ask'
	| 'ask-user-reply'
	| 'result'
	| 'recovery'
	| 'shell'
	| 'error'
	/** A value on a port the work log does not show. Never becomes an item. */
	| 'silent';

type FeedVisitBoundary = 'continue' | 'close';

type ToolInteractionMeta = {
	readonly presentation: 'tool-request' | 'tool-response';
	readonly interactionId: string;
	readonly visitBoundary?: FeedVisitBoundary;
	/** Stamped when the `runner.port` frame carries `closesPreviousVisit`. */
	readonly closesPreviousVisit?: true;
};

type OrdinaryPortFrameMeta = {
	readonly presentation: Exclude<
		FeedPresentation,
		| 'tool-request'
		| 'tool-response'
		| 'hitl-user'
		| 'steering-pause'
		| 'steering-resume'
		| 'permission-ask'
		| 'permission-grant'
		| 'permission-deny'
		| 'ask-user-ask'
		| 'ask-user-reply'
	>;
	/** Derived from author `feed.streaming !== true` at normalize time. */
	readonly visitBoundary?: FeedVisitBoundary;
	/** Stamped when the `runner.port` frame carries `closesPreviousVisit`. */
	readonly closesPreviousVisit?: true;
};

type HitlUserMeta = {
	readonly presentation: 'hitl-user';
	readonly origin: 'hitl-reply' | 'steer';
	readonly payload?: SteerControlPayload;
	/** Staged uploads for a composer user turn or a steer. */
	readonly files?: readonly HitlUserFileRef[];
	readonly visitBoundary?: FeedVisitBoundary;
	readonly closesPreviousVisit?: true;
};

type SteeringMeta =
	| {
			readonly presentation: 'steering-pause';
			readonly payload: SteerControlPayload;
			readonly visitBoundary?: FeedVisitBoundary;
			readonly closesPreviousVisit?: true;
	  }
	| {
			readonly presentation: 'steering-resume';
			readonly payload: SteerControlPayload;
			readonly visitBoundary?: FeedVisitBoundary;
			readonly closesPreviousVisit?: true;
	  };

export type PortFrameMeta =
	ToolInteractionMeta | OrdinaryPortFrameMeta | HitlUserMeta | SteeringMeta;

type PermissionDecisionMeta = {
	readonly presentation:
		'permission-ask' | 'permission-grant' | 'permission-deny';
	readonly askId: string;
	readonly authority: 'server';
};

export type PortEventFromServer = {
	readonly source: 'port';
	readonly kind: 'output-emitted' | 'input-received';
	readonly runId: RunId;
	readonly nodeId: string;
	readonly portId: string;
	readonly state: 'value' | 'error' | 'pending';
	readonly value: unknown;
	readonly meta: PortFrameMeta;
};

export type PermissionFeedEvent = {
	readonly source: 'permission';
	readonly kind: 'permission';
	readonly runId: RunId;
	readonly nodeId: string;
	readonly portId: `permission:${string}`;
	readonly state: 'value' | 'error' | 'pending';
	readonly value: unknown;
	readonly meta: PermissionDecisionMeta;
};

type AskUserTurnMeta = {
	readonly presentation: 'ask-user-ask' | 'ask-user-reply';
	readonly askId: string;
	readonly authority: 'server';
	/** Files attached to an `ask_user` reply. */
	readonly files?: readonly HitlUserFileRef[];
};

export type AskUserFeedEvent = {
	readonly source: 'ask-user';
	readonly kind: 'ask-user';
	readonly runId: RunId;
	readonly nodeId: string;
	readonly portId: `askUser:${string}`;
	readonly state: 'value' | 'error' | 'pending';
	readonly value: unknown;
	readonly meta: AskUserTurnMeta;
};

export type FeedEventFromSource =
	PortEventFromServer | PermissionFeedEvent | AskUserFeedEvent;

export type SequencedFrame = FeedEventFromSource & {
	readonly seq: number;
};

export type PortStreamItem = {
	readonly source: FeedEventFromSource['source'];
	readonly runId: RunId;
	readonly state: FeedEventFromSource['state'];
	readonly value: unknown;
	readonly meta: FeedEventFromSource['meta'];
	readonly seq: number;
};

export type PortEvent = {
	/** Stable id for this chronological segment within the visit. */
	readonly segmentId: string;
	readonly portId: string;
	readonly stream: Observable<readonly PortStreamItem[]>;
};

export type NodeFeedItem = {
	readonly runId: RunId;
	readonly nodeId: string;
	readonly visitId: string;
	readonly isClosed: boolean;
	/** True when this visit has at least one result presentation item. */
	readonly hasResult: boolean;
	/** Last chronological draft segment; hidden in UI when {@link hasResult}. */
	readonly lastDraftSegmentId: string | undefined;
	/**
	 * Live recovery tail in this visit (last item, if it is recovery). Live
	 * `projection$` selector — not a snapshot from the outer `nodeFeed$` map.
	 * Hides `working…` and ticks the wait timer on that stream row only.
	 */
	readonly pinnedRecovery: Observable<PortStreamItem | undefined>;
	readonly foldedEventsFromPorts: Observable<readonly PortEvent[]>;
};

/** Visit title row for the work-log sliding window. */
type FeedHeaderRow = {
	readonly kind: 'header';
	readonly rowId: string;
	readonly visitId: string;
	readonly nodeId: string;
	readonly runId: RunId;
	readonly isClosed: boolean;
	/** False for the first visit — later headers get cluster gap above. */
	readonly isFirstVisit: boolean;
	/** True when the visit tail is a recovery row (hide `working…`). */
	readonly hasLiveRecovery: boolean;
};

/** One port-stream item (bubble / details / peek) as a window row. */
export type FeedItemRow = {
	readonly kind: 'item';
	readonly rowId: string;
	readonly visitId: string;
	readonly nodeId: string;
	readonly runId: RunId;
	readonly isClosed: boolean;
	/** Last visible segment in the visit (live peek / streaming… chrome). */
	readonly isLastSegment: boolean;
	readonly isLastInVisit: boolean;
	readonly isLiveRecovery: boolean;
	readonly segmentId: string;
	readonly portId: string;
	readonly item: PortStreamItem;
};

export type FeedRow = FeedHeaderRow | FeedItemRow;

export type FeedBridgeSources = {
	readonly executionFeedSnapshot$: Observable<ExecutionFeedSnapshotPayload | null>;
	readonly runnerPort$: Observable<PortTelemetry>;
	readonly runnerStarted$: Observable<RunId>;
	readonly permissionAsk$: Observable<RunnerPermissionAskPayload>;
	readonly permissionAccepted$: Observable<RunnerPermissionReplyPayload>;
	readonly askUserAsk$: Observable<RunnerAskUserAskPayload>;
	readonly askUserAccepted$: Observable<RunnerAskUserReplyPayload>;
	readonly workflowSnapshot$: Observable<WorkflowCurrentSnapshotPayload>;
	/** Node edits since the workflow snapshot (a setting changed mid-run). */
	readonly updateNodes$: Observable<readonly WorkflowNodePersisted[]>;
	readonly paletteSnapshot$: Observable<PaletteConfigPayload>;
	readonly customPaletteSnapshot$: Observable<CustomPaletteSnapshotPayload>;
};

export const isVisitBoundaryClose = (
	meta: FeedEventFromSource['meta'],
): boolean => 'visitBoundary' in meta && meta.visitBoundary === 'close';

export const isClosesPreviousVisit = (
	meta: FeedEventFromSource['meta'],
): boolean =>
	'closesPreviousVisit' in meta && meta.closesPreviousVisit === true;
