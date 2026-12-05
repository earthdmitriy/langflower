import type { PaletteNodeDefinition } from '../types/langflower-palette.js';

/**
 * True for a wire the runner does not wire during a run: agents read their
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
