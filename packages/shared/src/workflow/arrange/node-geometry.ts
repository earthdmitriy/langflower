import type { RuntimeEdge } from '@langflower/runtime';
import type { WorkflowNodePersisted } from '../../types/langflower-workflow.js';
import type { ArrangeNodeInfo } from './arrange-types.js';

/**
 * Every constant of the modelled canvas lives here. Calibrate against the
 * rendered canvas by editing this object only
 * (`packages/ui/src/app/components/node-port-layout.css` is the reference).
 */
export const GEOMETRY = {
	/** Vertical padding inside the node chrome (`py-3`). */
	padY: 12,
	/** Title row. */
	titleHeight: 24,
	/** One port row (label line); the port anchor sits at its center. */
	rowHeight: 28,
	defaultWidth: 220,
	minWidth: 160,
	minHeight: 72,
	/** Port dots stick out of the node box by the chrome padding. */
	protrusion: 20,
	/** Extra row height for inline controls. */
	inlineSingleLine: 28,
	inlineMultilineMin: 108,
	inlinePreview: 80,
	inlineSelect: 32,
} as const;

export type NodeGeometry = {
	readonly width: number;
	readonly height: number;
	/** Anchor offset from the node top, keyed by {@link portKey}. */
	readonly inputDy: ReadonlyMap<string, number>;
	readonly outputDy: ReadonlyMap<string, number>;
	/** Used when an edge references a port the node does not render. */
	readonly fallbackDy: number;
	/**
	 * Input ports with a multi mode (merge / combine / zip). They collect many
	 * wires, which is where loop returns (feedback) usually land.
	 */
	readonly multiInputs: ReadonlySet<string>;
};

export const portKey = (name: string, slot: number): string =>
	`${name}#${slot}`;

const lookupDy = (
	anchors: ReadonlyMap<string, number>,
	port: readonly [string, number],
	fallbackDy: number,
): number =>
	anchors.get(portKey(port[0], port[1])) ??
	anchors.get(portKey(port[0], 0)) ??
	fallbackDy;

export const inputAnchorDy = (
	geometry: NodeGeometry,
	port: readonly [string, number],
): number => lookupDy(geometry.inputDy, port, geometry.fallbackDy);

export const outputAnchorDy = (
	geometry: NodeGeometry,
	port: readonly [string, number],
): number => lookupDy(geometry.outputDy, port, geometry.fallbackDy);

type InputConfig = ArrangeNodeInfo['inputsConfigs'][number];

type Row = {
	/** Input anchor name/slot, when the row has an input handle. */
	readonly input?: readonly [string, number];
	/** Output anchor name/slot, when the row has an output handle. */
	readonly output?: readonly [string, number];
	readonly extra: number;
};

const isEditableInline = (inline: unknown): boolean => {
	if (inline === undefined || inline === null) {
		return false;
	}
	if (typeof inline === 'string') {
		return !inline.startsWith('preview');
	}
	if (typeof inline !== 'object' || !('type' in inline)) {
		return true;
	}
	return (
		typeof inline.type === 'string' && !inline.type.startsWith('preview')
	);
};

const inlineExtra = (inline: InputConfig['inline']): number => {
	if (inline === undefined) {
		return 0;
	}
	if (typeof inline === 'string') {
		if (inline === 'boolean') {
			return 0;
		}
		if (inline === 'text') {
			return GEOMETRY.inlineSingleLine;
		}
		if (inline.startsWith('preview')) {
			return GEOMETRY.inlinePreview;
		}
		return GEOMETRY.inlineMultilineMin;
	}
	switch (inline.type) {
		case 'select':
		case 'multiselect':
		case 'radio':
			return GEOMETRY.inlineSelect;
		case 'number':
			return GEOMETRY.inlineSingleLine;
		case 'text-multiline':
		case 'markdown':
			return Math.max(
				GEOMETRY.inlineMultilineMin,
				inline.minHeightPx ?? GEOMETRY.inlineMultilineMin,
			);
	}
};

const maxSlot = (
	ports: readonly (readonly [string, number])[],
	name: string,
): number =>
	ports.reduce(
		(max, port) => (port[0] === name ? Math.max(max, port[1]) : max),
		-1,
	);

const range = (count: number): readonly number[] =>
	Array.from({ length: count }, (_, index) => index);

