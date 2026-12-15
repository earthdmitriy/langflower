import {
	type NodeId,
	type RunId,
	type RuntimeRunnerApi,
} from '@langflower/runtime';
import { buildWorkflowFingerprint } from '@langflower/shared/checkpoint/workflow-fingerprint.js';
import type {
	RunnerAskUserAskPayload,
	RunnerAskUserReplyPayload,
	RunnerPermissionAskPayload,
	RunnerPermissionReplyPayload,
	RunnerStartFailedPayload,
} from '@langflower/shared/types/langflower-config.js';
import type {
	WorkflowSessionResumeFailedCode,
	WorkflowSessionResumeRequestedPayload,
} from '@langflower/shared/types/workflow-session.js';
import { Subscription } from 'rxjs';
import type { RunProgressAccumulator } from '../checkpoint/run-progress-accumulator.js';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';
import { resetSessionExecutionFeed } from '../session/reset-session-execution-feed.js';
import type { WorkflowSessionAutosave } from '../workflow-sessions/workflow-session-autosave.js';
import {
	applyPointToSessionHead,
	beginSessionFeedRun,
	decidePointResume,
	logWorkflowSessionRestoreFailures,
} from '../workflow-sessions/workflow-session-run.js';
import { readWorkflowSessionSnapshots } from '../workflow-sessions/workflow-session-snapshots.js';
import type { WorkflowSessionStore } from '../workflow-sessions/workflow-session-store.js';
import {
	readBoundSessionUpload,
	stageBoundSessionUpload,
} from './bind-llm-context.js';
import { applyCompiledSnapshot } from './apply-compiled-snapshot.js';
import { buildContextSeeds } from './build-execution-context.js';
import { getLiveWiredTools } from './get-live-wired-tools.js';
import { createLangflowerToolsRpc } from './langflower-tools-rpc.js';
import { bridgeEmit, clientEmit } from './bridge-outbound.js';
import { findClientById } from './client-index.js';
import { isInboundEvent } from './inbound-guards.js';
import { createSessionRunStarter } from '../workflow-sessions/session-run-starter.js';
import { workflowCallCapability } from '../workflow-call/run-workflow-call.js';
import { directCallerOf } from '../workflow/edit/shell-command-gate.js';
import { CallPermissionRelay } from '../workflow-call/permission-channel.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';

/**
 * `runner.start` refuses a graph whose every cluster starts at a chat input:
 * those start with their first message.
 */
const chatEntryRefusal = (
	session: LangflowerSession,
): RunnerStartFailedPayload => {
	const inputs = session.runtime.editor
		.getNodes()
		.filter((node) => node.chatEntry === true)
		.map((node) => node.nodeId);
	return {
		code: 'chat-entry',
		message: `Every part of this workflow starts at a chat input (${inputs.join(', ')}). Send the first message with runner.hitl.event to that node's input instead.`,
	};
};

/**
 * When a run has no `stopsRun` node in scope, the appended finish sink (one per
 * terminal node) ends the run; no `output-emitted` "complete" signal is needed.
 */
