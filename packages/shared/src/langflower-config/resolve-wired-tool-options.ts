import type { InlineSelectOption } from '@langflower/node-sdk';
import type { LangflowerConfig } from '../types/langflower-config.js';
import type {
	WorkflowNodePersisted,
	WorkflowPersistedGraph,
} from '../types/langflower-workflow.js';

const TOOLS_INPUT_PORT = 'tools';

/**
 * Harness builtins for the Inspector — twin of
 * `@langflower/tools` `BUILTIN_TOOL_IDS`. Shared cannot import tools in
 * production ([ADR-039](../../../docs/adr/039-dag-forced-twins-stay-copies-until-the-dag-flips.md));
 * parity is pinned by
 * `packages/tools/src/domain/wired-tool-options.parity.test.ts`.
 */
export const HARNESS_BUILTIN_TOOL_OPTIONS: readonly InlineSelectOption[] = [
	{
		value: 'read',
		title: 'read',
		description:
			'Read a file under the project root. Optional startLine/endLine (1-based) or offset/limit (byte-ish line slices). Optional postProcess: source of (res: string) => string. png, jpg, jpeg, gif, webp, wav, mp3, and pdf are staged as session uploads; the result is one line with the path, MIME, and size. Other files, including video, stay UTF-8 text.',
	},
	{
		value: 'glob',
		title: 'glob',
		description:
			'List files matching a glob under the project root (gitignore-aware by default). Optional postProcess.',
	},
	{
		value: 'grep',
		title: 'grep',
		description:
			'Regex search across project files (gitignore-aware by default; ripgrep when available, else grep, else bounded Node walk). Skips `.langflower/` unless «path» is `.langflower` or inside it. Optional postProcess.',
	},
	{
		value: 'edit',
		title: 'edit',
		description:
			'Exact string replace in a file. Fails if oldString is missing or not unique.',
	},
	{
		value: 'write',
		title: 'write',
		description:
			'Write or overwrite a file (creates parent directories). Prefer create for new-only files.',
	},
	{
		value: 'create',
		title: 'create',
		description:
			'Create a new file. Fails if the path already exists (use write to overwrite).',
	},
	{
		value: 'delete',
		title: 'delete',
		description: 'Delete a file under the project root.',
	},
	{
		value: 'move',
		title: 'move',
		description:
			'Move or rename a file or directory under the project root. Fails if the destination exists (delete or rename it first). Prefer this over bash mv/ren/Move-Item. Both from and to must be the full path (not a parent directory).',
	},
	{
		value: 'sleep',
		title: 'sleep',
		description:
			'Wait a bounded number of seconds (1–300) without bash. Stop aborts the wait. Not a job-wait and not canvas Delay.',
	},
	{
		value: 'bash',
		title: 'bash',
		description:
			'Run a shell command in the project root. Disabled unless the harness enables bash (default-deny). Not read-class — no postProcess.',
	},
	{
		value: 'background_task',
		title: 'background_task',
		description:
			'Run a long-running shell command in the project folder without blocking the turn. Required «mode»: spawn (run command and wait 0.5 s: if still running, return partial output and a task_id — the task is registered and can be checked or killed; if it finishes inside that 0.5 s window, return its full result — exit status, stdout, stderr — at once and do NOT register it, so its task_id is unknown to check/kill and never appears in list), check (status plus tail of stdout/stderr for a registered task_id; optional clamp, default 5000), list (tasks running right now only; finished or killed tasks are not listed but stay checkable by the task_id spawn returned), kill (stop a registered task and its process tree; an already-finished task reports there is nothing to kill). An unknown task_id (including one from a spawn that finished in the window) returns an «Unknown background task» message, not a crash. Default permission deny. Killed on Stop, workflow/session switch, and instance close. Shell commands run with the user rights, same as bash.',
	},
	{
		value: 'ask_user',
		title: 'ask_user',
		description:
			'Do not guess. If you are not sure, ask the user. Pauses the run so the operator can answer. Pass «question» for a freeform prompt, and/or ordered «questions» with optional choice lists. The operator sees every question at once, may select options (multi-select when allowMultiple is true), and may also type a freeform reply. One Send returns the answers.',
	},
];

/**
 * Tools the LLM loop runs itself (epic 53). Off until the node says allow or
 * ask. Only these node types apply them: Review, Critique and path-choice
 * nodes have a fixed completion contract.
 */
