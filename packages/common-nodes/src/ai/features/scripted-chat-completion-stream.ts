import type { LlmUsageCounts } from '@langflower/node-sdk/llm';
import type { CreateChatCompletionStream } from './chat-completion-stream.js';

type ScriptedToolCall = {
	readonly name: string;
	readonly arguments?: unknown;
};

/** Usage a scripted turn reports when it names none. Fixed, so tests can assert it. */
export const DEFAULT_SCRIPTED_USAGE: LlmUsageCounts = {
	inputTokens: 10,
	outputTokens: 5,
};

export type ScriptedTurn = (
	| { readonly toolCalls: readonly ScriptedToolCall[] }
	| { readonly text: string }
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
				.map((call) => ({
					name: call.name,
					...(call.arguments !== undefined
						? { arguments: call.arguments }
						: {}),
				}));
			turns.push({ toolCalls, ...usageField(record.usage) });
			continue;
		}

		if (typeof record.text === 'string') {
			turns.push({ text: record.text, ...usageField(record.usage) });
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

	return async () => {
		const turn = turns[index] ?? { text: '' };
		index += 1;

		return (async function* () {
			const usage = turn.usage ?? DEFAULT_SCRIPTED_USAGE;

			if ('toolCalls' in turn) {
				yield {
					kind: 'done' as const,
					text: '',
					usage,
					tool_calls: turn.toolCalls.map((call, callIndex) => ({
						id: `script_${index}_${callIndex}`,
						name: call.name,
						arguments:
							typeof call.arguments === 'string'
								? call.arguments
								: JSON.stringify(call.arguments ?? {}),
					})),
				};
				return;
			}

			if (turn.text.length > 0) {
				yield { kind: 'draft' as const, text: turn.text };
			}

			yield { kind: 'done' as const, text: turn.text, usage };
		})();
	};
};
