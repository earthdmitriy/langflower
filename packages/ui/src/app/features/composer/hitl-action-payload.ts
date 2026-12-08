import {
	isSteerControlTextarea,
	resolveHitlReplyPayload,
	type HitlControlProjection,
	type HitlUploadedFile,
} from '@langflower/node-sdk';
import { STEER_CONTROL_PORT_ID } from '@langflower/node-sdk/llm';

export type ComposerPayloadOptions = {
	readonly files?: readonly HitlUploadedFile[];
	/**
	 * Files selected in the composer and not yet uploaded. Empty steer
	 * text with a selection does not resume and does not POST.
	 */
	readonly pendingAttachmentCount?: number;
};

/** Continue on Steer — retry the checkpoint with no new user text. */
export const steerResumePayload = (): { readonly kind: 'resume' } => ({
	kind: 'resume',
});

/**
 * String drafts on `steerControl` become `{ kind: 'steer', text, files }`.
 * Object payloads (`{ kind: 'resume' }` and a steer object) pass through.
 */
export const wrapSteerHitlPayload = (
	portId: string,
	rawPayload: unknown,
): unknown =>
	portId === STEER_CONTROL_PORT_ID && typeof rawPayload === 'string'
		? { kind: 'steer' as const, text: rawPayload, files: [] }
		: rawPayload;

/**
 * Enter on an empty Steer textarea continues without text.
 * A non-empty draft still Sends; other controls keep their own rules.
 */
export const resolveComposerEnterPayload = (
	entry: HitlControlProjection,
	draft: string,
	options: ComposerPayloadOptions = {},
):
	| { readonly ok: true; readonly payload: unknown }
	| { readonly ok: false } => {
	if (isSteerControlTextarea(entry) && draft.trim().length === 0) {
		const selected =
			(options.pendingAttachmentCount ?? 0) > 0 ||
			(options.files?.length ?? 0) > 0;
		if (selected) {
			return { ok: false };
		}
		return { ok: true, payload: steerResumePayload() };
	}
	return resolveHitlReplyPayload(entry, draft, options.files);
};
