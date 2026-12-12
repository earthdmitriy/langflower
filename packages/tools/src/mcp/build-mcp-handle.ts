import type { HitlUploadedFile, ToolHandle } from '@langflower/node-sdk';
import type { StageSessionUpload } from '../builtins/types.js';
import { encodeMcpToolId } from './mcp-tool-id.js';
import type { McpClient, McpToolImage } from './mcp-client-types.js';

type McpInvokeHost = {
	readonly stageSessionUpload?: StageSessionUpload;
	readonly stagedSessionUpload?: {
		readonly files: HitlUploadedFile[];
	};
};

const joinNotes = (text: string, notes: readonly string[]): string => {
	if (notes.length === 0) {
		return text;
	}

	if (text.length === 0) {
		return notes.join('\n');
	}

	return `${text}\n${notes.join('\n')}`;
};

const stageMcpImages = async (
	text: string,
	images: readonly McpToolImage[],
	ctx: McpInvokeHost | undefined,
): Promise<string> => {
	const stage = ctx?.stageSessionUpload;

	if (stage === undefined) {
		return joinNotes(
			text,
			images.map(
				() =>
					'MCP image was not attached: no session upload hook is bound.',
			),
		);
	}

	const notes: string[] = [];

	for (const image of images) {
		try {
			const file = await stage({
				name: image.name,
				mimeType: image.mimeType,
				bytes: image.bytes,
				persist: false,
			});
			ctx?.stagedSessionUpload?.files.push(file);
			notes.push(`${file.name} (${file.mimeType}, ${file.size} bytes)`);
		} catch (error) {
			const message =
				error instanceof Error ? error.message : String(error);
			notes.push(`MCP image was not attached: ${message}`);
		}
	}

	return joinNotes(text, notes);
};

const parseToolNames = (raw: unknown): readonly string[] => {
	if (typeof raw !== 'string') {
		return [];
	}

	return raw
		.split(/[,\s]+/)
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
};

/**
 * After connect: list tools once and bind invoke closures.
 * Optional `toolNamesRaw` filters for system MCP jsonc; canvas nodes omit it
 * and expose the full `tools/list` inventory. Tool ids use `client.serverName`
 * (`<mcp_name>__<tool>`).
 */
export const buildMcpHandle = async (options: {
	readonly toolNamesRaw?: unknown;
	readonly client: McpClient;
}): Promise<readonly ToolHandle[]> => {
	const mcpName = options.client.serverName.trim();

	if (mcpName.length === 0) {
		throw new Error('MCP client.serverName is empty.');
	}

	const toolNames = parseToolNames(options.toolNamesRaw);
	const listed = await options.client.listTools();

	const allowedIds =
		toolNames.length === 0
			? undefined
			: new Set(
					toolNames
						.map((toolName) => encodeMcpToolId(mcpName, toolName))
						.filter((toolId) => toolId.length > 0),
				);

	return listed.flatMap((tool) => {
		const toolId = encodeMcpToolId(mcpName, tool.name);

		if (toolId.length === 0) {
			return [];
		}

		if (allowedIds !== undefined && !allowedIds.has(toolId)) {
			return [];
		}

		const description =
			(tool.description ?? '').trim().length > 0
				? `${tool.description} (MCP:${mcpName})`
				: `MCP tool «${tool.name}» from server «${mcpName}»`;

		return [
			{
				toolId,
				name: toolId,
				description,
				// Pass-through from MCP `tools/list` — do not strip enum /
				// property descriptions here. Tool inspect prints this object.
				inputSchema:
					tool.inputSchema !== undefined &&
					typeof tool.inputSchema === 'object'
						? tool.inputSchema
						: { type: 'object', properties: {} },
				invoke: async (args, ctx) => {
					const result = await options.client.callTool(
						tool.name,
						args,
					);
					const images = result.images;

					if (images === undefined || images.length === 0) {
						return result.text;
					}

					return stageMcpImages(
						result.text,
						images,
						ctx as McpInvokeHost | undefined,
					);
				},
			},
		];
	});
};
