import type { LlmUsageCounts } from '@langflower/node-sdk/llm';
import type { CreateChatCompletionStream } from './chat-completion-stream.js';

/**
 * Simulated argument streaming: `toolCallStarted`, then `steps` progress
 * chunks `stepMs` apart, then the `done` chunk.
 */
type ScriptedGenerating = {
	readonly steps: number;
	readonly stepMs: number;
};

type ScriptedToolCall = {
	readonly name: string;
	readonly arguments?: unknown;
	readonly generating?: ScriptedGenerating;
};

const parseScriptedGenerating = (
	value: unknown,
): ScriptedGenerating | undefined => {
	if (value === null || typeof value !== 'object') {
		return undefined;
	}

	const { steps, stepMs } = value as Record<string, unknown>;

	return typeof steps === 'number' && steps >= 0
		? { steps, stepMs: typeof stepMs === 'number' ? stepMs : 0 }
		: undefined;
};

/** Usage a scripted turn reports when it names none. Fixed, so tests can assert it. */
export const DEFAULT_SCRIPTED_USAGE: LlmUsageCounts = {
	inputTokens: 10,
	outputTokens: 5,
};

export type ScriptedTurn = (
	| { readonly toolCalls: readonly ScriptedToolCall[] }
	| { readonly text: string }
	/** The provider fails this turn with this message. */
	| { readonly error: string }
) & { readonly usage?: LlmUsageCounts };

const parseScriptedUsage = (value: unknown): LlmUsageCounts | undefined => {
	if (value === null || typeof value !== 'object') {
		return undefined;
	}

	const { inputTokens, outputTokens } = value as Record<string, unknown>;

	return typeof inputTokens === 'number' && typeof outputTokens === 'number'
		? { inputTokens, outputTokens }
		: undefined;
};

const usageField = (value: unknown): { readonly usage?: LlmUsageCounts } => {
	const usage = parseScriptedUsage(value);

	return usage !== undefined ? { usage } : {};
};

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

export const parseScriptedTurns = (
	value: unknown,
): readonly ScriptedTurn[] | undefined => {
	if (!Array.isArray(value) || value.length === 0) {
		return undefined;
	}

	const turns: ScriptedTurn[] = [];

	for (const item of value) {
		if (item === null || typeof item !== 'object') {
			continue;
		}

		const record = item as Record<string, unknown>;

		if (Array.isArray(record.toolCalls)) {
			const toolCalls = record.toolCalls
				.filter(
					(call): call is ScriptedToolCall =>
						call !== null &&
						typeof call === 'object' &&
						typeof (call as ScriptedToolCall).name === 'string',
				)
				.map((call) => {
					const generating = parseScriptedGenerating(call.generating);
					return {
						name: call.name,
						...(call.arguments !== undefined
							? { arguments: call.arguments }
							: {}),
						...(generating !== undefined ? { generating } : {}),
					};
				});
			turns.push({ toolCalls, ...usageField(record.usage) });
			continue;
		}

		if (typeof record.text === 'string') {
			turns.push({ text: record.text, ...usageField(record.usage) });
		}

		if (typeof record.error === 'string') {
			turns.push({ error: record.error });
		}
	}

	return turns.length > 0 ? turns : undefined;
};

/**
 * Deterministic `CreateChatCompletionStream` for CI / demos. Cursor advances
 * across calls so multi-turn scripts keep working in one session.
 */
export const createScriptedFactory = (
	turns: readonly ScriptedTurn[],
): CreateChatCompletionStream => {
	let index = 0;

	return () => {
		const turn = turns[index] ?? { text: '' };
		index += 1;

		return Promise.resolve(
			(async function* () {
				const usage = turn.usage ?? DEFAULT_SCRIPTED_USAGE;

				if ('error' in turn) {
					throw new Error(turn.error);
				}

				if ('toolCalls' in turn) {
					const calls = turn.toolCalls.map((call, callIndex) => ({
						id: `script_${index}_${callIndex}`,
						name: call.name,
						arguments:
							typeof call.arguments === 'string'
								? call.arguments
								: JSON.stringify(call.arguments ?? {}),
						generating: call.generating,
					}));

					for (const call of calls) {
						if (call.generating === undefined) {
							continue;
						}

						const startedAt = Date.now();
						yield {
							kind: 'toolCallStarted' as const,
							callId: call.id,
							name: call.name,
						};

						for (
							let step = 1;
							step <= call.generating.steps;
							step += 1
						) {
							await sleep(call.generating.stepMs);
							yield {
								kind: 'toolCallProgress' as const,
								callId: call.id,
								name: call.name,
								chars: Math.round(
									(call.arguments.length * step) /
										call.generating.steps,
								),
								elapsedMs: Date.now() - startedAt,
							};
						}
					}

					yield {
						kind: 'done' as const,
						text: '',
						usage,
						tool_calls: calls.map(
							({ id, name, arguments: args }) => ({
								id,
								name,
								arguments: args,
							}),
						),
					};
					return;
				}

				if (turn.text.length > 0) {
					yield { kind: 'draft' as const, text: turn.text };
				}

				yield { kind: 'done' as const, text: turn.text, usage };
			})(),
		);
	};
};
