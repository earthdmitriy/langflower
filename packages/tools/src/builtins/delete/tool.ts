import fs from 'node:fs/promises';
import { formatNotFound, resolveWritablePath } from '../../path-sandbox.js';
import { asString } from '../args.js';
import { writeFenceOptions } from '../fence.js';
import type { BuiltinTool, HandlerContext } from '../types.js';

const invoke = async (
	ctx: HandlerContext,
	args: Readonly<Record<string, unknown>>,
): Promise<string> => {
	const userPath = asString(args, 'path');

	if (userPath === undefined) {
		throw new Error('delete requires string argument «path».');
	}

	const absolute = resolveWritablePath(
		ctx.projectRoot,
		userPath,
		writeFenceOptions(ctx),
	);

	try {
		await fs.unlink(absolute);
	} catch (error) {
		const code =
			error !== null && typeof error === 'object' && 'code' in error
				? String(error.code)
				: '';

		if (code === 'ENOENT') {
			throw new Error(await formatNotFound(absolute, userPath));
		}

		throw error;
	}

	return `Deleted «${userPath}».`;
};

export const deleteTool = {
	id: 'delete',
	registration: {
		toolId: 'delete',
		name: 'delete',
		description: 'Delete a file under the project root.',
		inputSchema: {
			type: 'object',
			properties: {
				path: {
					type: 'string',
					description: 'Project-relative file path',
				},
			},
			required: ['path'],
			additionalProperties: false,
		},
	},
	invoke,
} as const satisfies BuiltinTool<'delete'>;
