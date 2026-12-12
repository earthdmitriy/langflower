import { STEER_CONTROL_PORT_ID } from '../define-llm-node/steer-control.js';
import type { HitlInputConfig, HitlUploadedFile } from './hitl-config.js';
import type { WireTypeSpec } from './port-meta.js';

/** One HITL control on a node: what a person (or a caller) can reply with. */
export type HitlControlProjection = {
	readonly nodeId: string;
	readonly portId: string;
	readonly config: HitlInputConfig;
	/**
	 * The textarea takes files next to the text: its input accepts a
	 * `user-turn`, or it is Steer.
	 */
	readonly acceptsFiles?: boolean;
};

/** The input fields the HITL readings need; palette and runtime both fit. */
export type HitlInputShape = {
	readonly portId: string | symbol;
	readonly hitl?: HitlInputConfig;
	readonly wireType?: WireTypeSpec | symbol;
};

export type HitlDefinitionShape = {
	readonly inputsConfigs: readonly HitlInputShape[];
};

/**
 * Every HITL-marked input on a node, rendered together so the person
 * chooses the feedback type. `[]` when the node has no `hitl` inputs.
 * Includes ADR-032 `steerControl`.
 */
export const hitlControlsForNode = (
	nodeId: string,
	definition: HitlDefinitionShape,
): readonly HitlControlProjection[] =>
	definition.inputsConfigs
		.filter(
			(
				entry,
			): entry is HitlInputShape & {
				readonly portId: string;
				readonly hitl: HitlInputConfig;
			} => typeof entry.portId === 'string' && entry.hitl !== undefined,
		)
		.map((entry) => ({
			nodeId,
			portId: entry.portId,
			config: entry.hitl,
			acceptsFiles:
				entry.portId === STEER_CONTROL_PORT_ID ||
				(typeof entry.wireType !== 'symbol' &&
					[entry.wireType ?? 'any'].flat().includes('user-turn')),
		}));

/**
 * HITL gate controls only: excludes inventory `steerControl` (ADR-032).
 * Soft Pause opens through a payload-aware fold, not an ordinary input.
 */
export const gateHitlControlsForNode = (
	nodeId: string,
	definition: HitlDefinitionShape,
): readonly HitlControlProjection[] =>
	hitlControlsForNode(nodeId, definition).filter(
		(control) => control.portId !== STEER_CONTROL_PORT_ID,
	);

/**
 * True when a value emitted on any output of the node closes its await:
 * one of its gate HITL controls sets `closeOnOutput` (work that can
 * finish without a human reply, e.g. Steer on a test gate).
 */
export const hitlClosesOnOutput = (definition: HitlDefinitionShape): boolean =>
	definition.inputsConfigs.some(
		(entry) =>
			entry.portId !== STEER_CONTROL_PORT_ID &&
			entry.hitl?.closeOnOutput === true,
	);

export const isSteerControlTextarea = (entry: HitlControlProjection): boolean =>
	entry.portId === STEER_CONTROL_PORT_ID && entry.config.kind === 'textarea';

/**
 * A textarea takes files next to the text when its input accepts a
 * `user-turn` (Chat Input, Chat Loop, Review Gate request-changes) or it is
 * Steer or the `ask_user` reply.
 */
export const textareaAcceptsFiles = (entry: HitlControlProjection): boolean =>
	entry.config.kind === 'textarea' && entry.acceptsFiles === true;

/**
 * The payload a reply on one HITL control sends. A button sends its
 * payload. Empty textarea text sends nothing. A textarea that takes files
 * sends `{ text, files }` (Steer wraps it as `{ kind: 'steer', text, files }`);
 * any other textarea sends the string. The composer and `langflower run
 * --reply` both build replies here.
 */
export const resolveHitlReplyPayload = (
	entry: HitlControlProjection,
	draft: string,
	files: readonly HitlUploadedFile[] = [],
):
	| { readonly ok: true; readonly payload: unknown }
	| { readonly ok: false } => {
	if (entry.config.kind === 'button') {
		return { ok: true, payload: entry.config.payload };
	}
	if (entry.config.kind === 'textarea') {
		const text = draft.trim();
		if (text.length === 0) {
			return { ok: false };
		}
		if (isSteerControlTextarea(entry)) {
			return {
				ok: true,
				payload: { kind: 'steer' as const, text, files },
			};
		}
		if (textareaAcceptsFiles(entry)) {
			return { ok: true, payload: { text, files } };
		}
		return { ok: true, payload: text };
	}
	return { ok: false };
};
