export type DirectedEdge = {
	readonly from: string;
	readonly to: string;
};

/**
 * Tarjan strongly connected components. Members of each component and the
 * components themselves are sorted by id so the result does not depend on
 * input order. Self-loops do not make a component.
 */
export const stronglyConnectedComponents = (
	ids: readonly string[],
	edges: readonly DirectedEdge[],
): readonly (readonly string[])[] => {
	const sortedIds = [...ids].sort();
	const members = new Set(sortedIds);
	const successors = new Map<string, readonly string[]>(
		sortedIds.map((id) => [
			id,
			[
				...new Set(
					edges
						.filter(
							(edge) =>
								edge.from === id &&
								edge.to !== id &&
								members.has(edge.to),
						)
						.map((edge) => edge.to),
				),
			].sort(),
		]),
	);

	const index = new Map<string, number>();
	const lowlink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const components: string[][] = [];
	let counter = 0;

	const visit = (id: string): void => {
		index.set(id, counter);
		lowlink.set(id, counter);
		counter += 1;
		stack.push(id);
		onStack.add(id);

		for (const next of successors.get(id) ?? []) {
			if (!index.has(next)) {
				visit(next);
				lowlink.set(
					id,
					Math.min(lowlink.get(id) ?? 0, lowlink.get(next) ?? 0),
				);
			} else if (onStack.has(next)) {
				lowlink.set(
					id,
					Math.min(lowlink.get(id) ?? 0, index.get(next) ?? 0),
				);
			}
		}

		if (lowlink.get(id) === index.get(id)) {
			const component: string[] = [];
			let member: string | undefined;
			do {
				member = stack.pop();
				if (member !== undefined) {
					onStack.delete(member);
					component.push(member);
				}
			} while (member !== undefined && member !== id);
			components.push(component.sort());
		}
	};

	for (const id of sortedIds) {
		if (!index.has(id)) {
			visit(id);
		}
	}

	return components.sort((left, right) =>
		(left[0] ?? '').localeCompare(right[0] ?? ''),
	);
};

/** Weakly connected components, sorted by smallest member id. */
export const weaklyConnectedComponents = (
	ids: readonly string[],
	edges: readonly DirectedEdge[],
): readonly (readonly string[])[] => {
	const sortedIds = [...ids].sort();
	const members = new Set(sortedIds);
	const seen = new Set<string>();
	const components: string[][] = [];

	for (const start of sortedIds) {
		if (seen.has(start)) {
			continue;
		}
		const component: string[] = [];
		const pending = [start];
		seen.add(start);
		while (pending.length > 0) {
			const id = pending.pop();
			if (id === undefined) {
				break;
			}
			component.push(id);
			for (const edge of edges) {
				const other =
					edge.from === id
						? edge.to
						: edge.to === id
							? edge.from
							: undefined;
				if (
					other !== undefined &&
					members.has(other) &&
					!seen.has(other)
				) {
					seen.add(other);
					pending.push(other);
				}
			}
		}
		components.push(component.sort());
	}

	return components;
};
