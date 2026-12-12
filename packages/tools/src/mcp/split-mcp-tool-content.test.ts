import { SESSION_UPLOAD_MAX_BYTES } from '@langflower/node-sdk';
import { describe, expect, it } from 'vitest';
import {
	mcpToolCallResult,
	splitMcpToolContent,
} from './split-mcp-tool-content.js';

const PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('splitMcpToolContent', () => {
	it('keeps a text-only result unchanged', () => {
		expect(mcpToolCallResult('echo:hi', false)).toEqual({
			ok: true,
			text: 'echo:hi',
		});
		expect(
			mcpToolCallResult([{ type: 'text', text: 'echo:hi' }], false),
		).toEqual({ ok: true, text: 'echo:hi' });
	});

	it('keeps text and lifts a png without putting the payload in the text', () => {
		const split = splitMcpToolContent([
			{ type: 'text', text: 'viewport' },
			{ type: 'image', data: PNG, mimeType: 'image/png' },
		]);

		expect(split.text).toBe('viewport');
		expect(split.text).not.toContain('base64');
		expect(split.text).not.toMatch(/data:/);
		expect(split.text).not.toContain(PNG);
		expect(split.images).toHaveLength(1);
		expect(split.images[0]).toMatchObject({
			name: 'mcp-image-1.png',
			mimeType: 'image/png',
		});
		expect(split.images[0]?.bytes[0]).toBe(0x89);
		expect(split.images[0]?.bytes.byteLength).toBeLessThan(PNG.length);
	});

	it('numbers several images and still stringifies a non-image block', () => {
		const split = splitMcpToolContent([
			{ type: 'image', data: PNG, mimeType: 'image/png' },
			{ type: 'image', data: PNG, mimeType: 'image/jpeg' },
			{ type: 'resource', uri: 'file://note.txt' },
		]);

		expect(split.images.map((image) => image.name)).toEqual([
			'mcp-image-1.png',
			'mcp-image-2.jpg',
		]);
		expect(split.text).toContain('"type":"resource"');
		expect(split.text).not.toContain(PNG);
	});

	it('refuses an unsupported image type without stringifying the block', () => {
		const payload = 'QUJDRA==';
		const split = splitMcpToolContent([
			{
				type: 'image',
				data: payload,
				mimeType: 'image/bmp',
			},
		]);

		expect(split.images).toEqual([]);
		expect(split.text).toBe(
			'MCP image was not attached: unsupported image type',
		);
		expect(split.text).not.toContain(payload);
		expect(split.text).not.toContain('base64');
	});

	it('refuses an image over the session upload ceiling without copying the payload', () => {
		const oversized = 'A'.repeat(
			Math.ceil(SESSION_UPLOAD_MAX_BYTES / 3) * 4,
		);
		const split = splitMcpToolContent([
			{ type: 'text', text: 'page' },
			{ type: 'image', data: oversized, mimeType: 'image/png' },
		]);

		expect(split.images).toEqual([]);
		expect(split.text).toBe(
			`page\nMCP image was not attached: file must be under ${SESSION_UPLOAD_MAX_BYTES} bytes`,
		);
		expect(split.text).not.toContain(oversized.slice(0, 32));
		expect(split.text.length).toBeLessThan(200);
	});
});
