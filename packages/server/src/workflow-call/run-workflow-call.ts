import {
	hitlControlsForNode,
	resolveHitlReplyPayload,
	type CapabilityWorkflowCall,
	type HeldWorkflowCall,
	type WaitingQuestion,
	type WaitingReviewGate,
	type WorkflowCallDenial,
	type WorkflowCallFinish,
	type WorkflowCallOutcome,
	type WorkflowCallReply,
	type WorkflowCallStarted,
} from '@langflower/node-sdk';
import {
	foldLlmUsage,
	isLlmRecoveryNotice,
	isLlmUsageRecord,
} from '@langflower/node-sdk/llm';
import {
	isPortErrorTelemetry,
	isPortValueTelemetry,
	isRuntimeDone,
	type NodeId,
	type RunId,
} from '@langflower/runtime';
import type {
	RunnerAskUserAskPayload,
	RunnerPermissionAskPayload,
} from '@langflower/shared/types/langflower-config.js';
import type { WorkflowLoadedPayload } from '@langflower/shared/types/langflower-workflow.js';
import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import type { DirectCaller } from '@langflower/tools/permission';
import { Subscription } from 'rxjs';
import { hasLangflowerProject } from '../bootstrap/project-bootstrap.service.js';
import {
	readBoundSessionUpload,
	stageBoundSessionUpload,
} from '../bridge/bind-llm-context.js';
import { buildContextSeeds } from '../bridge/build-execution-context.js';
import { getLiveWiredTools } from '../bridge/get-live-wired-tools.js';
import { compileAndSwapPacks } from '../palette/compile-and-swap-packs.js';
import { warmCustomPalette } from '../palette/warm-custom-palette.js';
import { createServerContext, type ServerContext } from '../server-context.js';
import { LangflowerSession } from '../session/langflower-session.js';
import { applyEditorArrange } from '../workflow/apply-editor-mutation.js';
import { activateWorkflowInSession } from '../workflow/activate-workflow-in-session.js';
import { waitingReviewGates } from '../workflow-sessions/parked-recovery.js';
import { createSessionRunStarter } from '../workflow-sessions/session-run-starter.js';
import { attachSessionRunRecorder } from '../workflow-sessions/session-run-recorder.js';
import { selectWorkflowSession } from '../workflow-sessions/workflow-session-actions.js';
import { isNonStreamingPortEvent } from '../workflow-sessions/workflow-session-run.js';
import { WorkflowSessionStore } from '../workflow-sessions/workflow-session-store.js';
import { directCallerOf } from '../workflow/edit/shell-command-gate.js';
import { createWorkflowToolsRequest } from '../workflow-tools/tools-request.js';
import type { WorkflowToolsSurface } from '../workflow-tools/tools-surface.js';
import type { CallPermissionChannel } from './permission-channel.js';

const CHAT_INPUT_TYPE = 'common-chat-input';
const FINISH_TYPE = 'common-finish';
const CHAT_INPUT_PORT_ID = 'message';
const FINISH_VALUE_PORT_ID = 'value';
const RESPONSE_PORT_ID = 'response';
const TOOL_LOG_PORT_ID = 'toolLog';

/** A workflow-call node gives a stalled child back after three minutes. */
const WORKFLOW_CALL_STALL_MS = 180_000;

const isDoneToolLog = (value: unknown): boolean =>
	typeof value === 'object' &&
	value !== null &&
	'status' in value &&
	(value as { readonly status: unknown }).status === 'done';

/** A step the stall streak treats as real work, not a recovery retry. */
const isUsefulCallProgress = (
	event: Parameters<typeof isPortValueTelemetry>[0],
	finishLabels: ReadonlyMap<string, string>,
): boolean => {
	if (!isPortValueTelemetry(event) || event[0] !== 'out') {
		return false;
	}
	const port = String(event[2]);
	if (port === RESPONSE_PORT_ID) {
		return true;
	}
	if (port === TOOL_LOG_PORT_ID) {
		return isDoneToolLog(event[3].value);
	}
	return port === FINISH_VALUE_PORT_ID && finishLabels.has(String(event[1]));
};

/** What `ask_user` hears in a run that has no person to ask. */
export const NO_PERSON_ANSWER =
	'No person is available in this run. Decide yourself and state what you assumed.';

