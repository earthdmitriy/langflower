import { contextSymbol } from '@langflower/node-sdk';
import { RuntimeFacade } from '@langflower/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filter, firstValueFrom, of, timeout, catchError, EMPTY } from 'rxjs';
import { mcpStdioNode } from './node.js';

vi.mock('@langflower/tools/mcp-stdio-client', async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import('@langflower/tools/mcp-stdio-client')
		>();
	return {
		...actual,
		connectMcpStdioFromCli: vi.fn(),
	};
});

vi.mock('@langflower/tools/build-mcp-handle', () => ({
	buildMcpHandle: vi.fn(),
}));

import { connectMcpStdioFromCli } from '@langflower/tools/mcp-stdio-client';
import { buildMcpHandle } from '@langflower/tools/build-mcp-handle';

const connectMock = vi.mocked(connectMcpStdioFromCli);
const buildMock = vi.mocked(buildMcpHandle);

describe('common-mcp-stdio connect errors (S5)', () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it('exposes only a multiline command field', () => {
		const inputs = mcpStdioNode.inputsConfigs.filter(
			(entry) => entry.portId !== contextSymbol,
		);
		expect(inputs.map((entry) => entry.portId)).toEqual(['command']);
		expect(inputs[0]?.inline).toBe('text-multiline');
		expect(mcpStdioNode.requires).toEqual(['secrets']);
	});

	it('emits output-emitted error when connect fails', async () => {
		connectMock.mockRejectedValue(new Error('spawn ENOENT'));

		const runtime = new RuntimeFacade({ log: false });
		const mcp = mcpStdioNode.getInstance();
		mcp.inputs.command.connect(of('npx missing-server'));

		runtime.editor.addNode({
			nodeId: 'mcp-1',
			inputs: mcp.inputs,
			outputs: mcp.outputs,
			bypassPorts: mcp.bypassPorts,
		});

		const errorPromise = firstValueFrom(
			runtime.runner.events$.pipe(
				filter(
					(event) =>
						event[0] === 'out' &&
						'error' in event[3] &&
						event[1] === 'mcp-1' &&
						event[2] === 'tools',
				),
			),
		);

		runtime.runner.start({
			'mcp-1': [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: {
						projectDir: '/tmp',
						runId: 'test',
						nodeId: 'mcp-1',
						params: {},
						uiSchema: mcpStdioNode.uiSchema,
					},
				},
			],
		});

		const failed = await errorPromise;
		expect(String(failed[3].error)).toMatch(/MCP stdio connect failed/);
		expect(String(failed[3].error)).toContain('mcp-1');
		expect(String(failed[3].error)).toContain('spawn ENOENT');
		expect(buildMock).not.toHaveBeenCalled();

		runtime.runner.interrupt('cancel');
		runtime.runner.dispose();
		runtime.editor.dispose();
	});

	it('does not emit port error when command is empty', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const mcp = mcpStdioNode.getInstance();
		mcp.inputs.command.connect(of(''));

		runtime.editor.addNode({
			nodeId: 'mcp-1',
			inputs: mcp.inputs,
			outputs: mcp.outputs,
			bypassPorts: mcp.bypassPorts,
		});

		const sawError = firstValueFrom(
			runtime.runner.events$.pipe(
				filter(
					(event) =>
						event[0] === 'out' &&
						'error' in event[3] &&
						event[1] === 'mcp-1',
				),
				timeout({ first: 200 }),
				catchError(() => EMPTY),
			),
		).then(
			(event) => event,
			() => undefined,
		);

		runtime.runner.start({
			'mcp-1': [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: {
						projectDir: '/tmp',
						runId: 'test',
						nodeId: 'mcp-1',
						params: {},
						uiSchema: mcpStdioNode.uiSchema,
					},
				},
			],
		});

		expect(await sawError).toBeUndefined();
		expect(connectMock).not.toHaveBeenCalled();

		runtime.runner.interrupt('cancel');
		runtime.runner.dispose();
		runtime.editor.dispose();
	});

	it('interpolates lf_secrets in command before connect', async () => {
		connectMock.mockResolvedValue({
			serverName: 'fixture',
			listTools: async () => [],
			callTool: async () => ({ ok: true, text: '' }),
			close: async () => undefined,
		});
		buildMock.mockResolvedValue([]);

		const runtime = new RuntimeFacade({ log: false });
		const mcp = mcpStdioNode.getInstance();
		mcp.inputs.command.connect(
			of('npx mcp-server --token {lf_secrets:API_TOKEN}'),
		);

		runtime.editor.addNode({
			nodeId: 'mcp-1',
			inputs: mcp.inputs,
			outputs: mcp.outputs,
			bypassPorts: mcp.bypassPorts,
		});

		runtime.runner.start({
			'mcp-1': [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: {
						projectDir: '/tmp',
						runId: 'test',
						nodeId: 'mcp-1',
						params: {},
						uiSchema: mcpStdioNode.uiSchema,
						secrets: { API_TOKEN: 'sk-live' },
					},
				},
			],
		});

		await vi.waitFor(() => {
			expect(connectMock).toHaveBeenCalled();
		});
		expect(connectMock).toHaveBeenCalledWith(
			expect.objectContaining({
				commandLine: 'npx mcp-server --token sk-live',
			}),
		);

		runtime.runner.interrupt('cancel');
		runtime.runner.dispose();
		runtime.editor.dispose();
	});

	it('emits port error for missing secret without echoing values', async () => {
		const runtime = new RuntimeFacade({ log: false });
		const mcp = mcpStdioNode.getInstance();
		mcp.inputs.command.connect(
			of('npx mcp-server --token {lf_secrets:API_TOKEN}'),
		);

		runtime.editor.addNode({
			nodeId: 'mcp-1',
			inputs: mcp.inputs,
			outputs: mcp.outputs,
			bypassPorts: mcp.bypassPorts,
		});

		const errorPromise = firstValueFrom(
			runtime.runner.events$.pipe(
				filter(
					(event) =>
						event[0] === 'out' &&
						'error' in event[3] &&
						event[1] === 'mcp-1' &&
						event[2] === 'tools',
				),
			),
		);

		runtime.runner.start({
			'mcp-1': [
				{
					portId: contextSymbol,
					slotIndex: 0,
					value: {
						projectDir: '/tmp',
						runId: 'test',
						nodeId: 'mcp-1',
						params: {},
						uiSchema: mcpStdioNode.uiSchema,
						secrets: { OTHER: 'sk-other' },
					},
				},
			],
		});

		const failed = await errorPromise;
		expect(String(failed[3].error)).toMatch(/MCP stdio connect failed/);
		expect(String(failed[3].error)).toContain('API_TOKEN');
		expect(String(failed[3].error)).not.toContain('sk-other');
		expect(connectMock).not.toHaveBeenCalled();

		runtime.runner.interrupt('cancel');
		runtime.runner.dispose();
		runtime.editor.dispose();
	});
});
