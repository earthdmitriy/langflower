/**
 * Resolve chat provider/model from node params with optional host default
 * (`LangflowerConfig.model` parsed into promptContext `defaultChat`).
 */

export type ResolvedChatProviderModel = {
	readonly providerId: string;
	readonly model: string;
};

export const resolveChatProviderModel = (
	params: Readonly<Record<string, unknown>>,
	defaultChat?: {
		readonly providerId: string;
		readonly model: string;
	},
): ResolvedChatProviderModel => {
	// TODO(lint): no-base-to-string — 2 findings in this file; value is untyped; String() on objects needs a typed source.
	const fromParamsProvider = String(params['providerId'] ?? '').trim();
	const fromParamsModel = String(params['model'] ?? '').trim();
	return {
		providerId: fromParamsProvider || defaultChat?.providerId || '',
		model: fromParamsModel || defaultChat?.model || '',
	};
};
