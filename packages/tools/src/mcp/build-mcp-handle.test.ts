import type { HitlUploadedFile } from '@langflower/node-sdk';
import { describe, expect, it } from 'vitest';
import type { StageSessionUpload } from '../builtins/types.js';
import { buildMcpHandle } from './build-mcp-handle.js';
import type { McpClient } from './mcp-client-types.js';
import { splitMcpToolContent } from './split-mcp-tool-content.js';

const PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const clientWith = (content: unknown): McpClient => {
	const split = splitMcpToolContent(content);

	return {
		serverName: 'picture',
		listTools: async () => [
			{
				name: 'shot',
				description: 'Take a screenshot',
				inputSchema: { type: 'object', properties: {} },
			},
		],
		callTool: async () => ({
			ok: true,
			text: split.text,
			...(split.images.length > 0 ? { images: split.images } : {}),
		}),
		close: async () => undefined,
	};
};

describe('buildMcpHandle images', () => {
	it('stages a png and leaves the payload out of the tool text', async () => {
		const stored = new Map<string, Uint8Array>();
		let persist: boolean | undefined;
		const stageSessionUpload: StageSessionUpload = async (input) => {
			persist = input.persist;
			const file: HitlUploadedFile = {
				fileId: 'file-1',
				name: input.name,
				mimeType: input.mimeType,
				size: input.bytes.byteLength,
			};
			stored.set(file.fileId, input.bytes);
			return file;
		};
		const [handle] = await buildMcpHandle({
			client: clientWith([
				{ type: 'text', text: 'viewport' },
				{ type: 'image', data: PNG, mimeType: 'image/png' },
			]),
		});
		const box: { files: HitlUploadedFile[] } = { files: [] };
		const text = await handle!.invoke(
			{},
			{
				projectDir: '/tmp/demo',
				runId: 'run-1',
				stageSessionUpload,
				stagedSessionUpload: box,
			},
		);

		expect(text).toContain('viewport');
		expect(text).toContain('mcp-image-1.png (image/png,');
		expect(text).not.toContain(PNG);
		expect(text).not.toContain('base64');
		expect(text).not.toMatch(/data:/);
		expect(box.files).toEqual([
			{
				fileId: 'file-1',
				name: 'mcp-image-1.png',
				mimeType: 'image/png',
				size: stored.get('file-1')?.byteLength,
			},
		]);
		expect(box.files[0]?.mimeType).toBe('image/png');
		expect(persist).toBe(false);
	});

	it('says the image was not attached when the hook is missing', async () => {
		const [handle] = await buildMcpHandle({
			client: clientWith([
				{ type: 'text', text: 'viewport' },
				{ type: 'image', data: PNG, mimeType: 'image/png' },
			]),
		});
		const text = await handle!.invoke(
			{},
			{ projectDir: '/tmp/demo', runId: 'run-1' },
		);

		expect(text).toContain('viewport');
		expect(text).toContain(
			'MCP image was not attached: no session upload hook is bound.',
		);
		expect(text).not.toContain(PNG);
		expect(text).not.toContain('base64');
	});

	it('returns text only when the call has no image', async () => {
		const [handle] = await buildMcpHandle({
			client: clientWith([{ type: 'text', text: 'echo:hi' }]),
		});
		const text = await handle!.invoke(
			{},
			{ projectDir: '/tmp/demo', runId: 'run-1' },
		);

		expect(text).toBe('echo:hi');
	});
});