const rowsFromInfo = (
	info: ArrangeNodeInfo,
	inPorts: readonly (readonly [string, number])[],
	outPorts: readonly (readonly [string, number])[],
): readonly Row[] => {
	const inputs = info.inputsConfigs.flatMap((entry): readonly Row[] => {
		if (typeof entry.portId !== 'string') {
			return [];
		}
		const hidden = entry.hidden === true;
		if (hidden && !isEditableInline(entry.inline)) {
			return [];
		}
		const name = entry.portId;
		const extra = inlineExtra(entry.inline);
		if (entry.multi !== undefined) {
			return range(maxSlot(inPorts, name) + 2).map((slot): Row => ({
				...(hidden ? {} : { input: [name, slot] as const }),
				extra: slot === 0 ? extra : 0,
			}));
		}
		return [{ ...(hidden ? {} : { input: [name, 0] as const }), extra }];
	});

	const bypass = Object.keys(info.bypassPorts).flatMap((name): Row[] => {
		const slots = Math.max(maxSlot(inPorts, name), maxSlot(outPorts, name));
		return range(slots + 2).map((slot): Row => ({
			input: [name, slot],
			output: [name, slot],
			extra: 0,
		}));
	});

	const outputs = info.outputsConfigs.flatMap((entry): readonly Row[] =>
		typeof entry.portId === 'string' && entry.hidden !== true
			? [{ output: [entry.portId, 0] as const, extra: 0 }]
			: [],
	);

	return [...inputs, ...bypass, ...outputs];
};

const comparePorts = (
	left: readonly [string, number],
	right: readonly [string, number],
): number => left[0].localeCompare(right[0]) || left[1] - right[1];

const uniquePorts = (
	ports: readonly (readonly [string, number])[],
): readonly (readonly [string, number])[] =>
	[...new Map(ports.map((port) => [portKey(...port), port])).values()].sort(
		comparePorts,
	);

/** Fallback when the catalog has no definition: rows come from edges. */
const rowsFromEdges = (
	inPorts: readonly (readonly [string, number])[],
	outPorts: readonly (readonly [string, number])[],
): readonly Row[] => [
	...uniquePorts(inPorts).map((input): Row => ({ input, extra: 0 })),
	...uniquePorts(outPorts).map((output): Row => ({ output, extra: 0 })),
];

/**
 * Modelled box and port anchors for one node. Never smaller than the content
 * floor the canvas would enforce; persisted `width`/`height` otherwise win.
 */
export const buildNodeGeometry = (
	node: WorkflowNodePersisted,
	info: ArrangeNodeInfo | undefined,
	edges: readonly RuntimeEdge[],
): NodeGeometry => {
	const inPorts = edges
		.filter((edge) => edge.toNodeId === node.id)
		.map((edge) => edge.toPort);
	const outPorts = edges
		.filter((edge) => edge.fromNodeId === node.id)
		.map((edge) => edge.fromPort);

	const rows =
		info === undefined
			? rowsFromEdges(inPorts, outPorts)
			: rowsFromInfo(info, inPorts, outPorts);

	const headerHeight = GEOMETRY.padY + GEOMETRY.titleHeight;
	const inputDy = new Map<string, number>();
	const outputDy = new Map<string, number>();

	const contentBottom = rows.reduce((top, row) => {
		const dy = top + GEOMETRY.rowHeight / 2;
		if (row.input !== undefined) {
			inputDy.set(portKey(...row.input), dy);
		}
		if (row.output !== undefined) {
			outputDy.set(portKey(...row.output), dy);
		}
		return top + GEOMETRY.rowHeight + row.extra;
	}, headerHeight);

	const declared = info?.defaultCanvasSize;
	const position = node.ui.position;

	return {
		width: Math.max(
			GEOMETRY.minWidth,
			position.width ?? declared?.width ?? GEOMETRY.defaultWidth,
		),
		height: Math.max(
			GEOMETRY.minHeight,
			contentBottom + GEOMETRY.padY,
			position.height ?? declared?.height ?? 0,
		),
		inputDy,
		outputDy,
		fallbackDy: headerHeight / 2,
		multiInputs: new Set(
			(info?.inputsConfigs ?? []).flatMap((entry) =>
				typeof entry.portId === 'string' && entry.multi !== undefined
					? [entry.portId]
					: [],
			),
		),
	};
};
