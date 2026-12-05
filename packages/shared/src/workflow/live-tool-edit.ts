import type { PaletteNodeDefinition } from '../types/langflower-palette.js';

const TOOL_HANDLE = 'tool-handle';

/**
 * True for a node that only offers tools and needs nothing to do so: no inputs,
 * no settings and no host capabilities. Such a node works as soon as it is on
 * the canvas, so it can also be added while the workflow runs.
 */
export const isSelfContainedToolPack = (
	definition: Pick<
		PaletteNodeDefinition,
		'inputsConfigs' | 'outputsConfigs' | 'uiSchema' | 'requires'
	>,
): boolean =>
	definition.outputsConfigs.some(
		(port) => port.portId === 'tools' && port.wireType === TOOL_HANDLE,
	) &&
	// The context input has a symbol id, which the palette snapshot drops.
	definition.inputsConfigs.every((port) => typeof port.portId !== 'string') &&
	definition.uiSchema.length === 0 &&
	(definition.requires ?? []).length === 0;

/**
 * True for a wire that may change while the workflow runs. Agents read their
 * `tools` wires from the live graph before each step. The source must be a
 * declared output: the live read cannot see through a router lane.
 */
export const isLiveToolWire = (wire: {
	readonly from: Pick<PaletteNodeDefinition, 'outputsConfigs'> | undefined;
	readonly fromPortId: string;
	readonly to: Pick<PaletteNodeDefinition, 'requires'> | undefined;
	readonly toPortId: string;
}): boolean =>
	wire.toPortId === 'tools' &&
	(wire.to?.requires ?? []).includes('liveTools') &&
	(wire.from?.outputsConfigs ?? []).some(
		(port) => port.portId === wire.fromPortId,
	);
