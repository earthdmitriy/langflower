/**
 * Identity passed to {@link ToolHandle.invoke} / domain handlers.
 * Host hooks (authorize, webFetch, path/host policy) are **not**
 * part of the author SDK — they live on the tools/runtime bag assembled by
 * the agent shell (`@langflower/tools` `ToolHandlerContext`).
 */
export type ToolHandlerContext = {
	readonly projectDir: string;
	readonly runId: string;
	/** Canvas node of the agent that calls the tool. */
	readonly nodeId?: string;
};

export type ToolHandler = (
	args: Readonly<Record<string, unknown>>,
	ctx: ToolHandlerContext,
) => Promise<string>;

/**
 * Atomic tool for the agent: meta for the model + invoke.
 * Payload on `tool-handle` wires into LLM / Review `tools` ports.
 */
export type ToolHandle = {
	readonly toolId: string;
	readonly name: string;
	readonly description: string;
	readonly inputSchema: object;
	readonly invoke: ToolHandler;
	/**
	 * The call runs other agents or a drawn chain and can take as long as that
	 * work takes. The calling agent's `toolTimeoutMs` watchdog does not apply.
	 */
	readonly longRunning?: true;
	/**
	 * Per-tool hung-watchdog budget in ms. When present it overrides the
	 * calling agent's `toolTimeoutMs` for this tool only. Ignored when
	 * `longRunning` is set (that tool never times out). `0` disables the
	 * watchdog for this tool. Set this after measuring the operation — a
	 * good rule of thumb is **2×** the observed worst-case duration. Omit
	 * it to fall back to the agent default.
	 */
	readonly timeoutMs?: number;
};

export const TOOL_HANDLE_WIRE_TYPE = 'tool-handle';
