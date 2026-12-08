import {
	hitlControlsForNode,
	resolveHitlReplyPayload,
} from '@langflower/node-sdk';
import {
	foldLlmUsage,
	isLlmUsageRecord,
	type LlmUsageRecord,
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
import { Subscription } from 'rxjs';
import { hasLangflowerProject } from '../bootstrap/project-bootstrap.service.js';
import {
	readBoundSessionUpload,
	stageBoundSessionUpload,
} from '../bridge/bind-llm-context.js';
import { buildContextSeeds } from '../bridge/build-execution-context.js';
import { getLiveWiredTools } from '../bridge/get-live-wired-tools.js';
import { warmCustomPalette } from '../palette/warm-custom-palette.js';
import { createServerContext, type ServerContext } from '../server-context.js';
import { LangflowerSession } from '../session/langflower-session.js';
import { activateWorkflowInSession } from '../workflow/activate-workflow-in-session.js';
import {
	waitingReviewGates,
	type WaitingReviewGate,
} from '../workflow-sessions/parked-recovery.js';
import { createSessionRunStarter } from '../workflow-sessions/session-run-starter.js';
import { attachSessionRunRecorder } from '../workflow-sessions/session-run-recorder.js';
import { selectWorkflowSession } from '../workflow-sessions/workflow-session-actions.js';
import { isNonStreamingPortEvent } from '../workflow-sessions/workflow-session-run.js';
import { WorkflowSessionStore } from '../workflow-sessions/workflow-session-store.js';

const CHAT_INPUT_TYPE = 'common-chat-input';
const FINISH_TYPE = 'common-finish';
const CHAT_INPUT_PORT_ID = 'message';
const FINISH_VALUE_PORT_ID = 'value';

/** What `ask_user` hears in a run that has no person to ask. */
export const NO_PERSON_ANSWER =
	'No person is available in this run. Decide yourself and state what you assumed.';

/** How the call ended. The CLI maps each to its exit code. */
export type WorkflowCallStatus =
	'finished' | 'failed' | 'needs-input' | 'timeout' | 'refused';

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
	readonly projectDir: string;
	readonly workflowId: string;
	readonly input: WorkflowCallInput;
	/** Keep the run as a session (default on). Off writes nothing. */
	readonly keepSession: boolean;
	/** Tools whose permission `ask` is allowed; every other ask is denied. */
	readonly allowTools: readonly string[];
	readonly timeoutMs: number;
	/** How long the run must be silent before a waiting gate counts. */
	readonly quietMs?: number;
	/** Progress lines (start, asks, denials); the CLI writes them to stderr. */
	readonly onProgress?: (line: string) => void;
	/** Also report each settled output value (`node.port`) as progress. */
	readonly verbose?: boolean;
};

export type WorkflowCallDenial = {
	readonly nodeId: string;
	readonly toolId: string;
	readonly summary: string;
};

export type WorkflowCallOutcome = {
	readonly status: WorkflowCallStatus;
	/** The Finish value as text (`finished`), or why the call stopped. */
	readonly result: string;
	/** The raw Finish value, when one arrived. */
	readonly finish?: unknown;
	readonly sessionId?: string;
	readonly sessionLabel?: string;
	/** Review gates waiting for a decision (`needs-input`). */
	readonly gates?: readonly WaitingReviewGate[];
	/** `ask_user` questions answered with {@link NO_PERSON_ANSWER}. */
	readonly asks?: readonly string[];
	readonly denied?: readonly WorkflowCallDenial[];
	/** Total per provider and model. */
	readonly usage: readonly LlmUsageRecord[];
	readonly elapsedMs: number;
};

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

/** The value pushed for a `--reply`, built the way the composer builds it. */
const replyPayload = (
	context: ServerContext,
	document: WorkflowLoadedPayload,
	input: Extract<WorkflowCallInput, { kind: 'reply' }>,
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
				message: `${input.nodeId}.${input.portId} needs reply text (--text).`,
			};
};

