import { describe, expect, it } from 'vitest';
import { critiqueNode } from './critique/node.js';
import { fakeLlmNode } from './fake-llm/node.js';
import { openAiLlmNode } from './openai-llm/node.js';
import { reviewNode } from './review/node.js';
import { subAgentNode } from './sub-agent/node.js';

describe('shipped LLM nodes report usage', () => {
	it.each([
		['OpenAI-compatible LLM', openAiLlmNode],
		['Fake LLM', fakeLlmNode],
		['Review', reviewNode],
		['Critique', critiqueNode],
		['Sub-Agent', subAgentNode],
	])(
		'%s has a usage output outside the work log and a state hook',
		(_name, node) => {
			const usage = node.outputsConfigs.find(
				(config) => config.portId === 'usage',
			);

			expect(usage).toBeDefined();
			expect(usage?.feed?.role).toBe('none');
			expect(node.getInstance().state).toBeDefined();
		},
	);
});