export const wireRunnerHandlers = (
	bridge: LangflowerBridge,
	context: ServerContext,
	session: LangflowerSession,
	progress: RunProgressAccumulator,
	workflowSessions: WorkflowSessionStore,
	autosave: WorkflowSessionAutosave,
	flushSessionHead: () => Promise<void>,
): Subscription => {
	const subscription = new Subscription();
	// Permission asks of workflows this run calls: they reach the same
	// composer, and their replies come back through runner.permission.reply.
	const callPermissions = new CallPermissionRelay();

	const emitPermissionAsk = (payload: RunnerPermissionAskPayload): void => {
		bridgeEmit(bridge, 'runner.permission.ask', payload);
	};

	const emitPermissionAccepted = (
		payload: RunnerPermissionReplyPayload,
	): void => {
		bridgeEmit(bridge, 'runner.permission.accepted', payload);
	};

	const emitAskUserAsk = (payload: RunnerAskUserAskPayload): void => {
		bridgeEmit(bridge, 'runner.askUser.ask', payload);
	};

	const requestLangflowerBus = createLangflowerToolsRpc(
		bridge,
		session,
		context,
		{
			workflowSessions,
			autosave,
			// Same body as the browser interrupt handler below: stop the run,
			// drop progress, flush the session head, tell every tab. Used by
			// the agent's workflow.activate switch.
			stopRun: async () => {
				session.runtime.runner.interrupt('cancel');
				progress.clearActive();
				await session.killBackgroundTasks();
				try {
					await flushSessionHead();
				} catch {
					// The flush logs its own write failure. The client
					// still has to hear that the run stopped.
				}
				bridgeEmit(bridge, 'runner.interrupted', 'cancel');
			},
		},
	);

	const seedLiveContext = async (resolvedRunId: RunId) => {
		const lastPacks = new Map<string, unknown>();

		return buildContextSeeds(
			session,
			context,
			resolvedRunId,
			emitPermissionAsk,
			emitAskUserAsk,
			emitPermissionAccepted,
			{
				requestLangflowerBus,
				getLiveWiredTools: (agentNodeId) =>
					getLiveWiredTools(session, agentNodeId, lastPacks),
				readSessionUpload: readBoundSessionUpload(
					session,
					workflowSessions,
				),
				stageSessionUpload: stageBoundSessionUpload(
					session,
					workflowSessions,
				),
				callWorkflow: workflowCallCapability(
					context,
					session.activeWorkflowId === undefined
						? []
						: [session.activeWorkflowId],
					{
						emitAsk: emitPermissionAsk,
						emitAccepted: emitPermissionAccepted,
						relay: callPermissions,
					},
					// A called workflow's compile must not leave this canvas
					// with stale custom instances: re-swap them here.
					(palette) => {
						applyCompiledSnapshot(
							session,
							context,
							bridge,
							palette,
						);
						bridgeEmit(bridge, 'customPalette.snapshot', palette);
					},
					{
						callerFrom: (nodeId) =>
							directCallerOf(
								{
									session,
									langflowerConfigService:
										context.langflowerConfigService,
									emitPermissionAsk,
									emitPermissionAccepted,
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
		);
	};

	const starter = createSessionRunStarter({
		session,
		context,
		store: workflowSessions,
		autosave,
		progress,
		bindSession: true,
		seedLiveContext,
		onSessionFailed: (failure) => {
			bridgeEmit(bridge, 'workflowSession.action.failed', {
				code: failure.code,
				message: failure.message,
			});
		},
		onSessionBound: async () => {
			const snapshots = await readWorkflowSessionSnapshots(
				session,
				workflowSessions,
			);
			bridgeEmit(bridge, 'workflowSession.list.snapshot', snapshots.list);
			bridgeEmit(
				bridge,
				'workflowSession.current.snapshot',
				snapshots.current,
			);
			bridgeEmit(
				bridge,
				'executionFeed.snapshot',
				session.buildExecutionFeed(),
			);
		},
	});

	subscription.add(
		bridge['runner.start.requested'].subscribe((raw) => {
			void (async () => {
				if (
					!isInboundEvent<Parameters<RuntimeRunnerApi['start']>>(raw)
				) {
					return;
				}

				const connected = findClientById(bridge, raw.clientId);

				if (connected === undefined) {
					return;
				}

				const [clientInitialPayload, clientRunId] = raw.payload;
				const resolvedRunId = (clientRunId ??
					crypto.randomUUID()) as RunId;

				const result = await starter.begin({
					resolvedRunId,
					clientSeeds: clientInitialPayload,
					start: (seeds, id, nodeStates) =>
						session.runtime.runner.start(
							seeds,
							id,
							nodeStates === undefined
								? undefined
								: { nodeStates },
						),
					announce: (id) => bridgeEmit(bridge, 'runner.started', id),
				});

				if (!result.ok) {
					clientEmit(
						connected,
						'runner.start.failed',
						result.code === 'refused'
							? chatEntryRefusal(session)
							: { code: result.code, message: result.message },
					);
				}
			})();
		}),
	);

	subscription.add(
		bridge['runner.startNode.requested'].subscribe((raw) => {
			void (async () => {
				if (
					!isInboundEvent<Parameters<RuntimeRunnerApi['startNode']>>(
						raw,
					)
				) {
					return;
				}

				const connected = findClientById(bridge, raw.clientId);

				if (connected === undefined) {
					return;
				}

				const [nodeId, clientInitialPayload, clientRunId] = raw.payload;
				const resolvedRunId = (clientRunId ??
					crypto.randomUUID()) as RunId;

				const result = await starter.begin({
					resolvedRunId,
					clientSeeds: clientInitialPayload,
					start: (seeds, id, nodeStates) =>
						session.runtime.runner.startNode(
							nodeId,
							seeds,
							id,
							nodeStates === undefined
								? undefined
								: { nodeStates },
						),
					announce: (id) =>
						bridgeEmit(bridge, 'runner.startNode.started', id),
				});

				if (!result.ok) {
					clientEmit(
						connected,
						'runner.start.failed',
						result.code === 'refused'
							? {
									code: 'missing-node',
									message: `There is no node ${nodeId} to start from.`,
								}
							: { code: result.code, message: result.message },
					);
				}
			})();
		}),
	);

	subscription.add(
		bridge['runner.interrupt.requested'].subscribe((raw) => {
			void (async () => {
				if (
					!isInboundEvent<
						Parameters<RuntimeRunnerApi['interrupt']>[0]
					>(raw)
				) {
					return;
				}

				const connected = findClientById(bridge, raw.clientId);

				if (connected === undefined) {
					return;
				}

				session.runtime.runner.interrupt(raw.payload);
				progress.clearActive();
				await session.killBackgroundTasks();
				try {
					await flushSessionHead();
				} catch {
					// The flush logs its own write failure. The client
					// still has to hear that the run stopped.
				}
				bridgeEmit(bridge, 'runner.interrupted', raw.payload);
			})();
		}),
	);

	subscription.add(
		bridge['runner.resume.requested'].subscribe((raw) => {
			void (async () => {
				if (
					!isInboundEvent<WorkflowSessionResumeRequestedPayload>(raw)
				) {
					return;
				}

				const connected = findClientById(bridge, raw.clientId);

				if (connected === undefined) {
					return;
				}

				const pointId = raw.payload.pointId;

				const fail = (
					code: WorkflowSessionResumeFailedCode,
					message: string,
				): void => {
					clientEmit(connected, 'runner.resume.failed', {
						code,
						message,
						pointId,
					});
				};

				const workflow = session.activeWorkflow;
				const bound = session.binding.kind === 'workflowSession';
				const workflowId = session.activeWorkflowId;

				if (
					!bound ||
					workflow === null ||
					workflowId === undefined ||
					session.binding.kind !== 'workflowSession'
				) {
					const decision = decidePointResume({
						busy: starter.isBusy(),
						bound: false,
						corrupt: false,
						point: undefined,
						currentFingerprint: '',
					});

					if (!decision.ok) {
						fail(decision.code, decision.message);
					}

					return;
				}

				const sessionId = session.binding.sessionId;
				const loaded = await workflowSessions.read(
					workflowId,
					sessionId,
				);
				const fingerprint = buildWorkflowFingerprint(
					workflow.graph.nodes,
					workflow.graph.edges,
				);
				const point = loaded.ok
					? loaded.value.points.find(
							(entry) => entry.pointId === pointId,
						)
					: undefined;
				const decision = decidePointResume({
					busy: starter.isBusy(),
					bound: true,
					corrupt: !loaded.ok && loaded.code === 'CORRUPT',
					...(!loaded.ok ? { corruptMessage: loaded.message } : {}),
					point,
					currentFingerprint: fingerprint,
				});

				if (!decision.ok) {
					fail(decision.code, decision.message);
					return;
				}

				await starter.hold(async (markStarted) => {
					const chosen = decision.point;
					const slice = await workflowSessions.readFeedSlice(
						workflowId,
						sessionId,
						chosen.runOffset,
						chosen.feedOffset,
					);
					const resumedFeed = slice.ok ? slice.value : null;
					session.runtime.runner.seedEventLog(
						resumedFeed?.events ?? [],
					);
					bridgeEmit(bridge, 'executionFeed.snapshot', resumedFeed);
					session.runnerStatus = 'running';

					const contextSeeds = await seedLiveContext(
						chosen.runId as RunId,
					);
					progress.hydrate({
						runId: chosen.runId,
						completedNodeIds: chosen.completedNodeIds,
						outputSnapshots: chosen.outputSnapshots,
					});

					const outputSnapshots: Record<
						string,
						Record<string, unknown>
					> = {};

					for (const [nodeId, ports] of Object.entries(
						chosen.outputSnapshots,
					)) {
						outputSnapshots[nodeId] = Object.fromEntries(
							Object.entries(ports).map(([port, snap]) => [
								port,
								snap.value,
							]),
						);
					}

					const resumed = session.runtime.runner.resume({
						runId: chosen.runId as RunId,
						completedNodeIds: chosen.completedNodeIds as NodeId[],
						outputSnapshots,
						initialPayload: contextSeeds,
						nodeStates: chosen.nodeStates,
					});

					if (resumed === false) {
						fail('BUSY', 'Runner rejected resume');
						return;
					}

					markStarted();
					session.runId = resumed;
					await applyPointToSessionHead(
						session,
						workflowSessions,
						chosen,
					);
					logWorkflowSessionRestoreFailures(session);
					bridgeEmit(bridge, 'runner.resume.started', resumed);
				});
			})();
		}),
	);

	subscription.add(
		bridge['runner.hitl.event'].subscribe((raw) => {
			void (async () => {
				if (
					!isInboundEvent<
						Parameters<RuntimeRunnerApi['pushIntoInput']>[0]
					>(raw)
				) {
					return;
				}

				const connected = findClientById(bridge, raw.clientId);

				if (connected === undefined) {
					return;
				}

				await starter.push(raw.payload, (id) =>
					bridgeEmit(bridge, 'runner.started', id),
				);
			})();
		}),
	);

	subscription.add(
		bridge['runner.permission.reply'].subscribe((raw) => {
			if (!isInboundEvent<RunnerPermissionReplyPayload>(raw)) {
				return;
			}

			const connected = findClientById(bridge, raw.clientId);

			if (connected === undefined) {
				return;
			}

			if (session.permissionAsks.reply(raw.payload)) {
				bridgeEmit(bridge, 'runner.permission.accepted', raw.payload);
				return;
			}

			// An outer agent is not waiting: a workflow this run called is.
			if (callPermissions.reply(raw.payload)) {
				bridgeEmit(bridge, 'runner.permission.accepted', raw.payload);
			}
		}),
	);

	subscription.add(
		bridge['runner.askUser.reply'].subscribe((raw) => {
			if (!isInboundEvent<RunnerAskUserReplyPayload>(raw)) {
				return;
			}

			const connected = findClientById(bridge, raw.clientId);

			if (connected === undefined) {
				return;
			}

			if (session.askUserAsks.reply(raw.payload)) {
				bridgeEmit(bridge, 'runner.askUser.accepted', raw.payload);
			}
		}),
	);

	subscription.add(
		bridge['runner.executionFeed.clear.requested'].subscribe((raw) => {
			if (!isInboundEvent<Record<string, never>>(raw)) {
				return;
			}

			// Clear is only allowed after a run settles — wiping the log mid-run
			// also wiped canvas chrome (shared executionFeed.snapshot).
			if (session.runnerStatus === 'running') {
				return;
			}

			resetSessionExecutionFeed(session);

			if (session.binding.kind === 'workflowSession') {
				session.boundFeedSnapshot = null;
				session.feedMarkerRunId = undefined;
				session.feedPersistedEvents = 0;
				session.runId = undefined;
				const workflowId = session.activeWorkflowId;

				if (workflowId !== undefined) {
					void beginSessionFeedRun(
						session,
						workflowSessions,
						crypto.randomUUID(),
					);
				}
			}

			// Re-broadcast the (now empty) feed to every tab.
			bridgeEmit(
				bridge,
				'executionFeed.snapshot',
				session.buildExecutionFeed(),
			);
		}),
	);

	return subscription;
};
