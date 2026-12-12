import { waitBusEvent } from '@langflower/shared/langflower-ws-waits';
import type { McpToolDefinition } from './build-tool-catalog.js';
import type { BridgeSession } from './create-bridge-session.js';
import type { InstanceSessionPool } from './instance-session-pool.js';
import {
	resolveLoadFailedPredicate,
	resolveResumeFailedPredicate,
	resolveWaitPredicate,
	type WaitPredicate,
} from './intent-wait-predicate.js';
import {
	OBSERVE_EVENT_KEYS,
	type ObserveEventKey,
} from './mcp-exposure-policy.js';
import { resolveWaitEventMode } from './wait-event-mode.js';
import { emitClientIntent, observeEvent$ } from './ws-client-access.js';

export type ToolCallResult = {
	readonly ok: boolean;
	readonly text: string;
};

const jsonText = (value: unknown): string => JSON.stringify(value, null, 2);

const asObserveEventKey = (event: string): ObserveEventKey => {
	if (!(OBSERVE_EVENT_KEYS as readonly string[]).includes(event)) {
		throw new Error(`Unknown inbound bus event: ${event}`);
	}
	return event as ObserveEventKey;
};

/**
 * The failure fact of an intent that the server can refuse. Load and resume
 * failures are unicast with an id to match; session actions and starts are
 * unicast to this client, so any frame is ours.
 */
const failureWaitOf = (
	intent: string,
	payload: unknown,
):
	| { readonly event: ObserveEventKey; readonly predicate?: WaitPredicate }
	| undefined => {
	if (intent === 'workflow.load.requested') {
		const predicate = resolveLoadFailedPredicate(payload);
		return {
			event: 'workflow.load.failed',
			...(predicate !== undefined ? { predicate } : {}),
		};
	}
	if (intent === 'runner.resume.requested') {
		const predicate = resolveResumeFailedPredicate(payload);
		return {
			event: 'runner.resume.failed',
			...(predicate !== undefined ? { predicate } : {}),
		};
	}
	if (
		intent === 'runner.start.requested' ||
		intent === 'runner.startNode.requested'
	) {
		return { event: 'runner.start.failed' };
	}
	if (intent.startsWith('workflowSession.')) {
		return { event: 'workflowSession.action.failed' };
	}
	return undefined;
};