export type WorkflowCallInput =
	| { readonly kind: 'task'; readonly text: string }
	| {
			readonly kind: 'reply';
			readonly sessionId: string;
			readonly nodeId: string;
			readonly portId: string;
			/** Textarea text; a button reply has none. */
			readonly text?: string;
	  };

export type WorkflowCallRequest = {
	readonly workflowId: string;
	readonly input: WorkflowCallInput;
	/** Keep the run as a session (default on). Off writes nothing. */
	readonly keepSession: boolean;
	/** Tools whose permission `ask` is allowed; every other ask is denied. */
	readonly allowTools: readonly string[];
	/**
	 * Ignored. The called workflow's own Langflower Tools wire is the bus.
	 * A parent does not copy its wire onto the child.
	 */
	readonly langflowerTools?: boolean;
	/** Direct caller. A deny policy refuses the call. */
	readonly caller?: DirectCaller;
	/**
	 * Reviews a command for a Foreman that lives on the caller, not in this
	 * called workflow.
	 */
	readonly reviewCommand?: (
		nodeId: string,
		command: string,
	) => Promise<'allow' | 'deny'>;
	/**
	 * Ask the person at the caller's composer for a permission `ask` inside.
	 * Only a run started from the editor has one; without it an ask is denied,
	 * as before.
	 */
	readonly permissionChannel?: CallPermissionChannel;
	/**
	 * A called workflow compiled packs: its own session swapped already, the
	 * outer one has to follow, or the canvas shows stale custom nodes.
	 */
	readonly refreshAfterInnerCompile?: (
		palette: CustomPaletteSnapshotPayload,
	) => void;
	/** `Infinity` for no limit (a workflow-call node). */
	readonly timeoutMs: number;
	/**
	 * Give the caller back the run when it goes silent this long, or when a
	 * recovery-retry streak lasts this long with no completed tool, response,
	 * or Finish. Unset: no stall watchdog (`langflower run` keeps `--timeout`).
	 */
	readonly stallMs?: number;
	/** How long the run must be silent before a waiting gate counts. */
	readonly quietMs?: number;
	/**
	 * Workflow ids of the calls this one runs inside, outermost first. A call
	 * into one of them, or a fourth level, is refused.
	 */
	readonly chain?: readonly string[];
	/** Aborting stops the inner run (`stopped`) and keeps what it wrote. */
	readonly signal?: AbortSignal;
	/** The run started; its session, when it keeps one. */
	readonly onStarted?: (started: WorkflowCallStarted) => void;
	/**
	 * The caller answers inner `ask_user`: a run that waits for one stays
	 * open and is handed here (see {@link HeldWorkflowCall}).
	 */
	readonly onHold?: (held: HeldWorkflowCall) => void;
	/**
	 * A called workflow has no person for its review gates: approve each
	 * waiting gate with its button and go on. A gate with no button (Chat
	 * Loop) fails the call. Off: a waiting gate ends the call (`needs-input`).
	 */
	readonly approveGates?: boolean;
	/** Progress lines (asks, denials); the CLI writes them to stderr. */
	readonly onProgress?: (line: string) => void;
	/** Also report each settled output value (`node.port`) as progress. */
	readonly verbose?: boolean;
};

/** Calls nest at most this deep (the outermost workflow counts). */
const MAX_CALL_DEPTH = 3;

type Plan = {
	readonly chatInputId: string;
};

type Refusal = { readonly ok: false; readonly message: string };

/**
 * Fast-fail before anything compiles, connects or writes: a Langflower
 * project, a known workflow, exactly one Chat Input to enter by and at
 * least one Finish to leave by.
 */
