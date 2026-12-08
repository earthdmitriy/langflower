import { hasCustomNodePacks } from '@langflower/compiler/discover-packs';
import type { ServerContext } from '../server-context.js';

/**
 * Compile custom nodes into the registry before the first run. Progress
 * goes to `out`: stdout for the server, stderr for a headless workflow call
 * whose stdout is the result.
 */
export const warmCustomPalette = async (
	context: ServerContext,
	out: NodeJS.WritableStream,
): Promise<void> => {
	if (!(await hasCustomNodePacks(context.projectDir))) {
		context.customPaletteService.applyEmptyOk();
		return;
	}

	const { snapshot, compiled } = await context.customPaletteService.update(
		context.projectDir,
		{
			onCompile: () => {
				out.write('Compiling custom nodes ...');
			},
		},
	);
	if (compiled) {
		out.write(' done\n');
	} else {
		out.write('Custom nodes up to date\n');
	}

	if (snapshot.status === 'error' || snapshot.status === 'partial') {
		const count = String(snapshot.errors.length);
		process.stderr.write(
			`Custom nodes compile ${snapshot.status}: ${count} pack error(s)\n`,
		);
	}
};
