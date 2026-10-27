import type { PaletteNodeDefinition } from '../../types/langflower-palette.js';
import type { WorkflowPersistedGraph } from '../../types/langflower-workflow.js';

/**
 * Port metadata the arranger needs from a node definition. Owner type is
 * {@link PaletteNodeDefinition}; this is a projection, not a mirror.
 */
export type ArrangeNodeInfo = Pick<
	PaletteNodeDefinition,
	'inputsConfigs' | 'outputsConfigs' | 'bypassPorts' | 'defaultCanvasSize'
>;

/**
 * Node info keyed by node `type`. Types missing from the catalog (custom nodes
 * that failed to compile, removed nodes) are laid out from the ports their
 * edges reference.
 */
export type ArrangeCatalog = ReadonlyMap<string, ArrangeNodeInfo>;

/** Proxy quality numbers computed on the modelled geometry. */
export type ArrangeQuality = {
	/** Pairs of node boxes that intersect. */
	readonly overlaps: number;
	/** Pairs of modelled wire segments that cross. */
	readonly crossings: number;
};

export type ArrangeReport = {
	/** Sizes and port anchors are modelled, never measured. */
	readonly geometry: 'modelled';
	readonly before: ArrangeQuality;
	readonly after: ArrangeQuality;
	readonly movedNodeIds: readonly string[];
};

export type ArrangeFailureCode = 'DUPLICATE_NODE_ID' | 'UNKNOWN_EDGE_ENDPOINT';

export type ArrangeResult =
	| {
			readonly ok: true;
			readonly graph: WorkflowPersistedGraph;
			readonly report: ArrangeReport;
	  }
	| {
			readonly ok: false;
			readonly code: ArrangeFailureCode;
			readonly message: string;
	  };