const planWorkflowCall = async (
	context: ServerContext,
	request: WorkflowCallRequest,
): Promise<({ readonly ok: true } & Plan) | Refusal> => {
	if (!(await hasLangflowerProject(context.projectDir))) {
		return {
			ok: false,
			message: `${context.projectDir} is not a Langflower project (no .langflower folder). Run \`langflower\` there once to set it up.`,
		};
	}

	const chain = request.chain ?? [];
	if (chain.includes(request.workflowId)) {
		return {
			ok: false,
			message: `${[...chain, request.workflowId].join(' → ')} calls itself.`,
		};
	}
	if (chain.length >= MAX_CALL_DEPTH) {
		return {
			ok: false,
			message: `${[...chain, request.workflowId].join(' → ')} is deeper than ${String(MAX_CALL_DEPTH)} calls.`,
		};
	}

	const workflows = await context.workflowService.list();
	if (!workflows.some((entry) => entry.workflowId === request.workflowId)) {
		const known = workflows.map((entry) => entry.workflowId).join(', ');
		return {
			ok: false,
			message: `Unknown workflow "${request.workflowId}". Workflows: ${known.length > 0 ? known : '(none)'}.`,
		};
	}

	const loaded = await context.workflowService.load({
		workflowId: request.workflowId,
	});
	if (!loaded.ok) {
		return { ok: false, message: loaded.message };
	}

	const nodes = loaded.document.graph.nodes;
	const chatInputs = nodes.filter((node) => node.type === CHAT_INPUT_TYPE);
	if (chatInputs.length !== 1) {
		return {
			ok: false,
			message: `Workflow "${request.workflowId}" needs exactly one Chat Input to take the task; it has ${String(chatInputs.length)}.`,
		};
	}
	if (!nodes.some((node) => node.type === FINISH_TYPE)) {
		return {
			ok: false,
			message: `Workflow "${request.workflowId}" has no Finish node, so a call could not tell when it is done.`,
		};
	}
	if (request.input.kind === 'reply' && !request.keepSession) {
		return {
			ok: false,
			message: 'A reply continues a session; it cannot run without one.',
		};
	}

	return { ok: true, chatInputId: chatInputs[0]!.id };
};

const asText = (value: unknown): string =>
	typeof value === 'string' ? value : JSON.stringify(value, null, 2);

const errorText = (error: unknown): string =>
	typeof error === 'object' &&
	error !== null &&
	'message' in error &&
	typeof error.message === 'string'
		? error.message
		: asText(error);

const usageOf = (states: ReadonlyMap<string, unknown>) =>
	foldLlmUsage(
		[...states.values()].flatMap((state) =>
			typeof state === 'object' &&
			state !== null &&
			'usage' in state &&
			Array.isArray(state.usage)
				? state.usage.filter(isLlmUsageRecord)
				: [],
		),
	);

/** The value pushed for a gate reply, built the way the composer builds it. */
const replyPayload = (
	context: ServerContext,
	document: WorkflowLoadedPayload,
	input: {
		readonly nodeId: string;
		readonly portId: string;
		readonly text?: string;
	},
): { readonly ok: true; readonly payload: unknown } | Refusal => {
	const node = document.graph.nodes.find((item) => item.id === input.nodeId);
	const definition =
		node === undefined ? undefined : context.resolveDefinition(node);
	const control =
		definition === undefined
			? undefined
			: hitlControlsForNode(input.nodeId, definition).find(
					(entry) => entry.portId === input.portId,
				);
	if (control === undefined) {
		return {
			ok: false,
			message: `${input.nodeId}.${input.portId} is not a reply input of this workflow.`,
		};
	}

	const resolved = resolveHitlReplyPayload(control, input.text ?? '');
	return resolved.ok
		? resolved
		: {
				ok: false,
				message: `${input.nodeId}.${input.portId} needs reply text.`,
			};
};

/**
 * The Langflower Tools surface of a CALLED workflow's run. Two rules hold it
 * apart from the caller's editor: the open document is written to the called
 * workflow's own file (nobody is at its canvas), and no `editor.*` frame is
 * ever emitted — the caller's canvas belongs to the caller. Compiling swaps
 * the packs of this inner session. `activate_workflow` is refused: an outer
 * editor would have to switch, and this run's caller is the thing it would
 * stop.
 */
