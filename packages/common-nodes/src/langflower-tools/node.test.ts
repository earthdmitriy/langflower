import { contextSymbol, type ToolHandle } from '@langflower/node-sdk';
import { firstValueFrom, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import {
	attachRunHostServices,
	buildAgentToolCtx,
	getRunHostServices,
} from '../run-host/run-host-services.js';
import { getCommonReactiveNode } from '../catalog.js';
import { langflowerToolsNode } from './node.js';

const invokeCompile = async (
	instance: ReturnType<typeof langflowerToolsNode.getInstance>,
	agentCtx: object,
	args: Record<string, unknown> = {},
): Promise<string> => {
	const tools = (await firstValueFrom(
		instance.outputs.tools.value$,
	)) as readonly ToolHandle[];
	const handle = tools.find((tool) => tool.toolId === 'compile_custom_nodes');

	expect(handle).toBeDefined();
	return handle!.invoke(
		args,
		agentCtx as { projectDir: string; runId: string },
	);
};

const seedNodeCtx = (
	instance: ReturnType<typeof langflowerToolsNode.getInstance>,
	ctx: object,
): void => {
	instance.inputs[contextSymbol].connect(of(ctx));
};

describe('common-langflower-tools', () => {
	it('registers in the system catalog', () => {
		const node = getCommonReactiveNode('common-langflower-tools');

		expect(node).toBe(langflowerToolsNode);
		expect(node?.displayName).toBe('Langflower Tools');
		expect(node?.category).toBe('Tools');
	});

	it('returns { ok: false } text when bus RPC is missing', async () => {
		const instance = langflowerToolsNode.getInstance();
		seedNodeCtx(instance, {
			projectDir: '/tmp/p',
			runId: 'run-1',
		});
		const text = await invokeCompile(instance, {
			projectDir: '/tmp/p',
			runId: 'run-1',
		});

		expect(text).toContain('{ ok: false }');
	});

	it('calls requestLangflowerBus on the node EC and formats snapshot', async () => {
		const requestLangflowerBus = vi.fn(async () => ({
			status: 'partial',
			nodes: [{ type: 'fixture-ok' }],
			errors: [
				{
					packageName: 'echo-pack',
					message: 'Typecheck failed',
				},
			],
		}));
		const instance = langflowerToolsNode.getInstance();
		seedNodeCtx(
			instance,
			attachRunHostServices(
				{
					projectDir: '/tmp/p',
					runId: 'run-1',
					requestLangflowerBus,
				},
				{ requestLangflowerBus },
			),
		);

		const text = await invokeCompile(instance, {
			projectDir: '/tmp/agent',
			runId: 'agent-run',
		});

		expect(requestLangflowerBus).toHaveBeenCalledTimes(1);
		expect(requestLangflowerBus).toHaveBeenCalledWith(
			'customPalette.update.requested',
			{},
		);
		expect(text).toContain('status: partial');
		expect(text).toContain('nodeTypes: fixture-ok');
		expect(text).toContain('- echo-pack: Typecheck failed');
	});

	it('passes force on the bus when the tool argument is true', async () => {
		const requestLangflowerBus = vi.fn(async () => ({
			status: 'ok',
			nodes: [],
			errors: [],
		}));
		const instance = langflowerToolsNode.getInstance();
		seedNodeCtx(
			instance,
			attachRunHostServices(
				{
					projectDir: '/tmp/p',
					runId: 'run-1',
					requestLangflowerBus,
				},
				{ requestLangflowerBus },
			),
		);

		await invokeCompile(
			instance,
			{ projectDir: '/tmp/agent', runId: 'agent-run' },
			{ force: true },
		);

		expect(requestLangflowerBus).toHaveBeenCalledWith(
			'customPalette.update.requested',
			{ force: true },
		);
	});

	it('ignores requestLangflowerBus on agent toolCtx', async () => {
		const requestLangflowerBus = vi.fn(async () => ({
			status: 'ok',
			nodes: [],
			errors: [],
		}));
		const instance = langflowerToolsNode.getInstance();
		seedNodeCtx(instance, {
			projectDir: '/tmp/p',
			runId: 'run-1',
		});
		const agentCtx = attachRunHostServices(
			{ projectDir: '/tmp/agent', runId: 'agent-run' },
			{ requestLangflowerBus },
		);

		const text = await invokeCompile(instance, agentCtx);

		expect(requestLangflowerBus).not.toHaveBeenCalled();
		expect(text).toContain('{ ok: false }');
	});

	it('buildAgentToolCtx does not attach the host bag', () => {
		const toolCtx = buildAgentToolCtx({
			projectDir: '/tmp/p',
			runId: 'run-1',
		});

		expect(getRunHostServices(toolCtx)).toBeUndefined();
	});

	describe('arrange_canvas', () => {
		const invokeArrange = async (
			requestLangflowerBus: (
				intent: string,
				payload: unknown,
			) => Promise<unknown>,
		): Promise<string> => {
			const instance = langflowerToolsNode.getInstance();
			seedNodeCtx(
				instance,
				attachRunHostServices(
					{
						projectDir: '/tmp/p',
						runId: 'run-1',
						requestLangflowerBus,
					},
					{ requestLangflowerBus },
				),
			);
			const tools = (await firstValueFrom(
				instance.outputs.tools.value$,
			)) as readonly ToolHandle[];
			const handle = tools.find(
				(tool) => tool.toolId === 'arrange_canvas',
			);

			expect(handle).toBeDefined();
			return handle!.invoke(
				{},
				{ projectDir: '/tmp/agent', runId: 'agent-run' },
			);
		};

		it('is registered with an empty input schema', async () => {
			const instance = langflowerToolsNode.getInstance();
			const tools = (await firstValueFrom(
				instance.outputs.tools.value$,
			)) as readonly ToolHandle[];

			expect(tools.map((tool) => tool.toolId)).toEqual([
				'compile_custom_nodes',
				'arrange_canvas',
				'connect_tool',
				'disconnect_tool',
			]);
			expect(
				tools.find((tool) => tool.toolId === 'arrange_canvas')
					?.inputSchema,
			).toMatchObject({ additionalProperties: false });
		});

		it('requests editor.arrange.requested and reports moved nodes', async () => {
			const request = vi.fn(async () => [{ id: 'a' }, { id: 'b' }]);

			const text = await invokeArrange(request);

			expect(request).toHaveBeenCalledWith(
				'editor.arrange.requested',
				{},
			);
			expect(text).toContain('moved: 2');
		});

		it('explains an empty result', async () => {
			const text = await invokeArrange(async () => []);

			expect(text).toContain('moved: 0');
			expect(text).toContain('locked while a run is active');
		});

		it('returns { ok: false } text when the bus fails', async () => {
			const text = await invokeArrange(async () => {
				throw new Error('boom');
			});

			expect(text).toContain('{ ok: false }');
			expect(text).toContain('boom');
		});
	});

	describe('connect_tool and disconnect_tool', () => {
		const call = async (
			toolId: string,
			args: Record<string, unknown>,
			request: (intent: string, payload: unknown) => Promise<unknown>,
		): Promise<string> => {
			const instance = langflowerToolsNode.getInstance();
			seedNodeCtx(
				instance,
				attachRunHostServices(
					{
						projectDir: '/tmp/p',
						runId: 'run-1',
						requestLangflowerBus: request,
					},
					{ requestLangflowerBus: request },
				),
			);
			const tools = (await firstValueFrom(
				instance.outputs.tools.value$,
			)) as readonly ToolHandle[];
			return tools
				.find((tool) => tool.toolId === toolId)!
				.invoke(args, {
					projectDir: '/tmp/agent',
					runId: 'agent-run',
					nodeId: 'caller',
				});
		};

		it('connects to the calling agent by default and lists the new tools', async () => {
			const request = vi.fn(async () => ({
				ok: true,
				agent: 'Helper',
				toolIds: ['echo'],
				removedEdges: [],
			}));

			const text = await call(
				'connect_tool',
				{ nodeType: 'my-tools' },
				request,
			);

			expect(request).toHaveBeenCalledWith('agentTool.connect', {
				nodeType: 'my-tools',
				agent: 'caller',
			});
			expect(text).toContain('Connected to Helper');
			expect(text).toContain('echo');
		});

		it('uses the named agent', async () => {
			const request = vi.fn(async () => ({
				ok: true,
				agent: 'Writer',
				toolIds: [],
				removedEdges: [{}],
			}));

			const text = await call(
				'disconnect_tool',
				{ nodeType: 'my-tools', agent: 'Writer' },
				request,
			);

			expect(request).toHaveBeenCalledWith('agentTool.disconnect', {
				nodeType: 'my-tools',
				agent: 'Writer',
			});
			expect(text).toContain('Disconnected from Writer');
		});

		it('passes the reason of a refusal on', async () => {
			const text = await call(
				'connect_tool',
				{ nodeType: 'nope' },
				async () => ({ ok: false, message: 'not a known node type' }),
			);

			expect(text).toBe('{ ok: false }\nnot a known node type');
		});
	});
});
