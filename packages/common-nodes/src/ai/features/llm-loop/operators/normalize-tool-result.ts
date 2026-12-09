import { saveToolOutput } from '@langflower/tools/save-tool-output';

/**
 * Trim a tool result to `maxChars` for the model. The full text is written
 * to `.langflower/temp/<tool>_<time>.txt` (when the project is known) and
 * the trimmed text ends with where to find it, so the agent can `read` the
 * rest instead of running the tool again.
 */
export const normalizeToolResult = async (args: {
	readonly text: string;
	readonly maxChars: number;
	readonly toolName: string;
	readonly projectDir?: string;
}): Promise<string> => {
	const { text, maxChars } = args;
	if (maxChars <= 0 || text.length <= maxChars) {
		return text;
	}

	const head = text.slice(0, maxChars);
	const saved =
		args.projectDir === undefined || args.projectDir.length === 0
			? undefined
			: await saveToolOutput({
					projectDir: args.projectDir,
					toolName: args.toolName,
					text,
				});
	return saved?.ok === true
		? `${head}\n\n(output has been trimmed to ${String(maxChars)} characters, find the full response in ${saved.path})`
		: `${head}\n\n[tool result truncated: ${String(text.length - maxChars)} characters omitted]`;
};