const innerToolsSurface = (
	session: LangflowerSession,
	context: ServerContext,
	channel: CallPermissionChannel | undefined,
	onCompiled: ((palette: CustomPaletteSnapshotPayload) => void) | undefined,
): WorkflowToolsSurface => ({
	openTarget: 'file',
	compilePacks: async (force) => {
		const { snapshot } = await compileAndSwapPacks(session, context, {
			force,
		});
		// The caller's canvas keeps its own custom instances: re-swap them
		// from the same snapshot, without compiling again.
		onCompiled?.(snapshot);
		return snapshot;
	},
	arrangeCanvas: () =>
		Promise.resolve(applyEditorArrange(session, context.resolveDefinition)),
	// No canvas watches this run, so nothing to broadcast.
	openChanged: () => undefined,
	catalogChanged: () => Promise.resolve(),
	emitPermissionAsk: (ask) => {
		channel?.emitAsk(ask);
	},
	emitPermissionAccepted: (reply) => {
		channel?.emitAccepted(reply);
	},
});

/**
 * Run one workflow headless in this process and wait for it: the task goes
 * into its Chat Input, and the first Finish value is the result. A run that
 * goes quiet at a review gate returns `needs-input` with the gates; with a
 * kept session a later call continues it with a reply. It has its own
 * runtime and session; `context` (registry, config) is shared with the
 * caller.
 */
