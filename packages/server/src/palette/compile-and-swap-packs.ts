import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import { applyCompiledSnapshot } from '../bridge/apply-compiled-snapshot.js';
import type { ServerContext } from '../server-context.js';
import type { LangflowerSession } from '../session/langflower-session.js';

/**
 * Compile the packs under `.langflower/nodes/`, then swap the custom node
 * instances of **this** session. No bridge, no canvas broadcast: an editor
 * host adds both around it, and a workflow call's inner run has neither.
 */
export const compileAndSwapPacks = async (
	session: LangflowerSession,
	context: Pick<
		ServerContext,
		'projectDir' | 'resolveDefinition' | 'customPaletteService'
	>,
	options?: { readonly force?: boolean },
): Promise<{
	readonly snapshot: CustomPaletteSnapshotPayload;
	readonly droppedEdges: readonly unknown[];
}> => {
	const { snapshot } = await context.customPaletteService.update(
		context.projectDir,
		{ force: options?.force === true },
	);
	const droppedEdges = applyCompiledSnapshot(
		session,
		context,
		undefined,
		snapshot,
	);

	return { snapshot, droppedEdges };
};