export const LLM_CONTROL_TOOL_OPTIONS: readonly InlineSelectOption[] = [
	{
		value: 'handover',
		title: 'handover',
		description:
			'Start a fresh context for the agent: it drops its history and continues from a brief it writes, plus the original request and an optional skill. Off by default. Use it when the context is noisy or the kind of work changes.',
	},
	{
		value: 'skill',
		title: 'skill',
		description:
			'Load a skill into the current context on demand by id. Off by default.',
	},
];

const LLM_CONTROL_TOOL_NODE_TYPES: ReadonlySet<string> = new Set([
	'common-openai-llm',
	'common-fake-llm',
	'common-sub-agent',
	'common-foreman',
]);

/**
 * Domain pack nodes → tool ids (authoring inspector). Twin of
 * `*_TOOL_CONFIGS` toolId lists in `@langflower/tools/domain-tool-configs`
 * (parity test above).
 */
export const DOMAIN_PACK_TOOL_OPTIONS: Readonly<
	Record<string, readonly InlineSelectOption[]>
> = {
	'common-crawl-tools': [
		{
			value: 'crawl_fetch',
			title: 'crawl_fetch',
			description:
				'HTTP GET a URL via SSRF-guarded fetch; returns status, title, and plain text.',
		},
		{
			value: 'crawl_extract_links',
			title: 'crawl_extract_links',
			description:
				'Extract absolute href links from HTML for a base URL.',
		},
		{
			value: 'crawl_save_page',
			title: 'crawl_save_page',
			description:
				'Persist a crawled page under .langflower/crawl/{runId}/.',
		},
		{
			value: 'crawl_bfs',
			title: 'crawl_bfs',
			description:
				'Breadth-first crawl from a start URL (same-host by default); optionally saves pages.',
		},
	],
	'common-memory-tools': [
		{
			value: 'get_memory_tree',
			title: 'get_memory_tree',
			description:
				'Returns the structure of the memory directory including file names and their top-level Markdown headings to understand where information is stored.',
		},
		{
			value: 'read_memory_section',
			title: 'read_memory_section',
			description:
				'Reads the content of a memory file. Can optionally target a specific Markdown heading section.',
		},
		{
			value: 'search_memory_grep',
			title: 'search_memory_grep',
			description:
				'Performs a fast, deterministic regex/keyword search across all files in the memory directory. Returns matching lines with file paths.',
		},
		{
			value: 'append_memory_log',
			title: 'append_memory_log',
			description:
				'Appends a new text entry or bullet point strictly to the end of a memory file. Use this for logging events, history, or chronological notes.',
		},
		{
			value: 'update_memory_section',
			title: 'update_memory_section',
			description:
				'Updates or creates a specific Markdown heading section with new content. Replaces the old section content entirely. Keeps the rest of the file untouched.',
		},
		{
			value: 'create_memory_file',
			title: 'create_memory_file',
			description:
				'Creates a new empty memory file or initializes it with basic top-level structure. Fails if the file already exists.',
		},
		{
			value: 'update_plan',
			title: 'update_plan',
			description:
				'Replace the current plan shown to the operator in the work log. Writes the reserved ## Plan section in history/plan.md. There is no separate Plan mode — call this whenever the live plan changes. Pass only the markdown body under the heading (Goal, Context, Steps, Risks, Open questions).',
		},
		{
			value: 'read_plan',
			title: 'read_plan',
			description:
				'Reads the current operator-visible plan from history/plan.md (## Plan). Returns empty content when the plan file or section does not exist.',
		},
	],
	'common-langflower-tools': [
		{
			value: 'compile_custom_nodes',
			title: 'compile_custom_nodes',
			description:
				'Recompile `.langflower/nodes/` packs, hot-swap live custom instances, and refresh the Custom palette (same intent as Custom → Update). After writing `.ts`, hashes miss and compile without force. Pass force to rebuild even when hashes match.',
		},
		{
			value: 'view_harness_settings',
			title: 'view_harness_settings',
			description:
				'Read-only view of the effective harness settings (merged project > global): default model and embedding, configured providers (id, name, baseURL, hasApiKey, models list — never apiKey values or env/secret refs), MCP servers (id, kind, command/urlHost, header keys only), permission floor, harness sandbox, and skills catalog. Use to pick a provider/model id or check what MCP is available. Never reveals secrets.',
		},
		{
			value: 'activate_workflow',
			title: 'activate_workflow',
			description:
				"Open a workflow in the editor with a fresh session from its saved file. This STOPS your run immediately — make it your last act: explain to the user what you built and ask_user for consent BEFORE calling, and prefill the new workflow's Chat Input inputs.message with edit_node first so the next agent starts with context. Your conversation stays in its session tab; nothing is lost. Refuses when the open workflow has unsaved edits outside a session (ask the user to save or discard) and when the target file needs repair (it lists every dropped node/edge id — fix them with edit_workflow and retry). The already-open workflow is allowed: the run stops and a fresh session opens from the saved file.",
		},
	],
};