export const callWorkflow = async (
	context: ServerContext,
	request: WorkflowCallRequest,
): Promise<WorkflowCallOutcome> => {
	let startedAt = Date.now();
	const elapsed = (): number => Date.now() - startedAt;
	const progressLine = request.onProgress ?? (() => undefined);
	const refused = (message: string): WorkflowCallOutcome => ({
		status: 'refused',
		result: message,
		usage: [],
		elapsedMs: elapsed(),
	});

	const plan = await planWorkflowCall(context, request);
	if (!plan.ok) {
		return refused(plan.message);
	}

	if (request.caller?.policy === 'deny') {
		return refused(
			'Your bash permission is deny, so this call is refused.',
		);
	}

	if (context.customPaletteService.getSnapshot().status === 'not_compiled') {
		await warmCustomPalette(context, process.stderr);
	}
	const loaded = await context.workflowService.load({
		workflowId: request.workflowId,
	});
	if (!loaded.ok) {
		return refused(loaded.message);
	}

	const session = new LangflowerSession();
	const parentReview = request.reviewCommand;
	session.permissionAsks.reviewCommand = (nodeId, command) => {
		const local = session.commandReviews.get(nodeId);

		if (local !== undefined) {
			return local(command);
		}

		return parentReview !== undefined
			? parentReview(nodeId, command)
			: Promise.resolve('deny');
	};
	const store = new WorkflowSessionStore(context.projectDir);
	const recorder = attachSessionRunRecorder({
		session,
		store,
		resolveDefinition: context.resolveDefinition,
	});
	const subscription = new Subscription();
	const unsubscribePermissions = request.permissionChannel?.relay.subscribe(
		(reply) => session.permissionAsks.reply(reply),
	);
	const close = async (): Promise<void> => {
		subscription.unsubscribe();
		unsubscribePermissions?.();
		await recorder.close();
		await session.killBackgroundTasks();
		session.dispose();
	};

	const activated = activateWorkflowInSession(
		session,
		loaded.document,
		{ dirty: false },
		context.resolveDefinition,
	);
	if (!activated.ok) {
		await close();
		return refused(activated.message);
	}

	const sessionDeps = {
		session,
		store,
		workflowService: context.workflowService,
		resolveDefinition: context.resolveDefinition,
		autosave: recorder.autosave,
	};
	let pushed: {
		readonly nodeId: string;
		readonly portId: string;
		readonly payload: unknown;
	};
	if (request.input.kind === 'reply') {
		const selected = await selectWorkflowSession(
			sessionDeps,
			request.input.sessionId,
		);
		if (!selected.ok) {
			await close();
			return refused(selected.message);
		}
		const reply = replyPayload(context, loaded.document, request.input);
		if (!reply.ok) {
			await close();
			return refused(reply.message);
		}
		pushed = {
			nodeId: request.input.nodeId,
			portId: request.input.portId,
			payload: reply.payload,
		};
	} else {
		pushed = {
			nodeId: plan.chatInputId,
			portId: CHAT_INPUT_PORT_ID,
			payload: request.input.text,
		};
	}

	const finishLabels = new Map(
		loaded.document.graph.nodes
			.filter((node) => node.type === FINISH_TYPE)
			.map((node) => [node.id, node.ui.label ?? node.id] as const),
	);
	const nodeStates = new Map<string, unknown>();
	const asks: string[] = [];
	const approved: string[] = [];
	const denied: WorkflowCallDenial[] = [];
	// `ask_user` questions waiting for a caller that holds the call, by ask id.
	const pendingAsks = new Map<string, RunnerAskUserAskPayload>();
	let finish: WorkflowCallFinish | undefined;
	let firstError: string | undefined;
	// An agent that ran out of retries waits for Steer or Resume. No person
	// can give either in a call, so it ends the call. A Foreman's pause does
	// not: the Foreman lets the agent go on.
	let suspended: string | undefined;
	let stallReason: string | undefined;
	let retryStreakStartedAt: number | undefined;
	let requestStall: (reason: string) => void = () => undefined;
	let lastEventAt = Date.now();
	let settle: (() => void) | undefined;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});

	const noteStall = (reason: string): void => {
		if (stallReason !== undefined) {
			return;
		}
		stallReason = reason;
		requestStall(reason);
	};

	subscription.add(
		session.runtime.runner.nodeState$.subscribe((event) => {
			nodeStates.set(event.nodeId, event.state);
		}),
	);
	subscription.add(
		session.runtime.runner.events$.subscribe((event) => {
			lastEventAt = Date.now();
			recorder.record(event);
			if (
				request.verbose === true &&
				isPortValueTelemetry(event) &&
				event[0] === 'out' &&
				isNonStreamingPortEvent(event)
			) {
				progressLine(`${String(event[1])}.${event[2]}`);
			}
			if (
				finish === undefined &&
				isPortValueTelemetry(event) &&
				event[0] === 'out' &&
				event[2] === FINISH_VALUE_PORT_ID &&
				finishLabels.has(String(event[1]))
			) {
				finish = {
					nodeId: String(event[1]),
					label:
						finishLabels.get(String(event[1])) ?? String(event[1]),
					value: event[3].value,
				};
			}
			if (isUsefulCallProgress(event, finishLabels)) {
				retryStreakStartedAt = undefined;
			}
			if (
				isPortValueTelemetry(event) &&
				event[0] === 'out' &&
				String(event[2]) === 'recovery' &&
				isLlmRecoveryNotice(event[3].value)
			) {
				const notice = event[3].value;
				const line = `${String(event[1])}: ${notice.text}`;
				progressLine(line);
				if (
					suspended === undefined &&
					notice.code === 'suspended' &&
					notice.pausedBy === undefined
				) {
					suspended = line;
				}
				if (
					notice.code === 'retry' &&
					request.stallMs !== undefined &&
					notice.pausedBy === undefined
				) {
					const now = Date.now();
					if (retryStreakStartedAt === undefined) {
						retryStreakStartedAt = now;
					} else if (now - retryStreakStartedAt >= request.stallMs) {
						noteStall(line);
					}
				}
			}
			if (firstError === undefined && isPortErrorTelemetry(event)) {
				firstError = `${String(event[1])}.${event[2]}: ${errorText(event[3].error)}`;
			}
			if (isRuntimeDone(event)) {
				settle?.();
			}
		}),
	);

	const emitPermissionAsk = (payload: RunnerPermissionAskPayload): void => {
		if (payload.answerer?.kind === 'foreman') {
			progressLine(
				`ask: ${payload.toolId} — ${payload.summary} (Foreman ${payload.answerer.nodeId})`,
			);
			request.permissionChannel?.emitAsk(payload);
			return;
		}

		// With a caller's composer to ask (a run started from the editor), the
		// person decides, exactly as for the caller's own agents.
		if (request.permissionChannel !== undefined) {
			progressLine(
				`ask: ${payload.toolId} — ${payload.summary} (waits for the person)`,
			);
			request.permissionChannel.emitAsk(payload);
			return;
		}

		const decision = request.allowTools.includes(payload.toolId)
			? 'allow'
			: 'deny';
		if (decision === 'deny') {
			denied.push({
				nodeId: payload.nodeId,
				toolId: payload.toolId,
				summary: payload.summary,
			});
		}
		progressLine(`${decision}: ${payload.toolId} — ${payload.summary}`);
		queueMicrotask(() => {
			session.permissionAsks.reply({
				runId: payload.runId,
				askId: payload.askId,
				decision,
			});
		});
	};
	const emitAskUserAsk = (payload: RunnerAskUserAskPayload): void => {
		if (request.onHold !== undefined) {
			pendingAsks.set(payload.askId, payload);
			progressLine(
				`ask_user (waits for the caller): ${payload.question}`,
			);
			return;
		}
		asks.push(payload.question);
		progressLine(`ask_user (auto-answered): ${payload.question}`);
		queueMicrotask(() => {
			session.askUserAsks.reply({
				runId: payload.runId,
				askId: payload.askId,
				text: NO_PERSON_ANSWER,
			});
		});
	};
	const lastPacks = new Map<string, unknown>();
	// The called workflow's own Langflower Tools wire is the bus. It edits
	// the called workflow and its file, never the caller's canvas.
	const requestLangflowerBus = createWorkflowToolsRequest({
		session,
		context,
		surface: innerToolsSurface(
			session,
			context,
			request.permissionChannel,
			request.refreshAfterInnerCompile,
		),
	});
	const starter = createSessionRunStarter({
		session,
		context,
		store,
		autosave: recorder.autosave,
		progress: recorder.progress,
		bindSession: request.keepSession,
		seedLiveContext: (runId: RunId) =>
			buildContextSeeds(
				session,
				context,
				runId,
				emitPermissionAsk,
				emitAskUserAsk,
				() => undefined,
				{
					requestLangflowerBus,
					...(request.caller !== undefined
						? { launchCaller: request.caller }
						: {}),
					getLiveWiredTools: (agentNodeId) =>
						getLiveWiredTools(session, agentNodeId, lastPacks),
					readSessionUpload: readBoundSessionUpload(session, store),
					stageSessionUpload: stageBoundSessionUpload(session, store),
					// A nested call carries the ask route up to the outer composer.
					callWorkflow: workflowCallCapability(
						context,
						[...(request.chain ?? []), request.workflowId],
						request.permissionChannel,
						request.refreshAfterInnerCompile,
						{
							callerFrom: (nodeId) =>
								directCallerOf(
									{
										session,
										langflowerConfigService:
											context.langflowerConfigService,
										emitPermissionAsk,
										emitPermissionAccepted: () => undefined,
									},
									nodeId,
								),
							reviewCommand: async (nodeId, command) => {
								const decision =
									await session.permissionAsks.reviewCommand?.(
										nodeId,
										command,
									);

								return decision === 'allow' ? 'allow' : 'deny';
							},
						},
					),
				},
			),
	});

	const started = await starter.push(
		{ ...pushed, nodeId: pushed.nodeId as NodeId },
		() => undefined,
	);
	if (started !== undefined && !started.ok) {
		await close();
		return refused(
			'message' in started ? started.message : 'The runner refused.',
		);
	}

	const sessionId =
		session.binding.kind === 'workflowSession'
			? session.binding.sessionId
			: undefined;
	const sessionLabel =
		sessionId === undefined
			? undefined
			: await store
					.read(request.workflowId, sessionId)
					.then((read) => (read.ok ? read.value.label : undefined));
	request.onStarted?.({
		...(sessionId !== undefined ? { sessionId } : {}),
		...(sessionLabel !== undefined ? { sessionLabel } : {}),
	});

	const quietMs = request.quietMs ?? 1000;
	const workflow = loaded.document;
	const waitingGates = (): readonly WaitingReviewGate[] =>
		waitingReviewGates(
			session.runtime.runner.eventLog,
			workflow,
			context.resolveDefinition,
		);
	const waitingQuestions = (): readonly WaitingQuestion[] =>
		[...pendingAsks.values()].map((ask) => ({
			nodeId: ask.nodeId,
			question: ask.question,
		}));

	type Ended =
		| 'done'
		| 'needs-input'
		| 'blocked'
		| 'suspended'
		| 'stalled'
		| 'timeout'
		| 'stopped';

	/** Push a waiting gate's button, the way the composer would. */
	const approve = (gate: WaitingReviewGate, portId: string): void => {
		approved.push(gate.label);
		progressLine(`approved: ${gate.label}`);
		const payload = replyPayload(context, workflow, {
			nodeId: gate.nodeId,
			portId,
		});
		if (!payload.ok) {
			firstError ??= payload.message;
			return;
		}
		void starter.push(
			{
				nodeId: gate.nodeId as NodeId,
				portId,
				payload: payload.payload,
			},
			() => undefined,
		);
	};
	let blockedGate: string | undefined;

	/** Wait until the run ends, or goes quiet at a gate or a question. */
	const waitForRun = async (signal: AbortSignal | undefined) => {
		let gates: readonly WaitingReviewGate[] = [];
		let timer: ReturnType<typeof setInterval> | undefined;
		const abort = { listener: (): void => undefined };
		const ended = await new Promise<Ended>((resolve) => {
			void settled.then(() => {
				resolve('done');
			});
			requestStall = () => {
				resolve('stalled');
			};
			if (stallReason !== undefined) {
				resolve('stalled');
			}
			abort.listener = () => {
				resolve('stopped');
			};
			if (signal?.aborted === true) {
				resolve('stopped');
			}
			signal?.addEventListener('abort', abort.listener, { once: true });
			timer = setInterval(() => {
				if (elapsed() >= request.timeoutMs) {
					resolve('timeout');
					return;
				}
				if (
					request.stallMs !== undefined &&
					Date.now() - lastEventAt >= request.stallMs
				) {
					noteStall('No progress from the called workflow.');
					progressLine('No progress from the called workflow.');
					resolve('stalled');
					return;
				}
				if (Date.now() - lastEventAt < quietMs) {
					return;
				}
				if (suspended !== undefined) {
					resolve('suspended');
					return;
				}
				gates = waitingGates();
				if (request.approveGates === true && gates.length > 0) {
					const buttons = gates.map((gate) => ({
						gate,
						portId: gate.replies.find(
							(reply) => reply.kind === 'button',
						)?.portId,
					}));
					const blocked = buttons.find(
						(entry) => entry.portId === undefined,
					);
					if (blocked !== undefined) {
						blockedGate = blocked.gate.label;
						resolve('blocked');
						return;
					}
					lastEventAt = Date.now();
					for (const entry of buttons) {
						approve(entry.gate, String(entry.portId));
					}
					return;
				}
				if (gates.length > 0 || pendingAsks.size > 0) {
					resolve('needs-input');
				}
			}, 100);
		});
		clearInterval(timer);
		signal?.removeEventListener('abort', abort.listener);
		return { ended, gates };
	};

	const outcomeOf = (
		ended: Ended,
		gates: readonly WaitingReviewGate[],
		note?: string,
	): WorkflowCallOutcome => {
		const questions = waitingQuestions();
		const shared = {
			...(finish !== undefined ? { finish } : {}),
			...(sessionId !== undefined ? { sessionId } : {}),
			...(sessionLabel !== undefined ? { sessionLabel } : {}),
			...(asks.length > 0 ? { asks } : {}),
			...(approved.length > 0 ? { approved } : {}),
			...(denied.length > 0 ? { denied } : {}),
			usage: usageOf(nodeStates),
			elapsedMs: elapsed(),
		};

		if (finish !== undefined) {
			return {
				status: 'finished',
				result: asText(finish.value),
				...shared,
			};
		}
		if (ended === 'needs-input') {
			const waits =
				request.onHold !== undefined
					? 'The run waits for an answer.'
					: sessionId === undefined
						? 'The run waits at a review gate. It ran without a session, so it cannot be continued.'
						: 'The run waits at a review gate.';
			return {
				status: 'needs-input',
				result: note ?? waits,
				gates,
				...(questions.length > 0 ? { questions } : {}),
				...shared,
			};
		}
		if (ended === 'blocked') {
			return {
				status: 'failed',
				result: `${String(blockedGate)} needs a person to reply, and a called workflow has none. Only gates with an Approve button are approved for it.`,
				...shared,
			};
		}
		if (ended === 'stopped') {
			return {
				status: 'stopped',
				result: 'The call was stopped.',
				...shared,
			};
		}
		if (ended === 'timeout') {
			return {
				status: 'timeout',
				result: `No Finish value after ${String(request.timeoutMs)} ms.`,
				...shared,
			};
		}
		if (ended === 'stalled') {
			return {
				status: 'stalled',
				result: stallReason ?? 'The called workflow made no progress.',
				...shared,
			};
		}
		return {
			status: 'failed',
			result:
				suspended ??
				firstError ??
				'The run ended without a Finish value.',
			...shared,
		};
	};

	let closed = false;
	const end = async (ended: Ended): Promise<void> => {
		if (closed) {
			return;
		}
		closed = true;
		if (ended !== 'done' && ended !== 'needs-input') {
			session.runtime.runner.interrupt('cancel');
		}
		await close();
	};

	/** Answer the question an inner agent waits on. */
	const answer = (
		reply: WorkflowCallReply,
	): { readonly ok: true } | Refusal => {
		const ask = [...pendingAsks.values()].find(
			(item) => item.nodeId === reply.nodeId,
		);
		if (ask === undefined) {
			return {
				ok: false,
				message: `${reply.nodeId} has no question waiting.`,
			};
		}
		pendingAsks.delete(ask.askId);
		session.askUserAsks.reply({
			runId: ask.runId,
			askId: ask.askId,
			text: reply.text,
		});
		return { ok: true };
	};

	const held: HeldWorkflowCall = {
		reply: async (reply, signal) => {
			if (closed) {
				return refused('This call has ended; start a new one.');
			}
			startedAt = Date.now();
			const answered = answer(reply);
			if (!answered.ok) {
				return outcomeOf('needs-input', [], answered.message);
			}
			lastEventAt = Date.now();
			const next = await waitForRun(signal);
			const outcome = outcomeOf(next.ended, next.gates);
			if (outcome.status !== 'needs-input') {
				await end(next.ended);
			}
			return outcome;
		},
		close: () => end('stopped'),
	};

	const first = await waitForRun(request.signal);
	const outcome = outcomeOf(first.ended, first.gates);
	if (outcome.status === 'needs-input' && request.onHold !== undefined) {
		request.onHold(held);
		return outcome;
	}
	await end(first.ended);
	return outcome;
};