/**
 * Run one workflow headless in this process and wait for it: the task goes
 * into its Chat Input, and the first Finish value is the result. A run that
 * goes quiet at a review gate returns `needs-input` with the gates; with a
 * kept session a later call continues it with a reply. No UI, no port.
 */
export const runWorkflowCall = async (
	request: WorkflowCallRequest,
): Promise<WorkflowCallOutcome> => {
	const startedAt = Date.now();
	const elapsed = (): number => Date.now() - startedAt;
	const progressLine = request.onProgress ?? (() => undefined);
	const context = await createServerContext(request.projectDir);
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

	await warmCustomPalette(context, process.stderr);
	const loaded = await context.workflowService.load({
		workflowId: request.workflowId,
	});
	if (!loaded.ok) {
		return refused(loaded.message);
	}

	const session = new LangflowerSession();
	const store = new WorkflowSessionStore(request.projectDir);
	const recorder = attachSessionRunRecorder({
		session,
		store,
		resolveDefinition: context.resolveDefinition,
	});
	const subscription = new Subscription();
	const close = async (): Promise<void> => {
		subscription.unsubscribe();
		await recorder.close();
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

	const finishIds = new Set(
		loaded.document.graph.nodes
			.filter((node) => node.type === FINISH_TYPE)
			.map((node) => node.id),
	);
	const nodeStates = new Map<string, unknown>();
	const asks: string[] = [];
	const denied: WorkflowCallDenial[] = [];
	let finish: { readonly value: unknown } | undefined;
	let firstError: string | undefined;
	let lastEventAt = Date.now();
	let settle: (() => void) | undefined;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});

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
				finishIds.has(String(event[1]))
			) {
				finish = { value: event[3].value };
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
				() =>
					Promise.reject(
						new Error(
							'Langflower tools are not available in a headless workflow call.',
						),
					),
				(agentNodeId) =>
					getLiveWiredTools(session, agentNodeId, lastPacks),
				readBoundSessionUpload(session, store),
				stageBoundSessionUpload(session, store),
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
	progressLine(
		`Started ${request.workflowId}${sessionId !== undefined ? ` (session ${sessionId})` : ''}`,
	);

	const quietMs = request.quietMs ?? 1000;
	const workflow = loaded.document;
	let gates: readonly WaitingReviewGate[] = [];
	let timer: ReturnType<typeof setInterval> | undefined;
	const ended = await new Promise<'done' | 'gates' | 'timeout'>((resolve) => {
		void settled.then(() => {
			resolve('done');
		});
		timer = setInterval(() => {
			if (elapsed() >= request.timeoutMs) {
				resolve('timeout');
				return;
			}
			if (Date.now() - lastEventAt < quietMs) {
				return;
			}
			gates = waitingReviewGates(
				session.runtime.runner.eventLog,
				workflow,
				context.resolveDefinition,
			);
			if (gates.length > 0) {
				resolve('gates');
			}
		}, 100);
	});
	clearInterval(timer);

	if (ended === 'timeout') {
		session.runtime.runner.interrupt('cancel');
	}

	const sessionLabel =
		sessionId === undefined
			? undefined
			: await store
					.read(request.workflowId, sessionId)
					.then((read) => (read.ok ? read.value.label : undefined));
	await close();

	const shared = {
		...(finish !== undefined ? { finish: finish.value } : {}),
		...(sessionId !== undefined ? { sessionId } : {}),
		...(sessionLabel !== undefined ? { sessionLabel } : {}),
		...(asks.length > 0 ? { asks } : {}),
		...(denied.length > 0 ? { denied } : {}),
		usage: usageOf(nodeStates),
		elapsedMs: elapsed(),
	};

	if (finish !== undefined) {
		return { status: 'finished', result: asText(finish.value), ...shared };
	}
	if (ended === 'gates') {
		return {
			status: 'needs-input',
			result:
				sessionId === undefined
					? 'The run waits at a review gate. It ran without a session, so it cannot be continued.'
					: 'The run waits at a review gate.',
			gates,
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
	return {
		status: 'failed',
		result: firstError ?? 'The run ended without a Finish value.',
		...shared,
	};
};
