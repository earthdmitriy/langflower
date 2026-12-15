import type { LangflowerConfig } from '@langflower/shared/types/langflower-config.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Strip credentials from a URL (user:pass@host → host). Returns `undefined`
 * when the URL cannot be parsed — the sanitizer drops it rather than leak
 * the raw string.
 */
export const stripUrlCredentials = (url: unknown): string | undefined => {
	if (typeof url !== 'string' || url.length === 0) {
		return undefined;
	}
	try {
		const parsed = new URL(url);
		parsed.username = '';
		parsed.password = '';
		return parsed.toString().replace(/\/$/, '');
	} catch {
		return undefined;
	}
};

const readModels = (value: unknown): readonly string[] | undefined => {
	if (Array.isArray(value)) {
		return value.filter((item): item is string => typeof item === 'string');
	}
	if (isRecord(value)) {
		return Object.keys(value);
	}
	return undefined;
};

const redactProviderOptions = (
	options: unknown,
): { readonly baseURL?: string; readonly hasApiKey: boolean } => {
	if (!isRecord(options)) {
		return { hasApiKey: false };
	}
	const apiKey = options['apiKey'];
	const hasApiKey = typeof apiKey === 'string' && apiKey.length > 0;
	const baseURL = stripUrlCredentials(options['baseURL']);
	return {
		...(baseURL !== undefined ? { baseURL } : {}),
		hasApiKey,
	};
};

/**
 * Redact an MCP server entry to non-secret shape. Header / env values (which
 * may hold `{lf_secrets:ID}` / `{env:VAR}` refs) are dropped; only keys survive
 * so the agent knows which headers / variables are set without seeing the refs.
 */
const redactMcpServer = (
	server: unknown,
): {
	readonly kind: 'stdio' | 'http';
	readonly hasCommand: boolean;
	readonly toolNames?: string;
	readonly urlHost?: string;
	readonly headerKeys?: readonly string[];
	readonly envKeys?: readonly string[];
} | null => {
	if (!isRecord(server)) {
		return null;
	}
	const kind = server['kind'];
	if (kind !== 'stdio' && kind !== 'http') {
		return null;
	}
	const command = server['command'];
	const hasCommand = typeof command === 'string' && command.length > 0;
	const toolNames =
		typeof server['toolNames'] === 'string'
			? server['toolNames']
			: undefined;

	if (kind === 'stdio') {
		const env = server['env'];
		const envKeys = isRecord(env)
			? Object.keys(env).filter((key) => key.length > 0)
			: undefined;

		return {
			kind,
			hasCommand,
			...(toolNames !== undefined ? { toolNames } : {}),
			...(envKeys !== undefined && envKeys.length > 0 ? { envKeys } : {}),
		};
	}

	const urlHost = (() => {
		const raw = server['url'];
		if (typeof raw !== 'string') {
			return undefined;
		}
		try {
			return new URL(raw).host;
		} catch {
			return undefined;
		}
	})();
	const headers = server['headers'];
	const headerKeys = isRecord(headers)
		? Object.keys(headers).filter((key) => key.length > 0)
		: undefined;

	return {
		kind,
		hasCommand,
		...(toolNames !== undefined ? { toolNames } : {}),
		...(urlHost !== undefined ? { urlHost } : {}),
		...(headerKeys !== undefined && headerKeys.length > 0
			? { headerKeys }
			: {}),
	};
};

/**
 * Sanitized, read-only projection of `.langflower/langflower.jsonc` +
 * server-populated fields (skills catalog) for agent / operator inspection.
 *
 * By construction:
 *   - no apiKey value (literal, `{env:…}`, or `{lf_secrets:ID}`) appears;
 *   - no header / env value appears (keys only for http headers / stdio env);
 *   - no resolved secret is embedded (the viewer does not call resolvers);
 *   - URL userinfo is stripped; unparseable URLs are dropped.
 *
 * Keep the shape minimal — only fields the builder / baseline needs to pick
 * provider + model ids and to reason about MCP / permission floor.
 */
