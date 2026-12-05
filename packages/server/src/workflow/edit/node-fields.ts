import type { ReactiveNodeDefinition } from '@langflower/node-sdk';

/**
 * The value rules of node settings and inline input fields, as the inspector
 * shows them. Used by `edit_node` and `try_node`.
 */

const list = (items: readonly string[]): string =>
	items.length > 0 ? items.join(', ') : 'none';

const sameJson = (left: unknown, right: unknown): boolean =>
	JSON.stringify(left) === JSON.stringify(right);

export type Choice = { readonly title: string; readonly value: unknown };

/** `undefined` when the value fits; otherwise what is allowed. */
export const checkValue = (
	kind: string | undefined,
	value: unknown,
	options: readonly Choice[] | undefined,
	limits: { readonly min?: number; readonly max?: number },
): string | undefined => {
	if (options !== undefined && options.length > 0) {
		return options.some((option) => sameJson(option.value, value))
			? undefined
			: `one of ${options.map((option) => JSON.stringify(option.value)).join(', ')}`;
	}

	switch (kind) {
		case 'number':
			return typeof value !== 'number'
				? 'a number'
				: limits.min !== undefined && value < limits.min
					? `a number ≥ ${limits.min}`
					: limits.max !== undefined && value > limits.max
						? `a number ≤ ${limits.max}`
						: undefined;
		case 'boolean':
			return typeof value === 'boolean' ? undefined : 'true or false';
		case 'string':
		case 'text':
		case 'text-multiline':
		case 'markdown':
		case 'url':
		case 'file-path':
			return typeof value === 'string' ? undefined : 'a string';
		default:
			return undefined;
	}
};

export const checkSettings = (
	at: string,
	definition: ReactiveNodeDefinition,
	settings: Readonly<Record<string, unknown>>,
): string[] => {
	const fields = new Map(
		definition.uiSchema.map((item) => [item.field, item]),
	);

	return Object.entries(settings).flatMap(([field, value]) => {
		const item = fields.get(field);

		if (item === undefined) {
			return [
				`${at}: ${definition.type} has no setting "${field}". Settings: ${list([...fields.keys()])}.`,
			];
		}

		// Options read from the project at run time cannot be listed here.
		const allowed = checkValue(
			item.type,
			value,
			item.optionsSource === undefined ? item.options : undefined,
			item,
		);

		return allowed === undefined
			? []
			: [`${at}: setting "${field}" must be ${allowed}.`];
	});
};

export const inlineKind = (
	inline: unknown,
):
	| {
			readonly kind: string;
			readonly options?: readonly Choice[];
			readonly min?: number;
			readonly max?: number;
	  }
	| undefined => {
	if (typeof inline === 'string') {
		return inline.startsWith('preview') ? undefined : { kind: inline };
	}

	if (typeof inline !== 'object' || inline === null || !('type' in inline)) {
		return undefined;
	}

	const kind = String(inline.type);

	return kind.startsWith('preview')
		? undefined
		: {
				kind,
				...('options' in inline && Array.isArray(inline.options)
					? { options: inline.options.filter(isChoice) }
					: {}),
				...('min' in inline && typeof inline.min === 'number'
					? { min: inline.min }
					: {}),
				...('max' in inline && typeof inline.max === 'number'
					? { max: inline.max }
					: {}),
			};
};

const isChoice = (value: unknown): value is Choice =>
	typeof value === 'object' && value !== null && 'value' in value;
