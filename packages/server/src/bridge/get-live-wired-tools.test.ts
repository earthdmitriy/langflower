import { describe, expect, it } from 'vitest';
import { NEVER, Observable, of } from 'rxjs';
import type { LangflowerSession } from '../session/langflower-session.js';
import {
	getLiveWiredTools,
	refreshLiveWiredToolPacks,
} from './get-live-wired-tools.js';

const trackingPort = (onPeek: () => void) => ({
	value$: new Observable((subscriber) => {
		onPeek();
		subscriber.next([]);
		subscriber.complete();
	}),
});

describe('refreshLiveWiredToolPacks', () => {
	it('peeks tools and subagent-registration outputs', () => {
		const peeked: string[] = [];
		const session = {
			runtime: {
				editor: {
					getNodes: () => [
						{
							outputs: {
								tools: trackingPort(() => {
									peeked.push('tools');
								}),
								'subagent-registration': trackingPort(() => {
									peeked.push('subagent-registration');
								}),
							},
						},
					],
				},
			},
		} as unknown as LangflowerSession;

		refreshLiveWiredToolPacks(session);

		expect(peeked).toEqual(['tools', 'subagent-registration']);
	});
});

describe('getLiveWiredTools', () => {
	it('keeps the last tools of a silent source until it is disconnected', () => {
		const edge = {
			edgeId: 'e1',
			fromNodeId: 'pack',
			fromPort: ['tools', 0],
			toNodeId: 'agent',
			toPort: ['tools', 0],
		};
		let edges = [edge];
		let value$: Observable<unknown> = of([
			{
				toolId: 'echo',
				name: 'echo',
				description: 'Echo',
				inputSchema: {},
				invoke: async () => 'ok',
			},
		]);
		const session = {
			runtime: {
				editor: {
					getEdges: () => edges,
					getNode: () => ({ outputs: { tools: { value$ } } }),
				},
			},
		} as unknown as LangflowerSession;
		const lastPacks = new Map<string, unknown>();
		const read = () =>
			getLiveWiredTools(session, 'agent', lastPacks).map(
				(tool) => tool.toolId,
			);

		expect(read()).toEqual(['echo']);

		value$ = NEVER;
		expect(read()).toEqual(['echo']);

		edges = [];
		expect(read()).toEqual([]);
	});
});
