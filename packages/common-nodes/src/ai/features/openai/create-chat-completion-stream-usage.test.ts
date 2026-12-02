import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatCompletionStreamChunk } from '../chat-completion-stream.js';
import { createChatCompletionStream } from './create-chat-completion-stream.js';

type RequestBody = { readonly stream_options?: unknown };

const sse = (payload: object): string => `data: ${JSON.stringify(payload)}\n\n`;

const chunkBase = {
	id: 'c1',
	object: 'chat.completion.chunk',
	created: 1,
	model: 'm',
};

/** A loopback OpenAI-compatible server that records each request body. */
const startServer = async (options: {
	readonly rejectStreamOptions: boolean;
}): Promise<{
	readonly server: Server;
	readonly baseURL: string;
	readonly bodies: RequestBody[];
}> => {
	const bodies: RequestBody[] = [];
	const server = createServer((request, response) => {
		let raw = '';
		request.on('data', (part: Buffer) => {
			raw += part.toString('utf8');
		});
		request.on('end', () => {
			const body = JSON.parse(raw) as RequestBody;
			bodies.push(body);

			if (
				body.stream_options !== undefined &&
				options.rejectStreamOptions
			) {
				response.writeHead(400, { 'content-type': 'application/json' });
				response.end(
					JSON.stringify({
						error: {
							message: "Unknown parameter: 'stream_options'",
						},
					}),
				);
				return;
			}

			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write(
				sse({
					...chunkBase,
					choices: [
						{
							index: 0,
							delta: { content: 'Hi' },
							finish_reason: null,
						},
					],
				}),
			);
			response.write(
				sse({
					...chunkBase,
					choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
				}),
			);

			if (body.stream_options !== undefined) {
				response.write(
					sse({
						...chunkBase,
						choices: [],
						usage: {
							prompt_tokens: 12,
							completion_tokens: 5,
							prompt_tokens_details: { cached_tokens: 8 },
						},
					}),
				);
			}

			response.end('data: [DONE]\n\n');
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve);
	});
	const { port } = server.address() as AddressInfo;

	return { server, baseURL: `http://127.0.0.1:${port}/v1`, bodies };
};

const lastChunk = async (
	baseURL: string,
): Promise<ChatCompletionStreamChunk | undefined> => {
	const factory = createChatCompletionStream({
		resolveProvider: async () => ({ apiKey: 'test', baseURL }),
	});
	const stream = await factory({
		providerId: 'local',
		model: 'm',
		messages: [{ role: 'user', content: 'Hi' }],
	});
	let last: ChatCompletionStreamChunk | undefined;

	for await (const chunk of stream) {
		last = chunk;
	}

	return last;
};

describe('createChatCompletionStream usage', () => {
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

	it('asks for usage and reports it on the done chunk', async () => {
		const started = await startServer({ rejectStreamOptions: false });
		server = started.server;

		const done = await lastChunk(started.baseURL);

		expect(started.bodies).toHaveLength(1);
		expect(started.bodies[0]?.stream_options).toEqual({
			include_usage: true,
		});
		expect(done).toMatchObject({
			kind: 'done',
			text: 'Hi',
			usage: { inputTokens: 12, outputTokens: 5, cachedInputTokens: 8 },
		});
	});

	it('retries once without stream_options when the server rejects it', async () => {
		const started = await startServer({ rejectStreamOptions: true });
		server = started.server;

		const done = await lastChunk(started.baseURL);

		expect(started.bodies).toHaveLength(2);
		expect(started.bodies[1]?.stream_options).toBeUndefined();
		expect(done).toMatchObject({
			kind: 'done',
			text: 'Hi',
			usage: { inputTokens: null, outputTokens: null },
		});
	});
});
