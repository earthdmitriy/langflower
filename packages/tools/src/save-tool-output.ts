import fs from 'node:fs/promises';
import path from 'node:path';

const fileSegment = (value: string): string =>
	value.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'tool';

/** `2026-12-09T10-04-05-123`: sortable, and safe in a file name. */
const timeSegment = (at: Date): string =>
	at.toISOString().replace(/Z$/, '').replace(/[:.]/g, '-');

/**
 * Write a tool's full output to `.langflower/temp/<tool>_<time>.txt`, for an
 * agent that got a trimmed copy. Returns the project-relative path (forward
 * slashes, so the agent can pass it to `read`).
 */
export const saveToolOutput = async (args: {
	readonly projectDir: string;
	readonly toolName: string;
	readonly text: string;
	readonly at?: Date;
}): Promise<
	| { readonly ok: true; readonly path: string }
	| { readonly ok: false; readonly message: string }
> => {
	const stem = `${fileSegment(args.toolName)}_${timeSegment(args.at ?? new Date())}`;
	const dir = path.join(args.projectDir, '.langflower', 'temp');
	// Parallel calls of one tool can land in the same millisecond.
	const write = async (attempt: number): Promise<string> => {
		const name =
			attempt === 1 ? `${stem}.txt` : `${stem}-${String(attempt)}.txt`;
		try {
			await fs.writeFile(path.join(dir, name), args.text, { flag: 'wx' });
			return name;
		} catch (error: unknown) {
			if (
				attempt < 20 &&
				typeof error === 'object' &&
				error !== null &&
				'code' in error &&
				error.code === 'EEXIST'
			) {
				return write(attempt + 1);
			}
			throw error;
		}
	};
	try {
		await fs.mkdir(dir, { recursive: true });
		return { ok: true, path: `.langflower/temp/${await write(1)}` };
	} catch (error: unknown) {
		return {
			ok: false,
			message: error instanceof Error ? error.message : String(error),
		};
	}
};
