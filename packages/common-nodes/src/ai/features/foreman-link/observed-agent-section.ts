/**
 * System prompt section for an agent with a Foreman wired (foreman epic,
 * Default system prompts). Without a Foreman the prompt is unchanged.
 */
const observedAgentSection = (foremanTitle: string): string =>
	[
		`You are observed by the Foreman agent "${foremanTitle}". During the run it`,
		'may pause you and send instructions; they arrive as user messages that start',
		`with [Foreman ${foremanTitle}]. Follow them as you would the operator's. Your`,
		'final answer is reviewed against the tool calls you made in that turn before it',
		'is accepted, so state only what you actually did.',
	].join('\n');

/** Append the observed-agent section after the system prompt. */
export const withObservedAgentSection = (
	systemPrompt: string,
	foremanTitle: string | undefined,
): string =>
	foremanTitle === undefined
		? systemPrompt
		: [systemPrompt, observedAgentSection(foremanTitle)]
				.filter((part) => part.trim().length > 0)
				.join('\n\n---\n\n');
