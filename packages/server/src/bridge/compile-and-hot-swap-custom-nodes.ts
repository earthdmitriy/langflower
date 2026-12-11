import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import { applyCompiledSnapshot } from './apply-compiled-snapshot.js';
import { bridgeEmit } from './bridge-outbound.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';

/**
 * One composer for Custom → Update and `compile_custom_nodes` (via bus
 * intent `customPalette.update.requested`): load packs, registry, live swap,
 * then palette snapshot (and deleteEdges if ports vanished).
 */
export const compileAndHotSwapCustomNodes = async (
	session: LangflowerSession,
	context: ServerContext,
	bridge: LangflowerBridge,
	options?: { readonly force?: boolean; readonly requestId?: string },
): Promise<CustomPaletteSnapshotPayload> => {
	const requestId = options?.requestId;
	const stampRequestId = (
		snapshot: CustomPaletteSnapshotPayload,
	): CustomPaletteSnapshotPayload =>
		requestId === undefined ? snapshot : { ...snapshot, requestId };

	bridgeEmit(
		bridge,
		'customPalette.snapshot',
		stampRequestId(context.customPaletteService.compilingSnapshot()),
	);

	const { snapshot } = await context.customPaletteService.update(
		context.projectDir,
		{ force: options?.force === true },
	);
	applyCompiledSnapshot(session, context, bridge, snapshot);

	const stamped = stampRequestId(snapshot);
	bridgeEmit(bridge, 'customPalette.snapshot', stamped);

	return stamped;
};
