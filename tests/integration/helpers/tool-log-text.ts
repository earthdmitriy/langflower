import { isToolLogEntry } from '@langflower/node-sdk/llm';

/**
 * Text line of one `toolLog` port value: a call entry, a call-less line
 * with staged files, or a plain string.
 */
export const toolLogText = (value: unknown): string => {
	if (isToolLogEntry(value)) {
		return value.text;
	}

	if (
		typeof value === 'object' &&
		value !== null &&
		'text' in value &&
		typeof value.text === 'string'
	) {
		return value.text;
	}

	return String(value);
};
