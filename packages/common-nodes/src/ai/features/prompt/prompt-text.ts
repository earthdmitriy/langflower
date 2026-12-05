/**
 * A wired value as prompt text: strings as they are, other primitives via
 * `String`, anything else (objects, functions, nothing) as ''.
 */
export const promptText = (value: unknown): string => {
	if (typeof value === 'string') {
		return value;
	}
	return typeof value === 'number' ||
		typeof value === 'boolean' ||
		typeof value === 'bigint'
		? String(value)
		: '';
};
