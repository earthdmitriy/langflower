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
	const providerParam = params['providerId'];
	const modelParam = params['model'];
	const fromParamsProvider =
		typeof providerParam === 'string' ? providerParam.trim() : '';
	const fromParamsModel =
		typeof modelParam === 'string' ? modelParam.trim() : '';
	return {
		providerId: fromParamsProvider || defaultEmbedding?.providerId || '',
		model: fromParamsModel || defaultEmbedding?.model || '',
	};
};