export const viewHarnessSettings = (
	config: LangflowerConfig,
): {
	readonly currentWorkflowId?: string;
	readonly defaultModel?: string;
	readonly defaultEmbedding?: string;
	readonly providers: readonly {
		readonly id: string;
		readonly name: string;
		readonly baseURL?: string;
		readonly hasApiKey: boolean;
		readonly models?: readonly string[];
	}[];
	readonly mcpServers: readonly {
		readonly id: string;
		readonly kind: 'stdio' | 'http';
		readonly hasCommand: boolean;
		readonly toolNames?: string;
		readonly urlHost?: string;
		readonly headerKeys?: readonly string[];
		readonly envKeys?: readonly string[];
	}[];
	readonly permission?: Record<string, unknown>;
	readonly harness?: {
		readonly denyPaths?: readonly string[];
		readonly allowedRoots?: readonly string[];
		readonly allowedHosts?: readonly string[];
	};
	readonly skills: readonly {
		readonly id: string;
		readonly name: string;
		readonly description: string;
		readonly path: string;
	}[];
} => {
	const providers = Object.entries(config.provider ?? {}).map(
		([id, provider]) => {
			const models = readModels(provider.models);
			const redacted = redactProviderOptions(provider.options);
			return {
				id,
				name: typeof provider.name === 'string' ? provider.name : id,
				...(redacted.baseURL !== undefined
					? { baseURL: redacted.baseURL }
					: {}),
				hasApiKey: redacted.hasApiKey,
				...(models !== undefined && models.length > 0
					? { models }
					: {}),
			};
		},
	);

	const mcpServers = Object.entries(config.mcp?.servers ?? {})
		.map(([id, server]) => {
			const redacted = redactMcpServer(server);
			return redacted === null ? null : { id, ...redacted };
		})
		.filter(
			(
				entry,
			): entry is {
				readonly id: string;
				readonly kind: 'stdio' | 'http';
				readonly hasCommand: boolean;
				readonly toolNames?: string;
				readonly urlHost?: string;
				readonly headerKeys?: readonly string[];
				readonly envKeys?: readonly string[];
			} => entry !== null,
		);

	const skills = (config.skills ?? []).map((skill) => ({
		id: skill.id,
		name: skill.name,
		description: skill.description,
		path: skill.path,
	}));

	return {
		...(config.currentWorkflowId !== undefined
			? { currentWorkflowId: config.currentWorkflowId }
			: {}),
		...(config.model !== undefined ? { defaultModel: config.model } : {}),
		...(config.embedding !== undefined
			? { defaultEmbedding: config.embedding }
			: {}),
		providers,
		mcpServers,
		...(config.permission !== undefined
			? { permission: config.permission }
			: {}),
		...(config.harness !== undefined ? { harness: config.harness } : {}),
		skills,
	};
};

/**
 * Agent-facing text rendering of {@link viewHarnessSettings}. Terse, no
 * prose — the agent parses fields by line prefix. Keep in sync with the
 * payload shape above.
 */
export const formatHarnessSettings = (
	view: ReturnType<typeof viewHarnessSettings>,
): string => {
	const lines: string[] = [];

	lines.push('Defaults');
	lines.push(`- defaultModel: ${view.defaultModel ?? '(not set)'}`);
	lines.push(`- defaultEmbedding: ${view.defaultEmbedding ?? '(not set)'}`);
	if (view.currentWorkflowId !== undefined) {
		lines.push(`- currentWorkflowId: ${view.currentWorkflowId}`);
	}

	lines.push('');
	lines.push(`Providers (${view.providers.length})`);
	if (view.providers.length === 0) {
		lines.push('- (none)');
	} else {
		for (const provider of view.providers) {
			const parts = [
				`name="${provider.name}"`,
				provider.baseURL !== undefined
					? `baseURL=${provider.baseURL}`
					: 'baseURL=(unset)',
				`apiKey=${provider.hasApiKey ? 'yes' : 'no'}`,
			];
			const models =
				provider.models !== undefined && provider.models.length > 0
					? provider.models.join(', ')
					: '(none listed — resolved from provider)';
			lines.push(`- ${provider.id}: ${parts.join(' · ')}`);
			lines.push(`    models: ${models}`);
		}
	}

	lines.push('');
	lines.push(`MCP servers (${view.mcpServers.length})`);
	if (view.mcpServers.length === 0) {
		lines.push('- (none)');
	} else {
		for (const server of view.mcpServers) {
			const where =
				server.kind === 'stdio'
					? `command=${server.hasCommand ? 'yes' : 'no'}`
					: `urlHost=${server.urlHost ?? '(unparseable)'}`;
			const extras: string[] = [];
			if (server.toolNames !== undefined) {
				extras.push(`toolNames="${server.toolNames}"`);
			}
			if (
				server.headerKeys !== undefined &&
				server.headerKeys.length > 0
			) {
				extras.push(`headerKeys=[${server.headerKeys.join(', ')}]`);
			}
			if (server.envKeys !== undefined && server.envKeys.length > 0) {
				extras.push(`envKeys=[${server.envKeys.join(', ')}]`);
			}
			lines.push(
				`- ${server.id} (${server.kind}): ${where}${extras.length > 0 ? ' · ' + extras.join(' · ') : ''}`,
			);
		}
	}

	lines.push('');
	lines.push(`Skills (${view.skills.length})`);
	if (view.skills.length === 0) {
		lines.push('- (none)');
	} else {
		for (const skill of view.skills) {
			lines.push(`- ${skill.id}: ${skill.name} — ${skill.path}`);
		}
	}

	if (view.permission !== undefined) {
		lines.push('');
		lines.push('Permission floor (harness allow/ask/deny)');
		const entries = Object.entries(view.permission);
		if (entries.length === 0) {
			lines.push('- (none)');
		} else {
			for (const [tool, decision] of entries) {
				const rendered =
					typeof decision === 'string'
						? decision
						: JSON.stringify(decision);
				lines.push(`- ${tool}: ${rendered}`);
			}
		}
	}

	if (view.harness !== undefined) {
		lines.push('');
		lines.push('Harness sandbox');
		const { denyPaths, allowedRoots, allowedHosts } = view.harness;
		lines.push(
			`- denyPaths: ${denyPaths !== undefined && denyPaths.length > 0 ? JSON.stringify(denyPaths) : '(none)'}`,
		);
		lines.push(
			`- allowedRoots: ${allowedRoots !== undefined && allowedRoots.length > 0 ? JSON.stringify(allowedRoots) : '(none)'}`,
		);
		lines.push(
			`- allowedHosts: ${allowedHosts !== undefined && allowedHosts.length > 0 ? JSON.stringify(allowedHosts) : '(none)'}`,
		);
	}

	return lines.join('\n');
};
