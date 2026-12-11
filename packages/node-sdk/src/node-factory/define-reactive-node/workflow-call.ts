import type { LlmUsageRecord } from '../define-llm-node/usage-record.js';
import type { HitlInputConfig } from './hitl-config.js';

/**
 * How a workflow call ended. `stopped`: the caller aborted it (Stop, or
 * Ctrl-C in the CLI).
 */
export type WorkflowCallStatus =
	| 'finished'
	| 'failed'
	| 'needs-input'
	| 'timeout'
	| 'stalled'
	| 'stopped'
	| 'refused';

/** One reply a waiting review gate takes. */
export type ReviewGateReply = {
	readonly portId: string;
	readonly title: string;
	readonly kind: HitlInputConfig['kind'];
	/** A button's label. */
	readonly label?: string;
};

/** A review gate the run shows waiting, with the replies it takes. */
export type WaitingReviewGate = {
	readonly nodeId: string;
	readonly label: string;
	/** The value the gate asks about, when it has one. */
	readonly question?: unknown;
	readonly replies: readonly ReviewGateReply[];
};

/** An inner agent's `ask_user` that waits for the caller's answer. */
export type WaitingQuestion = {
	readonly nodeId: string;
	readonly question: string;
};

/** A permission `ask` the call denied because no person could answer. */
export type WorkflowCallDenial = {
	readonly nodeId: string;
	readonly toolId: string;
	readonly summary: string;
};

/** Which Finish ended the call, and the value it got. */
export type WorkflowCallFinish = {
	readonly nodeId: string;
	/** The node's label on the canvas, else its id. */
	readonly label: string;
	readonly value: unknown;
};

export type WorkflowCallOutcome = {
	readonly status: WorkflowCallStatus;
	/** The Finish value as text (`finished`), or why the call stopped. */
	readonly result: string;
	/** The first Finish that fired: its node, its label and its raw value. */
	readonly finish?: WorkflowCallFinish;
	readonly sessionId?: string;
	readonly sessionLabel?: string;
	/** Review gates waiting for a decision (`needs-input`). */
	readonly gates?: readonly WaitingReviewGate[];
	/** `ask_user` questions waiting for the caller (`needs-input`, held). */
	readonly questions?: readonly WaitingQuestion[];
	/** Labels of the review gates approved for a called workflow. */
	readonly approved?: readonly string[];
	/** `ask_user` questions the call answered for the agent. */
	readonly asks?: readonly string[];
	readonly denied?: readonly WorkflowCallDenial[];
	/** Total per provider and model over the inner session. */
	readonly usage: readonly LlmUsageRecord[];
	readonly elapsedMs: number;
};

/** The inner run started; its session, when it keeps one. */
export type WorkflowCallStarted = {
	readonly sessionId?: string;
	readonly sessionLabel?: string;
};

/** The caller's answer to the question an inner agent waits on. */
export type WorkflowCallReply = {
	readonly nodeId: string;
	readonly text: string;
};

/**
 * A call that waits for its caller: the inner run stays open in memory
 * until a reply ends it or `close` drops it.
 */
export type HeldWorkflowCall = {
	/**
	 * Answer and wait again. An answer to a node with no question waiting
	 * leaves the call held (`needs-input`).
	 */
	readonly reply: (
		reply: WorkflowCallReply,
		signal?: AbortSignal,
	) => Promise<WorkflowCallOutcome>;
	/** Stop the inner run and keep what it wrote. */
	readonly close: () => Promise<void>;
};

/**
 * Run one saved workflow of the project with `task` in its Chat Input and
 * wait for its first Finish value (`workflowCall` capability). The host
 * keeps the call chain: a call into a workflow already in the chain, or
 * deeper than three, is refused. Inner review gates are approved (no person
 * is there for them); a gate with no Approve button fails the call.
 */
export type CapabilityWorkflowCall = (request: {
	readonly workflowId: string;
	readonly task: string;
	/** Keep the inner run as a session the user can open. */
	readonly keepSession: boolean;
	/**
	 * The calling agent holds Langflower Tools (ADR-048): the called
	 * workflow's agents get the same tools, editing the called workflow. Off
	 * (or absent) keeps them unavailable, as `langflower run` has it.
	 */
	readonly langflowerTools?: boolean;
	/** The agent that invoked this call. Absent on a wire with no agent. */
	readonly callerNodeId?: string;
	/** Aborting stops the inner run and keeps what it wrote. */
	readonly signal?: AbortSignal;
	readonly onStarted?: (started: WorkflowCallStarted) => void;
	/** A line of inner progress (a recovery notice, an ask) while the call runs. */
	readonly onProgress?: (line: string) => void;
	/**
	 * The caller answers inner `ask_user`: a call that waits for one is held
	 * open and handed here before it returns `needs-input`. Without it,
	 * `ask_user` is answered for the agent.
	 */
	readonly onHold?: (held: HeldWorkflowCall) => void;
}) => Promise<WorkflowCallOutcome>;
