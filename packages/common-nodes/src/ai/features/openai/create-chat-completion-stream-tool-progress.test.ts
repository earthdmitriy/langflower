import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatCompletionStreamChunk } from '../chat-completion-stream.js';
import {
	createChatCompletionStream,
	toolCallActivity,
	type ToolCallAccumulator,
} from './create-chat-completion-stream.js';

const acc = (
	entries: readonly (readonly [number, ToolCallAccumulator])[],
): ReadonlyMap<number, ToolCallAccumulator> => new Map(entries);

describe('toolCallActivity', () => {
	it('announces a call once, the first time it has a name', () => {
		const unnamed = toolCallActivity(
			acc([[0, { id: 'c1', name: '', arguments: '' }]]),
			new Map(),
			[0],
			1000,
		);
		expect(unnamed.chunks).toEqual([]);

		const first = toolCallActivity(
			acc([[0, { id: 'c1', name: 'write', arguments: '' }]]),
			unnamed.tracks,
			[0],
			1000,
		);
		expect(first.chunks).toEqual([
			{ kind: 'toolCallStarted', callId: 'c1', name: 'write' },
		]);

		const again = toolCallActivity(
			acc([[0, { id: 'c1', name: 'write', arguments: '{"a' }]]),
			first.tracks,
			[0],
			1500,
		);
		expect(again.chunks).toEqual([]);
	});

	it('reports progress at most every 2 s with size and age', () => {
		const started = toolCallActivity(
			acc([[0, { id: 'c1', name: 'write', arguments: '' }]]),
			new Map(),
			[0],
			0,
		);
		const early = toolCallActivity(
			acc([[0, { id: 'c1', name: 'write', arguments: 'x'.repeat(10) }]]),
			started.tracks,
			[0],
			1999,
		);
		expect(early.chunks).toEqual([]);

		const due = toolCallActivity(
			acc([[0, { id: 'c1', name: 'write', arguments: 'x'.repeat(40) }]]),
			early.tracks,
			[0],
			2000,
		);
		expect(due.chunks).toEqual([
			{
				kind: 'toolCallProgress',
				callId: 'c1',
				name: 'write',
				chars: 40,
				elapsedMs: 2000,
			},
		]);

		const throttled = toolCallActivity(
			acc([[0, { id: 'c1', name: 'write', arguments: 'x'.repeat(50) }]]),
			due.tracks,
			[0],
			3000,
		);
		expect(throttled.chunks).toEqual([]);
	});

	it('uses the same fallback id as the final call when none is sent', () => {
		const { chunks } = toolCallActivity(
			acc([[0, { id: '', name: 'read', arguments: '' }]]),
			new Map(),
			[0],
			0,
		);
		expect(chunks).toEqual([
			{ kind: 'toolCallStarted', callId: 'call_read', name: 'read' },
		]);
	});
});

const sse = (payload: object): string => `data: ${JSON.stringify(payload)}\n\n`;

const chunkBase = {
	id: 'c1',
	object: 'chat.completion.chunk',
	created: 1,
	model: 'm',
};

const toolDelta = (delta: object): string =>
	sse({
		...chunkBase,
		choices: [
			{
				index: 0,
				delta: { tool_calls: [{ index: 0, ...delta }] },
				finish_reason: null,
			},
		],
	});

describe('createChatCompletionStream tool-call activity', () => {
	let server: Server | undefined;

	afterEach(async () => {
		await new Promise<void>((resolve) => {
			if (server === undefined) {
				resolve();
				return;
			}

			server.close(() => {
				resolve();
			});
			server.closeAllConnections();
		});
		server = undefined;
	});

	it('yields toolCallStarted on the first named delta, before done', async () => {
		server = createServer((request, response) => {
			request.resume();
			request.on('end', () => {
				response.writeHead(200, {
					'content-type': 'text/event-stream',
				});
				response.write(
					toolDelta({
						id: 'call-1',
						type: 'function',
						function: { name: 'write', arguments: '' },
					}),
				);
				response.write(
					toolDelta({ function: { arguments: '{"path":' } }),
				);
				response.write(toolDelta({ function: { arguments: '"a"}' } }));
				response.write(
					sse({
						...chunkBase,
						choices: [
							{
								index: 0,
								delta: {},
								finish_reason: 'tool_calls',
							},
						],
					}),
				);
				response.end('data: [DONE]\n\n');
			});
		});
		await new Promise<void>((resolve) => {
			server?.listen(0, '127.0.0.1', resolve);
		});
		const { port } = server.address() as AddressInfo;

		const factory = createChatCompletionStream({
			resolveProvider: async () => ({
				apiKey: 'test',
				baseURL: `http://127.0.0.1:${port}/v1`,
			}),
		});
		const stream = await factory({
			providerId: 'local',
			model: 'm',
			messages: [{ role: 'user', content: 'Hi' }],
		});
		const chunks: ChatCompletionStreamChunk[] = [];
		for await (const chunk of stream) {
			chunks.push(chunk);
		}

		expect(chunks.map((chunk) => chunk.kind)).toEqual([
			'toolCallStarted',
			'done',
		]);
		expect(chunks[0]).toEqual({
			kind: 'toolCallStarted',
			callId: 'call-1',
			name: 'write',
		});
		expect(chunks[1]).toMatchObject({
			tool_calls: [
				{ id: 'call-1', name: 'write', arguments: '{"path":"a"}' },
			],
		});
	});
});
