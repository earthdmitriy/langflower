/**
 * Node types whose `command` input runs a shell command with no harness
 * permission ask. An agent that sets or tries such a command through
 * Langflower Tools is held to its own `bash` permission instead.
 */
export const SHELL_COMMAND_NODE_TYPES: readonly string[] = [
	'common-cli',
	'common-cli-gate',
];

/** The input of those nodes that holds the command. */
export const SHELL_COMMAND_INPUT = 'command';
