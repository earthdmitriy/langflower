import { SESSION_UPLOAD_MAX_BYTES } from '@langflower/node-sdk';
import type { McpCallResult, McpToolImage } from './mcp-client-types.js';

const IMAGE_EXTENSION: Readonly<Record<string, string>> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/gif': 'gif',
	'image/webp': 'webp',
};

const underCeiling = (size: number): boolean =>
	Number.isSafeInteger(size) && size >= 0 && size < SESSION_UPLOAD_MAX_BYTES;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const refused = (reason: string): string =>
	`MCP image was not attached: ${reason}`;

/**
 * Bytes a base64 payload will decode to, or undefined when the alphabet
 * is not base64. Used to refuse an oversized image before allocating it.
 */
const decodedLength = (compact: string): number | undefined => {
	if (compact.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
		return undefined;
	}

	const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;

	return Math.floor((compact.length * 3) / 4) - padding;
};

const takeImage = (
	block: Record<string, unknown>,
	index: number,
): { readonly image: McpToolImage } | { readonly note: string } => {
	const mimeType =
		typeof block.mimeType === 'string' ? block.mimeType.trim() : '';
	const extension = IMAGE_EXTENSION[mimeType];

	if (extension === undefined) {
		return { note: refused('unsupported image type') };
	}

	if (typeof block.data !== 'string') {
		return { note: refused('image payload is empty') };
	}

	const compact = block.data.replace(/\s/g, '');
	const size = decodedLength(compact);

	if (size === undefined || size === 0) {
		return { note: refused('image payload is empty') };
	}

	if (!underCeiling(size)) {
		return {
			note: refused(
				`file must be under ${SESSION_UPLOAD_MAX_BYTES} bytes`,
			),
		};
	}

	const bytes = Buffer.from(compact, 'base64');

	return {
		image: {
			name: `mcp-image-${index}.${extension}`,
			mimeType,
			bytes,
		},
	};
};

/**
 * Text blocks stay text. An image block becomes bytes, or a short note
 * when it cannot be shown. An image is never JSON-stringified into the
 * text. Other block types keep that fallback.
 */
export const splitMcpToolContent = (
	content: unknown,
): {
	readonly text: string;
	readonly images: readonly McpToolImage[];
} => {
	if (!Array.isArray(content)) {
		return {
			text:
				typeof content === 'string' ? content : JSON.stringify(content),
			images: [],
		};
	}

	const parts: string[] = [];
	const images: McpToolImage[] = [];

	for (const block of content) {
		if (!isRecord(block) || typeof block.type !== 'string') {
			parts.push(JSON.stringify(block));
			continue;
		}

		if (block.type === 'text' && typeof block.text === 'string') {
			parts.push(block.text);
			continue;
		}

		if (block.type === 'image') {
			const taken = takeImage(block, images.length + 1);

			if ('image' in taken) {
				images.push(taken.image);
				continue;
			}

			parts.push(taken.note);
			continue;
		}

		parts.push(JSON.stringify(block));
	}

	return { text: parts.join('\n'), images };
};

/** `tools/call` content → the client result. Omits `images` when there are none. */
export const mcpToolCallResult = (
	content: unknown,
	isError: boolean,
): McpCallResult => {
	const split = splitMcpToolContent(content);

	return {
		ok: !isError,
		text: split.text,
		...(split.images.length > 0 ? { images: split.images } : {}),
	};
};