const busArgs = (
	args: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> =>
	Object.fromEntries(
		Object.entries(args).filter(
			([key]) => key !== 'instanceId' && key !== 'projectPath',
		),
	);

const emitAction = async (
	session: BridgeSession,
	tool: McpToolDefinition,
	args: Readonly<Record<string, unknown>>,
): Promise<ToolCallResult> => {
	if (tool.intent === undefined) {
		return { ok: false, text: 'Action tool missing intent.' };
	}

	await session.ensureReady();

	const payload = busArgs(args)['payload'];
	const timeoutMs =
		typeof args['timeoutMs'] === 'number' ? args['timeoutMs'] : 30_000;
	const waitEvent = tool.waitEvent;

	const emit = (): ToolCallResult | null => {
		try {
			emitClientIntent(session.client, tool.intent!, payload);
			return null;
		} catch (error: unknown) {
			return {
				ok: false,
				text:
					error instanceof Error
						? error.message
						: `Unknown outbound intent: ${tool.intent}`,
			};
		}
	};

	if (waitEvent === null || waitEvent === undefined) {
		const failed = emit();
		if (failed !== null) {
			return failed;
		}
		return {
			ok: true,
			text: jsonText({
				emitted: tool.intent,
				payload,
				wait: null,
			}),
		};
	}

	const predicate = resolveWaitPredicate(tool.intent, payload);

	// An intent that can be refused: race its failure fact so agents do not
	// wait out the timeout on the success-only event.
	const failure = failureWaitOf(tool.intent, payload);
	if (failure !== undefined) {
		const succeeded = waitBusEvent(
			observeEvent$(session.client, asObserveEventKey(waitEvent)),
			{
				timeoutMs,
				...(predicate !== undefined ? { predicate } : {}),
			},
		).then((result) => ({ failed: false as const, result }));
		const failed = waitBusEvent(
			observeEvent$(session.client, failure.event),
			{
				timeoutMs,
				...(failure.predicate !== undefined
					? { predicate: failure.predicate }
					: {}),
			},
		).then((result) => ({ failed: true as const, result }));
		// The losing arm still times out — swallow so the race does not leave
		// an unhandled rejection after the winner settles.
		void succeeded.catch(() => undefined);
		void failed.catch(() => undefined);
		const emitFailed = emit();
		if (emitFailed !== null) {
			return emitFailed;
		}
		const raced = await Promise.race([succeeded, failed]);
		return {
			ok: !raced.failed,
			text: jsonText({
				emitted: tool.intent,
				waitEvent: raced.failed ? failure.event : waitEvent,
				result: raced.result,
			}),
		};
	}

	const resultPromise = waitBusEvent(
		observeEvent$(session.client, asObserveEventKey(waitEvent)),
		{
			timeoutMs,
			...(predicate !== undefined ? { predicate } : {}),
		},
	);
	const failed = emit();
	if (failed !== null) {
		return failed;
	}
	const result = await resultPromise;

	return {
		ok: true,
		text: jsonText({
			emitted: tool.intent,
			waitEvent,
			result,
		}),
	};
};

const handleCurated = async (
	session: BridgeSession | undefined,
	toolName: string,
	args: Readonly<Record<string, unknown>>,
	pool: InstanceSessionPool,
): Promise<ToolCallResult> => {
	switch (toolName) {
		case 'list_instances': {
			const projectPath =
				typeof args['projectPath'] === 'string'
					? args['projectPath']
					: undefined;
			const instances = await pool.list(projectPath);
			return { ok: true, text: jsonText({ instances }) };
		}
		case 'ensure_connected': {
			if (session === undefined) {
				return { ok: false, text: 'instanceId is required.' };
			}
			await session.ensureReady();
			return {
				ok: true,
				text: jsonText({
					wsUrl: session.wsUrl,
					status: 'ready',
				}),
			};
		}
		case 'wait_event': {
			if (session === undefined) {
				return { ok: false, text: 'instanceId is required.' };
			}
			await session.ensureReady();
			const event = args['event'];
			if (typeof event !== 'string') {
				return { ok: false, text: 'event must be a string' };
			}
			if (!(OBSERVE_EVENT_KEYS as readonly string[]).includes(event)) {
				return {
					ok: false,
					text: `event not in observe allowlist: ${event}`,
				};
			}

			const mode = resolveWaitEventMode(args);
			const timeoutMs =
				typeof args['timeoutMs'] === 'number'
					? args['timeoutMs']
					: mode === 'next'
						? 10_000
						: 15_000;

			if (mode === 'latest') {
				const cached = session.getCachedEvent(event);
				if (cached !== undefined) {
					return {
						ok: true,
						text: jsonText({
							event,
							mode,
							result: cached,
							fromCache: true,
							seq: session.getEventSeq(event),
						}),
					};
				}
			}

			const seqBefore = session.getEventSeq(event);
			const result = await session.waitForEventSeq(
				event,
				seqBefore,
				timeoutMs,
			);
			return {
				ok: true,
				text: jsonText({
					event,
					mode,
					result,
					fromCache: false,
					seq: session.getEventSeq(event),
				}),
			};
		}
		case 'get_execution_feed_tail': {
			if (session === undefined) {
				return { ok: false, text: 'instanceId is required.' };
			}
			await session.ensureReady();
			const limit =
				typeof args['limit'] === 'number' && args['limit'] > 0
					? Math.floor(args['limit'])
					: 20;

			return {
				ok: true,
				text: jsonText(session.getLiveFeedTail(limit)),
			};
		}
		default:
			return { ok: false, text: `Unknown curated tool: ${toolName}` };
	}
};

const instanceIdOf = (
	args: Readonly<Record<string, unknown>>,
): string | undefined => {
	const instanceId = args['instanceId'];
	return typeof instanceId === 'string' && instanceId.length > 0
		? instanceId
		: undefined;
};

export const handleToolCall = async (
	pool: InstanceSessionPool,
	toolsByName: ReadonlyMap<string, McpToolDefinition>,
	name: string,
	rawArgs: unknown,
): Promise<ToolCallResult> => {
	const tool = toolsByName.get(name);

	if (tool === undefined) {
		return { ok: false, text: `Unknown tool: ${name}` };
	}

	const args: Readonly<Record<string, unknown>> =
		rawArgs !== null && typeof rawArgs === 'object'
			? (rawArgs as Record<string, unknown>)
			: {};

	try {
		if (tool.name === 'list_instances') {
			return await handleCurated(undefined, tool.name, args, pool);
		}

		const instanceId = instanceIdOf(args);
		if (instanceId === undefined) {
			return {
				ok: false,
				text: 'instanceId is required. Call list_instances.',
			};
		}

		const projectPath =
			typeof args['projectPath'] === 'string'
				? args['projectPath']
				: undefined;
		const session = await pool.sessionFor(instanceId, projectPath);

		if (tool.kind === 'action') {
			return await emitAction(session, tool, args);
		}

		return await handleCurated(session, tool.name, args, pool);
	} catch (error) {
		return {
			ok: false,
			text: error instanceof Error ? error.message : String(error),
		};
	}
};
