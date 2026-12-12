/** Shared MCP client surface for stdio and HTTP transports. */
export type McpListedTool = {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: object;
};

/** One image block from an MCP `tools/call` result. Bytes, never base64 text. */
export type McpToolImage = {
	readonly name: string;
	readonly mimeType: string;
	readonly bytes: Uint8Array;
};

export type McpCallResult = {
	readonly ok: boolean;
	readonly text: string;
	/** Present only when the call returned at least one showable image. */
	readonly images?: readonly McpToolImage[];
};

export type McpClient = {
	/** Non-empty name from MCP `initialize` `serverInfo.name`. */
	readonly serverName: string;
	readonly listTools: () => Promise<readonly McpListedTool[]>;
	readonly callTool: (
		name: string,
		args: Readonly<Record<string, unknown>>,
	) => Promise<McpCallResult>;
	readonly close: () => Promise<void>;
};
