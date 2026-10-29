/**
 * OpenAI-compatible function-name slug for a canvas tool. Falls back to the
 * node id, then to `fallback`, when the name has no usable characters.
 */
export const slugToolId = (
	name: string,
	nodeId: string,
	fallback: string,
): string => {
	const slug = (raw: string): string =>
		raw
			.replace(/[^a-zA-Z0-9_-]+/g, '_')
			.replace(/^_+|_+$/g, '')
			.slice(0, 64);

	const fromName = slug(name.trim());
	if (fromName.length > 0) {
		return fromName;
	}

	const fromNode = slug(nodeId);
	return fromNode.length > 0 ? fromNode : fallback;
};
