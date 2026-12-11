import type {
	RunnerPermissionAskPayload,
	RunnerPermissionReplyPayload,
} from '@langflower/shared/types/langflower-config.js';

/**
 * Permission `ask` inside a workflow call reaches the person at the only
 * composer there is — the outer run's. The inner run keeps its own
 * `PendingPermissionAsks` (whose `reply` checks the payload's `runId`, so two
 * calls never take each other's answers); the bridge asks the outer session
 * first, then every live call here.
 */
export class CallPermissionRelay {
	private readonly sinks = new Set<
		(payload: RunnerPermissionReplyPayload) => boolean
	>();

	/** Route one call's replies here until the returned function is called. */
	subscribe = (
		sink: (payload: RunnerPermissionReplyPayload) => boolean,
	): (() => void) => {
		this.sinks.add(sink);
		return () => {
			this.sinks.delete(sink);
		};
	};

	/** `true` when a live call took the reply. */
	reply = (payload: RunnerPermissionReplyPayload): boolean => {
		for (const sink of [...this.sinks]) {
			if (sink(payload)) {
				return true;
			}
		}
		return false;
	};

	close = (): void => {
		this.sinks.clear();
	};
}

/** How one inner run asks outward; the caller's bridge supplies it. */
export type CallPermissionChannel = {
	/** Send the ask to the person (already the `runner.permission.ask` shape). */
	readonly emitAsk: (payload: RunnerPermissionAskPayload) => void;
	/** Tell every tab the person answered. */
	readonly emitAccepted: (payload: RunnerPermissionReplyPayload) => void;
	readonly relay: CallPermissionRelay;
};
