import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { connectMcpStdioFromCli } from './mcp-stdio-client.js';

const echoServerPath = path.resolve(
	fileURLToPath(new URL('.', import.meta.url)),
	'../../../../tests/fixtures/mcp/echo-server.mjs',
);

const PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('mcp stdio image content', () => {
	it('returns a text-only echo unchanged and a png beside the text', async () => {
		const client = await connectMcpStdioFromCli({
			commandLine: `${JSON.stringify(process.execPath)} ${JSON.stringify(echoServerPath)}`,
		});

		try {
			const echo = await client.callTool('echo', { message: 'hi' });
			expect(echo).toEqual({ ok: true, text: 'echo:hi' });

			const picture = await client.callTool('picture', {});
			expect(picture.ok).toBe(true);
			expect(picture.text).toBe('viewport');
			expect(picture.text).not.toContain(PNG);
			expect(picture.text).not.toContain('base64');
			expect(picture.text).not.toMatch(/data:/);
			expect(picture.images?.[0]).toMatchObject({
				name: 'mcp-image-1.png',
				mimeType: 'image/png',
			});
			expect(picture.images?.[0]?.bytes[0]).toBe(0x89);
		} finally {
			await client.close();
		}
	});
});
