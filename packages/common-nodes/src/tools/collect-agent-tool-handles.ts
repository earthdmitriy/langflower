import type { ToolHandle } from '@langflower/node-sdk';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isToolHandle = (value: unknown): value is ToolHandle => {
	if (!isRecord(value)) {
		return false;
	}

	return (
		typeof value.toolId === 'string' &&
		typeof value.name === 'string' &&
		typeof value.description === 'string' &&
		typeof value.inputSchema === 'object' &&
		value.inputSchema !== null &&
		typeof value.invoke === 'function'
	);
};

/** Flatten multi-wire values that may be single handles or arrays (packs). */
export const flattenToolHandles = (
	wired: readonly unknown[],
): readonly ToolHandle[] =>
	wired.flatMap((item) => {
		if (Array.isArray(item)) {
			return item.filter(isToolHandle);
		}

		if (isToolHandle(item)) {
			return [item];
		}

		return [];
	});

/**
 * Flatten a tools wire (single handle, pack, or `multi: 'combine'` array)
 * and last-wins on `toolId`.
 */
export const lastWinsToolHandles = (wired: unknown): readonly ToolHandle[] => {
	const flattened = Array.isArray(wired)
		? flattenToolHandles(wired)
		: flattenToolHandles(
				wired === undefined || wired === null ? [] : [wired],
			);
	const byId = new Map<string, ToolHandle>();
	for (const handle of flattened) {
		byId.set(handle.toolId, handle);
	}

	return [...byId.values()];
};

/**
 * Flatten a tools wire and give repeated `toolId`s an index suffix in slot
 * order, so two canvas tools with one name stay callable: the first keeps its
 * name, later ones become `name_2`, `name_3`. `toolId` and `name` are both
 * renamed because the model only sees one of them. The same handle object
 * wired twice is one tool.
 */
export const indexDuplicateToolHandles = (
	wired: unknown,
): readonly ToolHandle[] => {
	const flattened = Array.isArray(wired)
		? flattenToolHandles(wired)
		: flattenToolHandles(
				wired === undefined || wired === null ? [] : [wired],
			);
	const seen = new Set<ToolHandle>();
	const used = new Set<string>();
	const result: ToolHandle[] = [];

	for (const handle of flattened) {
		if (seen.has(handle)) {
			continue;
		}

		seen.add(handle);

		if (!used.has(handle.toolId)) {
			used.add(handle.toolId);
			result.push(handle);
			continue;
		}

		let index = 2;
		while (used.has(`${handle.toolId}_${String(index)}`)) {
			index += 1;
		}

		const toolId = `${handle.toolId}_${String(index)}`;
		used.add(toolId);
		result.push({
			...handle,
			toolId,
			name: `${handle.name} ${String(index)}`,
		});
	}

	return result;
};

/**
 * Agent inventory: EC ∪ port for tools.
 * No catalog list, no inventory allowlist filter (server already filtered EC).
 * Repeated `toolId`s on the wired port get an index suffix. `liveTools` (the
 * editor's current wiring) is indexed the same way and then replaces the
 * frozen `toolsPort` snapshot by `toolId`, so a hot-swapped handle wins over
 * its stale copy. Later `toolHandles` last-wins on `toolId` (jsonc MCP after
 * builtins).
 */
export const collectAgentToolHandles = (options: {
	readonly toolHandles: readonly ToolHandle[] | undefined;
	readonly toolsPort: unknown;
	readonly liveTools?: unknown;
}): readonly ToolHandle[] => {
	const byId = new Map<string, ToolHandle>();

	for (const handle of indexDuplicateToolHandles(options.toolsPort)) {
		byId.set(handle.toolId, handle);
	}

	for (const handle of indexDuplicateToolHandles(options.liveTools)) {
		byId.set(handle.toolId, handle);
	}

	for (const handle of options.toolHandles ?? []) {
		byId.set(handle.toolId, handle);
	}

	return [...byId.values()];
};
