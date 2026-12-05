import type { Subscription } from 'rxjs';
import type { ServerContext } from '../server-context.js';
import { bridgeEmit } from './bridge-outbound.js';
import { isInboundEvent } from './inbound-guards.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';

export const wirePaletteHandlers = (
	bridge: LangflowerBridge,
	context: ServerContext,
): Subscription =>
	// TODO(lint): no-misused-promises — async handler passed where the bridge expects a void-returning callback.
	bridge['palette.reload.requested'].subscribe(async (raw) => {
		if (!isInboundEvent<Record<string, never>>(raw)) {
			return;
		}

		const result = await context.paletteService.reload();
		bridgeEmit(bridge, 'palette.snapshot', result.payload);
	});
