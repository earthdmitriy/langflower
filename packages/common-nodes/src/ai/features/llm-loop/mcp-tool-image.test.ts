import type { HitlUploadedFile } from '@langflower/node-sdk';
import { buildMcpHandle } from '@langflower/tools/build-mcp-handle';
import { describe, expect, it } from 'vitest';
import { buildAgentToolCtx } from '../../../run-host/run-host-services.js';
import { toOpenAiMessages } from '../openai/expand-chat-messages.js';
import { invokeInventoryTool } from './inventory-tool-round.js';
import { reduceLlmLoop } from './llm-loop-reducer.js';
import { initialLlmLoopState } from './llm-loop-types.js';

const PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('MCP tool image reaches the model', () => {
	it('hoists a png onto the next user turn as image_url', async () => {
		const stored = new Map<string, Uint8Array>();
		const png = Uint8Array.from(Buffer.from(PNG, 'base64'));
		const handles = await buildMcpHandle({
			client: {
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
					text: 'viewport',
					images: [
						{
							name: 'mcp-image-1.png',
							mimeType: 'image/png',
							bytes: png,
						},
					],
				}),
				close: async () => undefined,
			},
		});
		const toolCtx = buildAgentToolCtx(
			{ projectDir: '/tmp/demo', runId: 'run-1', nodeId: 'agent' },
			{
				stageSessionUpload: async (input) => {
					const file: HitlUploadedFile = {
						fileId: 'png-1',
						name: input.name,
						mimeType: input.mimeType,
						size: input.bytes.byteLength,
					};
					stored.set(file.fileId, Uint8Array.from(input.bytes));
					return file;
				},
			},
		);
		const call = {
			id: 'c1',
			name: handles[0]!.toolId,
			arguments: '{}',
		};
		const invoked = await invokeInventoryTool(handles, call, toolCtx);

		expect(invoked.ok).toBe(true);
		expect(invoked.text).toContain('viewport');
		expect(invoked.text).not.toContain(PNG);
		expect(invoked.text).not.toContain('base64');
		expect(invoked.text).not.toMatch(/data:/);
		expect(invoked.files?.[0]?.mimeType).toBe('image/png');

		const initial = initialLlmLoopState([
			{ role: 'user', content: 'what is on the page' },
		]);
		const prepared = reduceLlmLoop(initial, {
			type: 'round.prepared',
			messages: initial.committedMessages,
		});
		const calling = reduceLlmLoop(prepared, {
			type: 'stream.done',
			text: '',
			toolCalls: [call],
		});
		const done = reduceLlmLoop(calling, {
			type: 'tool.completed',
			call,
			result: invoked.text,
			...(invoked.files !== undefined ? { files: invoked.files } : {}),
		});
		const expanded = await toOpenAiMessages(done.committedMessages, {
			readSessionUpload: async (fileId) => {
				const bytes = stored.get(fileId);
				return bytes === undefined
					? { ok: false, message: 'missing' }
					: { ok: true, bytes };
			},
		});
		const hoist = expanded[expanded.length - 1];

		expect(hoist).toMatchObject({
			role: 'user',
			content: [
				{
					type: 'image_url',
					image_url: {
						url: expect.stringMatching(/^data:image\/png;base64,/),
					},
				},
			],
		});
		const toolMessages = expanded.filter(
			(message) => message.role === 'tool',
		);
		expect(JSON.stringify(toolMessages)).not.toContain(PNG);
		expect(JSON.stringify(toolMessages)).not.toMatch(/data:/);
	});
});
