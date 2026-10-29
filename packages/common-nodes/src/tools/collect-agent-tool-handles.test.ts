import type { ToolHandle } from '@langflower/node-sdk';
import { describe, expect, it } from 'vitest';
import {
	collectAgentToolHandles,
	lastWinsToolHandles,
} from './collect-agent-tool-handles.js';

const handle = (toolId: string, name = toolId): ToolHandle => ({
	toolId,
	name,
	description: name,
	inputSchema: { type: 'object', properties: {} },
	invoke: async () => '',
});

describe('collectAgentToolHandles', () => {
	it('merges toolsPort with toolHandles and last-wins on toolId', () => {
		const portPack = [handle('wired', 'from-port'), handle('keep')];
		const seeded = [handle('wired', 'from-ec'), handle('jsonc-mcp')];

		const merged = collectAgentToolHandles({
			toolHandles: seeded,
			toolsPort: portPack,
		});

		expect(merged.map((tool) => `${tool.toolId}:${tool.name}`)).toEqual([
			'wired:from-ec',
			'keep:keep',
			'jsonc-mcp:jsonc-mcp',
		]);
	});

	it('indexes repeated toolIds on the wired port instead of last-wins', () => {
		const merged = collectAgentToolHandles({
			toolHandles: undefined,
			toolsPort: [
				handle('dup', 'first'),
				handle('keep'),
				handle('dup', 'second'),
				handle('dup', 'third'),
			],
		});

		expect(merged.map((tool) => `${tool.toolId}:${tool.name}`)).toEqual([
			'dup:first',
			'keep:keep',
			'dup_2:second 2',
			'dup_3:third 3',
		]);
	});

	it('lets a live handle replace its stale port snapshot, per index', () => {
		const merged = collectAgentToolHandles({
			toolHandles: undefined,
			toolsPort: [
				handle('dup', 'stale first'),
				handle('dup', 'stale second'),
				handle('keep'),
			],
			liveTools: [
				handle('dup', 'live first'),
				handle('dup', 'live second'),
			],
		});

		expect(merged.map((tool) => `${tool.toolId}:${tool.name}`)).toEqual([
			'dup:live first',
			'dup_2:live second 2',
			'keep:keep',
		]);
	});

	it('treats one handle wired twice as one tool', () => {
		const same = handle('same');
		const merged = collectAgentToolHandles({
			toolHandles: undefined,
			toolsPort: [same, [same]],
		});

		expect(merged.map((tool) => tool.toolId)).toEqual(['same']);
	});

	it('flattens nested arrays from multi combine', () => {
		const merged = collectAgentToolHandles({
			toolHandles: undefined,
			toolsPort: [[handle('a')], handle('b')],
		});

		expect(merged.map((tool) => tool.toolId)).toEqual(['a', 'b']);
	});

	it('skips non-handle junk in toolsPort', () => {
		const merged = collectAgentToolHandles({
			toolHandles: undefined,
			toolsPort: [[handle('ok')], 'nope', null],
		});

		expect(merged.map((tool) => tool.toolId)).toEqual(['ok']);
	});
});

describe('lastWinsToolHandles', () => {
	it('last-wins on toolId across a combine wire', () => {
		const merged = lastWinsToolHandles([
			handle('dup', 'first'),
			handle('keep'),
			handle('dup', 'second'),
		]);

		expect(merged.map((tool) => `${tool.toolId}:${tool.name}`)).toEqual([
			'dup:second',
			'keep:keep',
		]);
	});
});
