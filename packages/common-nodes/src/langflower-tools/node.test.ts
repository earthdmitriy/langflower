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
				'list_workflows',
				'read_workflow',
				'describe_node_types',
				'edit_workflow',
				'read_node',
				'edit_node',
				'try_node',
				'view_harness_settings',
				'activate_workflow',
			]);
			expect(
				tools.find((tool) => tool.toolId === 'arrange_canvas')
					?.inputSchema,
			).toMatchObject({ additionalProperties: false });
		});

		it('gives edit_workflow one closed schema per op, so ops cannot share fields', async () => {
			const instance = langflowerToolsNode.getInstance();
			const tools = (await firstValueFrom(
				instance.outputs.tools.value$,
			)) as readonly ToolHandle[];
			const schema = tools.find((tool) => tool.toolId === 'edit_workflow')
				?.inputSchema as {
				readonly properties: {
					readonly edits: {
						readonly items: {
							readonly anyOf: readonly {
								readonly properties: Readonly<
									Record<string, { readonly enum?: unknown }>
								>;
								readonly required: readonly string[];
								readonly additionalProperties: boolean;
							}[];
						};
					};
				};
			};

			const branches = schema.properties.edits.items.anyOf.map(
				(branch) => ({
					op: branch.properties['op']?.enum,
					fields: Object.keys(branch.properties),
					required: branch.required,
					closed: branch.additionalProperties === false,
				}),
			);
			expect(branches).toEqual([
				{
					op: ['addNode'],
					fields: ['op', 'ref', 'type', 'label', 'position'],
					required: ['op', 'ref', 'type'],
					closed: true,
				},
				{
					op: ['removeNode'],
					fields: ['op', 'node'],
					required: ['op', 'node'],
					closed: true,
				},
				{
					op: ['addWire'],
					fields: ['op', 'from', 'to'],
					required: ['op', 'from', 'to'],
					closed: true,
				},
				{
					op: ['removeWire'],
					fields: ['op', 'from', 'to'],
					required: ['op', 'from', 'to'],
					closed: true,
				},
			]);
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
			expect(text).toContain('already arranged');
		});

		it('returns { ok: false } text when the bus fails', async () => {
			const text = await invokeArrange(async () => {
				throw new Error('boom');
			});

			expect(text).toContain('{ ok: false }');
			expect(text).toContain('boom');
		});
	});

	describe('workflow tools', () => {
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

		it('passes the calling agent to read_workflow', async () => {
			const request = vi.fn(async () => ({ ok: true, text: 'Nodes:' }));

			const text = await call(
				'read_workflow',
				{ workflow: 'current' },
				request,
			);

			expect(request).toHaveBeenCalledWith('workflow.read', {
				workflow: 'current',
				callerId: 'caller',
			});
			expect(text).toBe('Nodes:');
		});

		it('sends the edit batch as is, with the calling agent', async () => {
			const request = vi.fn(async () => ({ ok: true, text: 'Saved' }));
			const edits = [{ op: 'removeNode', node: 'Writer' }];

			await call('edit_workflow', { workflow: 'Other', edits }, request);

			expect(request).toHaveBeenCalledWith('workflow.edit', {
				workflow: 'Other',
				edits,
				callerId: 'caller',
			});
		});

		it('sends a node edit as is, with the calling agent', async () => {
			const request = vi.fn(async () => ({ ok: true, text: 'Changed' }));
			const args = {
				node: 'Writer',
				settings: { model: 'gpt-x', toolPermissions: { shell: 'ask' } },
			};

			await call('edit_node', args, request);

			expect(request).toHaveBeenCalledWith('node.edit', {
				...args,
				callerId: 'caller',
			});
		});

		it('passes the reason of a refusal on', async () => {
			const text = await call(
				'edit_workflow',
				{ edits: [] },
				async () => ({
					ok: false,
					text: 'Nothing changed.\n"edits" must be a non-empty array.',
				}),
			);

			expect(text).toBe(
				'{ ok: false }\nNothing changed.\n"edits" must be a non-empty array.',
			);
		});
	});
});
