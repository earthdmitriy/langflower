import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import { swapCustomNodesInEditor } from '../workflow/apply-editor-mutation.js';
import { refreshLiveWiredToolPacks } from './get-live-wired-tools.js';
import { bridgeEmit } from './bridge-outbound.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';

/**
 * Swap a compiled palette into ONE session: custom instances rematerialize,
 * wires to ports that vanished are dropped (and announced), and the live tool
 * packs are refreshed so an agent's `tools` see the new handles.
 *
 * Separate from the compile itself, because a workflow call's inner run
 * compiles the packs and the outer session still has to follow.
 */
export const applyCompiledSnapshot = (
	session: LangflowerSession,
	context: Pick<ServerContext, 'resolveDefinition'>,
	bridge: LangflowerBridge | undefined,
	snapshot: CustomPaletteSnapshotPayload,
): readonly ReturnType<typeof swapCustomNodesInEditor>[number][] => {
	const customTypes = new Set(snapshot.nodes.map((node) => node.type));
	const droppedEdges = swapCustomNodesInEditor(
		session,
		context.resolveDefinition,
		customTypes,
	);
	refreshLiveWiredToolPacks(session);

	if (droppedEdges.length > 0 && bridge !== undefined) {
		bridgeEmit(bridge, 'editor.deleteEdges', droppedEdges);
		bridgeEmit(bridge, 'workflow.currentStatus.snapshot', {
			status: session.currentStatus,
		});
	}

	return droppedEdges;
};
