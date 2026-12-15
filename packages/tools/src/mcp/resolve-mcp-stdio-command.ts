/**
 * Interpolate `{lf_secrets:ID}` / `{env:VAR}` in an MCP stdio `command` line.
 * Call this before spawn so a missing secret fails once, without echoing the
 * resolved value.
 */

import {
	interpolatePlaceholders,
	type InterpolatePlaceholdersDeps,
} from '../secrets/interpolate-placeholders.js';

export type ResolveMcpStdioCommandResult =
	| { readonly ok: true; readonly command: string }
	| { readonly ok: false; readonly message: string };

/**
 * Literal command text passes through untouched. Empty input stays empty
 * (the MCP stdio node treats it as inactive).
 */
export const resolveMcpStdioCommand = (
	raw: string,
	deps: InterpolatePlaceholdersDeps,
): ResolveMcpStdioCommandResult => {
	const interpolated = interpolatePlaceholders(raw, deps);
	if (!interpolated.ok) {
		return interpolated;
	}

	return { ok: true, command: interpolated.value };
};
