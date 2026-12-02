import type { ToolHandle } from '@langflower/node-sdk';
import { firstValueFrom, toArray } from 'rxjs';
import { describe, expect, it } from 'vitest';
import type {
	ChatCompletionStreamChunk,
	CreateChatCompletionStreamArgs,
} from '../chat-completion-stream.js';
import { buildAgentToolCtx } from '../../../run-host/run-host-services.js';
import { runAgentLoop } from './run-agent-loop.js';

const echoTool: ToolHandle = {
	toolId: 'echo',
	name: 'echo',
	description: 'echo',
	inputSchema: { type: 'object', properties: {} },
	invoke: async () => 'ok',
};

/** One `done` chunk per call, in order. */
const scriptedFactory = (rounds: readonly ChatCompletionStreamChunk[]) => {
	let next = 0;

	return async (_args: CreateChatCompletionStreamArgs) => {
		const done: ChatCompletionStreamChunk = rounds[next] ?? {
			kind: 'done',
			text: '',
		};
		next += 1;

		return (async function* () {
			yield done;
		})();
	};
};

const toolCtx = buildAgentToolCtx(
	{ projectDir: '/p', runId: 'run-1' },
	{
		authorize: async () => 'allow' as const,
		denyPaths: [],
		allowedHosts: [],
	},
);

describe('runAgentLoop usage', () => {
	it('emits one usage record per completion across tool-loop rounds', async () => {
		const chunks = await firstValueFrom(
			runAgentLoop({
				factory: scriptedFactory([
					{
						kind: 'done',
						text: '',
						tool_calls: [
							{ id: 'c1', name: 'echo', arguments: '{}' },
						],
						usage: {
							inputTokens: 10,
							outputTokens: 2,
							cachedInputTokens: 4,
						},
					},
					{
						kind: 'done',
						text: 'all done',
						usage: {
							inputTokens: 20,
							outputTokens: 3,
							reasoningTokens: 1,
						},
					},
				]),
				providerId: 'prov',
				model: 'mod',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [echoTool],
				toolCtx,
				maxIterations: 4,
			}).pipe(toArray()),
		);

		expect(chunks.filter((chunk) => chunk.kind === 'usage')).toEqual([
			{
				kind: 'usage',
				provider: 'prov',
				model: 'mod',
				inputTokens: 10,
				outputTokens: 2,
				cachedInputTokens: 4,
			},
			{
				kind: 'usage',
				provider: 'prov',
				model: 'mod',
				inputTokens: 20,
				outputTokens: 3,
				reasoningTokens: 1,
			},
		]);
		expect(chunks.at(-1)).toEqual({ kind: 'response', text: 'all done' });
	});

	it('records null tokens when the provider reports no usage', async () => {
		const chunks = await firstValueFrom(
			runAgentLoop({
				factory: scriptedFactory([{ kind: 'done', text: 'hi' }]),
				providerId: 'prov',
				model: 'mod',
				messages: [{ role: 'user', content: 'hi' }],
				tools: [],
				maxIterations: 1,
			}).pipe(toArray()),
		);

		expect(chunks.filter((chunk) => chunk.kind === 'usage')).toEqual([
			{
				kind: 'usage',
				provider: 'prov',
				model: 'mod',
				inputTokens: null,
				outputTokens: null,
			},
		]);
	});
});