/**
 * The `workflowCall` capability for nodes of a run of `chain`'s last
 * workflow: each call runs in this process with the caller's context, and
 * nested calls carry the chain. Inner review gates are approved (a called
 * workflow has no person for them) and permission asks are denied;
 * `ask_user` goes to the caller when it holds the call (`onHold`), else it
 * is answered for the agent.
 */
export type WorkflowCallHost = {
	readonly callerFrom?: (nodeId: string) => Promise<DirectCaller | undefined>;
	readonly reviewCommand?: (
		nodeId: string,
		command: string,
	) => Promise<'allow' | 'deny'>;
};

export const workflowCallCapability =
	(
		context: ServerContext,
		chain: readonly string[],
		channel?: CallPermissionChannel,
		refreshAfterInnerCompile?: (
			palette: CustomPaletteSnapshotPayload,
		) => void,
		host?: WorkflowCallHost,
	): CapabilityWorkflowCall =>
	async (call) => {
		const caller =
			call.callerNodeId !== undefined && host?.callerFrom !== undefined
				? await host.callerFrom(call.callerNodeId)
				: undefined;

		return callWorkflow(context, {
			workflowId: call.workflowId,
			input: { kind: 'task', text: call.task },
			keepSession: call.keepSession,
			allowTools: [],
			...(channel === undefined
				? {}
				: {
						permissionChannel: channel,
						...(refreshAfterInnerCompile !== undefined
							? { refreshAfterInnerCompile }
							: {}),
					}),
			timeoutMs: Infinity,
			stallMs: WORKFLOW_CALL_STALL_MS,
			...(call.onProgress !== undefined
				? { onProgress: call.onProgress }
				: {}),
			chain,
			...(caller !== undefined ? { caller } : {}),
			...(host?.reviewCommand !== undefined
				? { reviewCommand: host.reviewCommand }
				: {}),
			...(call.signal !== undefined ? { signal: call.signal } : {}),
			...(call.onStarted !== undefined
				? { onStarted: call.onStarted }
				: {}),
			...(call.onHold !== undefined ? { onHold: call.onHold } : {}),
			approveGates: true,
		});
	};

/** `langflower run`: a fresh context for the project, then one call. */
export const runWorkflowCall = async (
	request: WorkflowCallRequest & { readonly projectDir: string },
): Promise<WorkflowCallOutcome> =>
	callWorkflow(await createServerContext(request.projectDir), request);
