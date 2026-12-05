/** A port value as text: nothing as '', strings as they are, the rest as JSON. */
export const textOf = (value: unknown): string => {
	if (value === null || value === undefined) {
		return '';
	}
	return typeof value === 'string' ? value : JSON.stringify(value);
};
