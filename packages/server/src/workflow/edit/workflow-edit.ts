/**
 * One edit of an `edit_workflow` batch, as the agent sends it: topology only.
 * Settings and input values change with `edit_node`. Nodes are named by id, by
 * label, or by the `ref` of a node added earlier in the same batch. Wire ends
 * are `"node.port"`.
 */
export type WorkflowEdit =
	| {
			readonly op: 'addNode';
			readonly ref: string;
			readonly type: string;
			readonly label?: string;
			readonly position?: { readonly x: number; readonly y: number };
	  }
	| { readonly op: 'removeNode'; readonly node: string }
	| { readonly op: 'addWire'; readonly from: string; readonly to: string }
	| { readonly op: 'removeWire'; readonly from: string; readonly to: string };

export type ParsedEdits =
	| { readonly ok: true; readonly edits: readonly WorkflowEdit[] }
	| { readonly ok: false; readonly errors: readonly string[] };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const OPS = ['addNode', 'removeNode', 'addWire', 'removeWire'] as const;

type Field = 'string' | 'position';

const FIELDS: Readonly<
	Record<
		(typeof OPS)[number],
		Readonly<
			Record<string, { readonly kind: Field; readonly required: boolean }>
		>
	>
> = {
	addNode: {
		ref: { kind: 'string', required: true },
		type: { kind: 'string', required: true },
		label: { kind: 'string', required: false },
		position: { kind: 'position', required: false },
	},
	removeNode: { node: { kind: 'string', required: true } },
	addWire: {
		from: { kind: 'string', required: true },
		to: { kind: 'string', required: true },
	},
	removeWire: {
		from: { kind: 'string', required: true },
		to: { kind: 'string', required: true },
	},
};

const fitsKind = (value: unknown, kind: Field): boolean => {
	switch (kind) {
		case 'string':
			return typeof value === 'string' && value.trim().length > 0;
		case 'position':
			return (
				isRecord(value) &&
				typeof value['x'] === 'number' &&
				typeof value['y'] === 'number'
			);
	}
};

const KIND_TEXT: Readonly<Record<Field, string>> = {
	string: 'a non-empty string',
	position: 'an object { x: number, y: number }',
};

const isOp = (value: unknown): value is (typeof OPS)[number] =>
	typeof value === 'string' && (OPS as readonly string[]).includes(value);

/** Settings and input values have their own tool; say so instead of "no field". */
const MOVED_FIELDS = new Set(['settings', 'inputs']);

const checkEdit = (raw: unknown, index: number): readonly string[] => {
	const at = `edits[${index}]`;

	if (!isRecord(raw) || raw['op'] === 'updateNode') {
		return isRecord(raw)
			? [
					`${at}: updateNode is gone. Change a node's label, settings and input values with edit_node.`,
				]
			: [`${at}: needs "op", one of ${OPS.join(', ')}.`];
	}

	if (!isOp(raw['op'])) {
		return [`${at}: needs "op", one of ${OPS.join(', ')}.`];
	}

	const op = raw['op'];
	const fields = FIELDS[op];
	const unknown = Object.keys(raw)
		.filter((key) => key !== 'op' && !(key in fields))
		.map((key) =>
			MOVED_FIELDS.has(key)
				? `${at}: set "${key}" with edit_node after the node exists.`
				: `${at}: ${op} has no field "${key}". Fields: ${Object.keys(fields).join(', ')}.`,
		);
	const invalid = Object.entries(fields).flatMap(([key, spec]) =>
		raw[key] === undefined
			? spec.required
				? [`${at}: ${op} needs "${key}" (${KIND_TEXT[spec.kind]}).`]
				: []
			: fitsKind(raw[key], spec.kind)
				? []
				: [`${at}: "${key}" must be ${KIND_TEXT[spec.kind]}.`],
	);

	return [...unknown, ...invalid];
};

const isWorkflowEdit = (raw: unknown): raw is WorkflowEdit =>
	checkEdit(raw, 0).length === 0;

/** Check the shape of the batch. What the edits refer to is checked later. */
export const parseWorkflowEdits = (raw: unknown): ParsedEdits => {
	if (!Array.isArray(raw) || raw.length === 0) {
		return { ok: false, errors: ['"edits" must be a non-empty array.'] };
	}

	const errors = raw.flatMap((edit, index) => checkEdit(edit, index));

	return errors.length > 0
		? { ok: false, errors }
		: { ok: true, edits: raw.filter(isWorkflowEdit) };
};
