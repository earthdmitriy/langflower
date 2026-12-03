import type { HitlUploadedFile } from '../define-reactive-node/hitl-config.js';
import type { PortMeta } from '../define-reactive-node/port-meta.js';
import type { StatefulObservable } from '@rx-evo/stateful-observable';
import type { ToolHandle } from '../define-tool-registrations/tool-handle.js';
import { TOOL_HANDLE_WIRE_TYPE } from '../define-tool-registrations/tool-handle.js';
import type {
	configureOutput,
	InputConfig,
	makeInput,
	OutputConfig,
} from '../define-reactive-node/io-helpers.js';
import {
	STEER_CONTROL_PORT_ID,
	type SteerControlPayload,
} from './steer-control.js';
import {
	FOREMAN_HANDLE_WIRE_TYPE,
	FOREMAN_PORT_ID,
	type ForemanPortValue,
} from './foreman.js';
import type { LlmRecoveryNotice } from './recovery-notice.js';
import { RECOVERY_PORT_ID } from './recovery-notice.js';
import type { LlmUsageRecord } from './usage-record.js';
import { USAGE_PORT_ID } from './usage-record.js';

/** Port ids that every LLM-class node must expose (inventory + observability). */
export const LLM_INVENTORY_INPUT_PORT_IDS = [
	'tools',
	STEER_CONTROL_PORT_ID,
	FOREMAN_PORT_ID,
] as const;

export const LLM_INVENTORY_OUTPUT_PORT_IDS = ['toolLog', 'recovery'] as const;

/**
 * Output ids an author may not declare. `usage` is optional: a node that does
 * not pass `usage$` has no such port and reports no consumption.
 */
export const LLM_RESERVED_OUTPUT_PORT_IDS = [
	...LLM_INVENTORY_OUTPUT_PORT_IDS,
	USAGE_PORT_ID,
] as const;

/**
 * Inspector toggle of every LLM node: its streaming ports stay out of the
 * work log. Display only; the ports emit as usual.
 */
export const MUTE_STREAMING_PARAM = 'muteStreaming' as const;

/** Where one tool call is: arguments streaming, executing, or finished. */
export type ToolLogStatus = 'generating' | 'running' | 'done';

/**
 * One line about one tool call. Lines with the same `callId` describe the
 * same call as it moves `generating` → `running` → `done`; a reader keeps
 * one row per `callId`.
 */
export type ToolLogEntry = {
	readonly callId: string;
	readonly status: ToolLogStatus;
	readonly text: string;
	readonly files?: readonly HitlUploadedFile[];
};

/**
 * `toolLog` port value. A string is a text line with no call (notices,
 * pause, handover). When a call-less line staged files, the line rides on
 * `text` and the refs ride on `files`. A line about one tool call is a
 * {@link ToolLogEntry}.
 */
export type ToolLogFeedValue =
	| string
	| {
			readonly text: string;
			readonly files: readonly HitlUploadedFile[];
	  }
	| ToolLogEntry;

const TOOL_LOG_STATUSES: readonly string[] = ['generating', 'running', 'done'];

export const isToolLogEntry = (value: unknown): value is ToolLogEntry => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}

	const record = value as Record<string, unknown>;
	return (
		typeof record['callId'] === 'string' &&
		typeof record['text'] === 'string' &&
		typeof record['status'] === 'string' &&
		TOOL_LOG_STATUSES.includes(record['status'])
	);
};

export type LlmInventoryInputs = {
	readonly tools: InputConfig;
	/** Soft Pause / Steer (ADR-032) — hidden + HITL textarea. */
	readonly steerControl: InputConfig;
	/** Foreman handle; `false` when no Foreman is wired. */
	readonly foreman: InputConfig;
	/** Ordered list for `inputs: [...]` spreads. */
	readonly inputs: readonly InputConfig[];
};

export type LlmInventoryOutputStreams = {
	readonly toolLog$: StatefulObservable<
		ToolLogFeedValue,
		unknown,
		PortMeta | undefined
	>;
	readonly recovery$: StatefulObservable<
		LlmRecoveryNotice,
		unknown,
		PortMeta | undefined
	>;
	/** One record per provider completion. Omit and the node has no `usage` port. */
	readonly usage$?: StatefulObservable<
		LlmUsageRecord,
		unknown,
		PortMeta | undefined
	>;
};

/**
 * Create the shared LLM inventory inputs. Authors may extend with role ports
 * but must not omit these.
 */
export const defaultLlmInventoryInputs = (
	make: typeof makeInput,
): LlmInventoryInputs => {
	const tools = make<readonly ToolHandle[]>('tools', {
		name: 'tools',
		description:
			'Tools this agent may call. Wire any number of tool nodes, MCP servers, skills or Sub-Agents here; all connected tools are offered to the model together.',
		wireType: TOOL_HANDLE_WIRE_TYPE,
		multi: 'combine',
		defaultValue: [],
	});
	const steerControl = make<SteerControlPayload>(STEER_CONTROL_PORT_ID, {
		name: 'steer',
		wireType: 'any',
		hidden: true,
		// Must stay `single` (default): `RuntimeRunner.pushIntoInput` rejects
		// `multi: 'merge'` — ADR-032 Pause/Steer would never reach the tool loop.
		// No defaultValue — `null` breaks StatefulObservable `isSuccess`
		// (`null.state` throw) once the tool loop subscribes to value$.
		hitl: {
			title: 'Steer',
			kind: 'textarea',
			submitLabel: 'Send',
			placeholder: 'Correction for this agent turn…',
		},
	});

	const foreman = make<ForemanPortValue>(FOREMAN_PORT_ID, {
		name: 'foreman',
		description:
			'Wire a Foreman here to let it watch this agent, pause and steer it, and accept its final answers. Leave it empty for an agent only the operator controls.',
		wireType: FOREMAN_HANDLE_WIRE_TYPE,
		// `false`, not `null`: an unwired input without a default stalls
		// `combineInputs`, and `null` breaks StatefulObservable (foreman P0.1).
		defaultValue: false,
	});

	return {
		tools,
		steerControl,
		foreman,
		inputs: [tools, steerControl, foreman],
	};
};

/**
 * Configure the shared LLM inventory outputs (`toolLog`, `recovery`, and
 * `usage` when the node supplies it).
 */
export const defaultLlmInventoryOutputs = (
	configure: typeof configureOutput,
	streams: LlmInventoryOutputStreams,
): readonly OutputConfig[] => [
	configure('toolLog', streams.toolLog$, {
		description:
			'Log of tool calls and their results, streamed while the agent works.',
		wireType: 'string',
		feed: { role: 'tool', streaming: true },
	}),
	configure(RECOVERY_PORT_ID, streams.recovery$, {
		wireType: 'any',
		// Feed-only — canvas and palette skip hidden outputs.
		hidden: true,
		feed: { role: 'recovery', streaming: true },
	}),
	...(streams.usage$ !== undefined
		? [
				configure(USAGE_PORT_ID, streams.usage$, {
					description:
						'Token consumption of each model call: provider, model, input and output tokens. Counts are null when the provider reports none.',
					wireType: 'any',
					// Not in the work log: eval reads these from the session file.
					feed: { role: 'none' },
				}),
			]
		: []),
];
