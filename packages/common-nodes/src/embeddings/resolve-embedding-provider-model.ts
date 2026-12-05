/**
 * Resolve embedding provider/model from node params with optional host
 * default (`LangflowerConfig.embedding` parsed into embed `defaultEmbedding`).
 */

export type ResolvedEmbeddingProviderModel = {
	readonly providerId: string;
	readonly model: string;
};

export const resolveEmbeddingProviderModel = (
	params: Readonly<Record<string, unknown>>,
	defaultEmbedding?: {
		readonly providerId: string;
		readonly model: string;
	},
): ResolvedEmbeddingProviderModel => {
	// TODO(lint): no-base-to-string — 2 findings in this file; value is untyped; String() on objects needs a typed source.
	const fromParamsProvider = String(params['providerId'] ?? '').trim();
	const fromParamsModel = String(params['model'] ?? '').trim();
	return {
		providerId: fromParamsProvider || defaultEmbedding?.providerId || '',
		model: fromParamsModel || defaultEmbedding?.model || '',
	};
};
