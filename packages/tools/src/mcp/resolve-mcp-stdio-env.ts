/**
 * Parse MCP stdio `env` (object or JSON string) and interpolate
 * `{lf_secrets:ID}` / `{env:VAR}` in **values** only. Call this before spawn
 * so bad JSON / missing secrets fail once, without echoing resolved values.
 */

import {
	interpolatePlaceholders,
	type InterpolatePlaceholdersDeps,
} from '../secrets/interpolate-placeholders.js';

export type ResolveMcpStdioEnvResult =
	| {
			readonly ok: true;
			readonly env: Readonly<Record<string, string>>;
	  }
	| { readonly ok: false; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const parseEnvObject = (
	raw: unknown,
):
	| { readonly ok: true; readonly record: Readonly<Record<string, unknown>> }
	| { readonly ok: false; readonly message: string } => {
	if (raw === undefined || raw === null) {
		return { ok: true, record: {} };
	}

	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (trimmed.length === 0) {
			return { ok: true, record: {} };
		}

		try {
			return parseEnvObject(JSON.parse(trimmed) as unknown);
		} catch {
			return {
				ok: false,
				message: 'MCP stdio env JSON is invalid',
			};
		}
	}

	if (!isRecord(raw)) {
		return {
			ok: false,
			message: 'MCP stdio env must be a JSON object',
		};
	}

	return { ok: true, record: raw };
};

/**
 * Empty / `{}` → no extra variables. Missing secret or env fails loud without
 * echoing resolved values. Variable names are not interpolated.
 */
export const resolveMcpStdioEnv = (
	raw: unknown,
	deps: InterpolatePlaceholdersDeps,
): ResolveMcpStdioEnvResult => {
	const parsed = parseEnvObject(raw);
	if (!parsed.ok) {
		return parsed;
	}

	const env: Record<string, string> = {};

	for (const [key, value] of Object.entries(parsed.record)) {
		if (typeof value !== 'string') {
			return {
				ok: false,
				message: 'MCP stdio env values must be strings',
			};
		}

		const interpolated = interpolatePlaceholders(value, deps);
		if (!interpolated.ok) {
			return interpolated;
		}

		env[key] = interpolated.value;
	}

	return { ok: true, env };
};