const readTrimmedString = (value: unknown): string =>
	typeof value === 'string' ? value.trim() : '';

const readToolMetaFromNode = (
	node: WorkflowNodePersisted,
): {
	readonly toolId: string;
	readonly name: string;
	readonly description: string;
} | null => {
	const toolId = readTrimmedString(node.inputs.toolId);

	if (toolId.length === 0) {
		return null;
	}

	const nameRaw = readTrimmedString(node.inputs.name);
	const description = readTrimmedString(node.inputs.description);

	return {
		toolId,
		name: nameRaw.length > 0 ? nameRaw : toolId,
		description,
	};
};

const optionsFromSourceNode = (
	node: WorkflowNodePersisted,
): readonly InlineSelectOption[] => {
	const pack = DOMAIN_PACK_TOOL_OPTIONS[node.type];

	if (pack !== undefined) {
		return pack;
	}

	const meta = readToolMetaFromNode(node);

	if (meta === null) {
		return [];
	}

	return [
		{
			value: meta.toolId,
			title: meta.name,
			...(meta.description.length > 0
				? { description: meta.description }
				: {}),
		} satisfies InlineSelectOption,
	];
};

/**
 * Inspector options for `optionsSource: 'node.wiredTools'` — one entry per edge
 * into `tools` / `tools@N`. Domain pack nodes expand to their full tool set.
 */
export const resolveWiredToolOptions = (
	graph: Pick<WorkflowPersistedGraph, 'nodes' | 'edges'>,
	targetNodeId: string,
): readonly InlineSelectOption[] => {
	const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
	const byValue = new Map<string, InlineSelectOption>();

	for (const edge of graph.edges) {
		if (
			edge.toNodeId !== targetNodeId ||
			edge.toPort[0] !== TOOLS_INPUT_PORT
		) {
			continue;
		}

		const node = nodesById.get(edge.fromNodeId);

		if (node === undefined) {
			continue;
		}

		const options = optionsFromSourceNode(node);

		for (const option of options) {
			byValue.set(String(option.value), option);
		}
	}

	return [...byValue.values()];
};

/**
 * Inspector options for system MCP servers from `langflower.jsonc` `mcp.servers`.
 */
export const resolveMcpServerOptions = (
	config: LangflowerConfig,
): readonly InlineSelectOption[] =>
	Object.entries(config.mcp?.servers ?? {}).map(([id, server]) => ({
		value: id,
		title: id,
		description:
			server.kind === 'stdio'
				? `System MCP stdio «${id}»`
				: `System MCP http «${id}»`,
	}));

/**
 * Inspector options for harness builtins + wired registrations
 * (`tool-permission-table` / `node.wiredTools`).
 * System MCP uses {@link resolveMcpServerOptions} / Enabled MCP separately.
 */
export const resolveEnabledToolOptions = (
	graph: Pick<WorkflowPersistedGraph, 'nodes' | 'edges'>,
	targetNodeId: string,
): readonly InlineSelectOption[] => {
	const wired = resolveWiredToolOptions(graph, targetNodeId);
	const claimed = new Set(wired.map((option) => String(option.value)));
	const builtins = HARNESS_BUILTIN_TOOL_OPTIONS.filter(
		(option) => !claimed.has(String(option.value)),
	);

	const target = graph.nodes.find((node) => node.id === targetNodeId);
	const control =
		target !== undefined && LLM_CONTROL_TOOL_NODE_TYPES.has(target.type)
			? LLM_CONTROL_TOOL_OPTIONS.filter(
					(option) => !claimed.has(String(option.value)),
				)
			: [];

	return [...builtins, ...control, ...wired];
};
