import { waitBusEvent } from '@langflower/shared/langflower-ws-waits';
import type {
	CustomPaletteSnapshotPayload,
	CustomPaletteUpdateRequestedPayload,
} from '@langflower/shared/types/langflower-custom-palette.js';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';
import type { LangflowerBusRequest } from '@langflower/common-nodes/run-host-services';
import type { LangflowerBridge } from './langflower-bridge.types.js';

/** In-process bus intents the Langflower Tools pack may emit. */
const LANGFLOWER_TOOLS_INTENTS = [
	'customPalette.update.requested',
	'editor.arrange.requested',
] as const;

type LangflowerToolsIntent = (typeof LANGFLOWER_TOOLS_INTENTS)[number];

const isAllowedIntent = (intent: string): intent is LangflowerToolsIntent =>
	(LANGFLOWER_TOOLS_INTENTS as readonly string[]).includes(intent);

const requestCustomPaletteUpdate = (
	bridge: LangflowerBridge,
	payload: unknown,
): Promise<CustomPaletteSnapshotPayload> => {
	const body: Record<string, unknown> =
		payload !== null &&
		typeof payload === 'object' &&
		!Array.isArray(payload)
			? (payload as Record<string, unknown>)
			: {};
	const existingRequestId = body['requestId'];
	const requestId =
		typeof existingRequestId === 'string' && existingRequestId.length > 0
			? existingRequestId
			: crypto.randomUUID();
	const resultPromise = waitBusEvent(bridge['customPalette.snapshot'], {
		predicate: (snapshot: CustomPaletteSnapshotPayload) =>
			snapshot.requestId === requestId && snapshot.status !== 'compiling',
	});
	bridge.injectInbound(
		'customPalette.update.requested',
		{ ...body, requestId } as CustomPaletteUpdateRequestedPayload,
		'langflower-tools',
	);
	return resultPromise;
};

/** Resolves with the moved nodes (`[]` when nothing moved). */
const requestArrange = (
	bridge: LangflowerBridge,
): Promise<readonly WorkflowNodePersisted[]> => {
	const resultPromise = waitBusEvent(bridge['editor.updateNodes']);
	bridge.injectInbound('editor.arrange.requested', {}, 'langflower-tools');
	return resultPromise;
};

/**
 * Wait-then-emit RPC (MCP `emitAction` shape) over the **server** bridge.
 * Does not import `@langflower/mcp`.
 */
export const createLangflowerToolsRpc = (
	bridge: LangflowerBridge,
): LangflowerBusRequest => {
	return async (intent, payload) => {
		if (!isAllowedIntent(intent)) {
			throw new Error(
				`Langflower Tools does not allow intent: ${intent}`,
			);
		}

		return intent === 'editor.arrange.requested'
			? requestArrange(bridge)
			: requestCustomPaletteUpdate(bridge, payload);
	};
};
