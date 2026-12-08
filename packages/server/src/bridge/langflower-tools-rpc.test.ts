import { describe, expect, it, vi } from 'vitest';
import { Subject } from 'rxjs';
import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import type { ServerContext } from '../server-context.js';
import { LangflowerSession } from '../session/langflower-session.js';
import type { LangflowerBridge } from './langflower-bridge.types.js';
import { createLangflowerToolsRpc } from './langflower-tools-rpc.js';

const workflowService = {
	list: async () => [
		{ workflowId: 'other', name: 'Other', updatedAt: '2026-01-01' },
	],
	load: async () => ({
		ok: false as const,
		code: 'NOT_FOUND',
		message: 'Workflow other not found',
	}),
} as unknown as ServerContext['workflowService'];

const customNodeRegistry = {
	list: () => [],
} as unknown as ServerContext['customNodeRegistry'];

const langflowerConfigService = {
	setCurrentWorkflowId: vi.fn(async () => true),
} as unknown as ServerContext['langflowerConfigService'];

/** Captures `bridgeEmit` payloads per channel without real clients. */
const createBridge = (
	overrides: Partial<Record<string, unknown>> = {},
): LangflowerBridge =>
	({
		'customPalette.snapshot': new Subject(),
		'editor.updateNodes': new Subject(),
		'workflow.list.snapshot': new Subject(),
		'workflow.current.snapshot': new Subject(),
		'workflow.load.failed': new Subject(),
		'workflow.load.repaired': new Subject(),
		'workflowSession.action.failed': new Subject(),
		'workflowSession.list.snapshot': new Subject(),
		'workflowSession.current.snapshot': new Subject(),
		'executionFeed.snapshot': new Subject(),
		'editor.nodeSelected': new Subject(),
		'runner.interrupted': new Subject(),
		...overrides,
	}) as unknown as LangflowerBridge;

const createRpc = (bridge: LangflowerBridge) =>
	createLangflowerToolsRpc(
		bridge,
		new LangflowerSession(),
		{
			workflowService,
			resolveDefinition: () => undefined,
			customNodeRegistry,
			projectDir: '/tmp/project',
			langflowerConfigService,
		},
		{
			workflowSessions: {} as never,
			autosave: {} as never,
			stopRun: async () => {},
		},
	);

describe('createLangflowerToolsRpc', () => {
	it('injects customPalette.update.requested and returns non-compiling snapshot', async () => {
		const requested: unknown[] = [];
		const snapshots = new Subject<CustomPaletteSnapshotPayload>();
		const bridge = createBridge({
			'customPalette.snapshot': snapshots,
			injectInbound: (
				type: string,
				payload: unknown,
				clientId?: string,
			) => {
				requested.push({ type, payload, clientId });
				const requestId =
					payload !== null &&
					typeof payload === 'object' &&
					'requestId' in payload &&
					typeof payload.requestId === 'string'
						? payload.requestId
						: undefined;
				snapshots.next({
					nodes: [],
					errors: [],
					status: 'compiling',
					requestId,
				});
				snapshots.next({
					nodes: [{ type: 'fixture-echo' } as never],
					errors: [],
					status: 'ok',
					requestId,
				});
			},
		});

		const request = createRpc(bridge);
		const result = await request('customPalette.update.requested', {});

		expect(requested).toHaveLength(1);
		expect(requested[0]).toMatchObject({
			type: 'customPalette.update.requested',
			clientId: 'langflower-tools',
		});
		const injected = requested[0] as {
			readonly payload: { readonly requestId: string };
		};
		expect(injected.payload.requestId.length).toBeGreaterThan(0);
		expect(result).toMatchObject({
			status: 'ok',
			requestId: injected.payload.requestId,
		});
	});

	it('ignores a sibling compile snapshot that belongs to another request', async () => {
		const snapshots = new Subject<CustomPaletteSnapshotPayload>();
		let injectedRequestId: string | undefined;
		const bridge = createBridge({
			'customPalette.snapshot': snapshots,
			injectInbound: (_type: string, payload: unknown) => {
				if (
					payload !== null &&
					typeof payload === 'object' &&
					'requestId' in payload &&
					typeof payload.requestId === 'string'
				) {
					injectedRequestId = payload.requestId;
				}
			},
		});

		const request = createRpc(bridge);
		const pending = request('customPalette.update.requested', {});
		await Promise.resolve();

		snapshots.next({
			nodes: [{ type: 'peer-compile' } as never],
			errors: [],
			status: 'ok',
			requestId: 'peer-other',
		});
		snapshots.next({
			nodes: [{ type: 'ours' } as never],
			errors: [],
			status: 'ok',
			requestId: injectedRequestId,
		});

		await expect(pending).resolves.toMatchObject({
			status: 'ok',
			requestId: injectedRequestId,
		});
		expect((await pending).nodes.map((node) => node.type)).toEqual([
			'ours',
		]);
	});

	it('rejects unknown intents without emitting', async () => {
		let emitted = false;
		const bridge = createBridge({
			injectInbound: () => {
				emitted = true;
			},
		});

		const request = createRpc(bridge);
		await expect(request('editor.addNode.requested', {})).rejects.toThrow(
			/does not allow intent/,
		);
		expect(emitted).toBe(false);
	});

	it('injects editor.arrange.requested and resolves with the next updateNodes', async () => {
		const requested: unknown[] = [];
		const updates = new Subject<readonly unknown[]>();
		const bridge = createBridge({
			'editor.updateNodes': updates,
			injectInbound: (
				type: string,
				payload: unknown,
				clientId?: string,
			) => {
				requested.push({ type, payload, clientId });
				updates.next([{ id: 'a' }, { id: 'b' }]);
			},
		});

		const result = await createRpc(bridge)('editor.arrange.requested', {});

		expect(requested).toEqual([
			{
				type: 'editor.arrange.requested',
				payload: {},
				clientId: 'langflower-tools',
			},
		]);
		expect(result).toEqual([{ id: 'a' }, { id: 'b' }]);
	});

	it('answers workflow.list with text for the agent and refreshes the catalog', async () => {
		const list$ = new Subject<unknown>();
		const seen: unknown[] = [];
		list$.subscribe((payload) => seen.push(payload));
		const bridge = createBridge({ 'workflow.list.snapshot': list$ });

		const result = await createRpc(bridge)('workflow.list', {});

		expect(result).toEqual({ ok: true, text: '- Other (other)' });
		expect(seen).toEqual([
			{
				workflows: [
					{
						workflowId: 'other',
						name: 'Other',
						updatedAt: '2026-01-01',
					},
				],
			},
		]);
	});

	it('answers harness.settings.view with { ok, text } for the tool formatter', async () => {
		const configService = {
			read: async () => ({}),
		} as unknown as ServerContext['langflowerConfigService'];
		const rpc = createLangflowerToolsRpc(
			createBridge(),
			new LangflowerSession(),
			{
				workflowService,
				resolveDefinition: () => undefined,
				customNodeRegistry,
				projectDir: '/tmp/project',
				langflowerConfigService: configService,
			},
			{
				workflowSessions: {} as never,
				autosave: {} as never,
				stopRun: async () => {},
			},
		);

		const result = await rpc('harness.settings.view', {});

		expect(result).toMatchObject({ ok: true });
		expect(typeof (result as { text: unknown }).text).toBe('string');
		expect((result as { text: string }).text).toContain('Defaults');
	});

	it('refuses intents it does not know', async () => {
		await expect(
			createRpc(createBridge())('agentTool.connect', {}),
		).rejects.toThrow('does not allow intent');
	});

	describe('workflow.activate', () => {
		const loadedDocument = {
			workflowId: 'other',
			metadata: {
				name: 'Other',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z',
			},
			graph: { viewport: { x: 0, y: 0, scale: 1 }, nodes: [], edges: [] },
		};

		const activatingService = (
			load: ServerContext['workflowService']['load'],
		): ServerContext['workflowService'] =>
			({
				list: async () => [
					{
						workflowId: 'other',
						name: 'Other',
						updatedAt: '2026-01-01',
					},
				],
				load,
			}) as unknown as ServerContext['workflowService'];

		const createActivateRpc = (
			bridge: LangflowerBridge,
			session: LangflowerSession,
			load: ServerContext['workflowService']['load'],
			stopRun: () => Promise<void>,
		) =>
			createLangflowerToolsRpc(
				bridge,
				session,
				{
					workflowService: activatingService(load),
					resolveDefinition: () => undefined,
					customNodeRegistry,
					projectDir: '/tmp/project',
					langflowerConfigService,
				},
				{
					workflowSessions: {} as never,
					autosave: {} as never,
					stopRun,
				},
			);

		it('refuses a plan failure without scheduling the switch', async () => {
			const stopRun = vi.fn(async () => {});
			const session = new LangflowerSession();
			const rpc = createActivateRpc(
				createBridge(),
				session,
				async () => ({
					ok: false as const,
					code: 'INVALID_GRAPH',
					message: 'bad graph',
				}),
				stopRun,
			);

			const result = (await rpc('workflow.activate', {
				workflow: 'other',
			})) as { ok: boolean; text: string };

			expect(result.ok).toBe(false);
			expect(result.text).toContain('Nothing changed');
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(stopRun).not.toHaveBeenCalled();
			session.dispose();
		});

		it('returns the success text first, then runs the switch', async () => {
			const stopRun = vi.fn(async () => {});
			let switchStarted = false;
			const failures: unknown[] = [];
			const loadFailed$ = new Subject<unknown>();
			loadFailed$.subscribe((p) => failures.push(p));
			const actionFailed$ = new Subject<unknown>();
			actionFailed$.subscribe((p) => failures.push(p));
			const bridge = createBridge({
				'workflow.load.failed': loadFailed$,
				'workflowSession.action.failed': actionFailed$,
			});

			const session = new LangflowerSession();
			session.activeWorkflow = {
				workflowId: 'current',
				metadata: {
					name: 'Current',
					createdAt: '2026-01-01T00:00:00.000Z',
					updatedAt: '2026-01-01T00:00:00.000Z',
				},
				graph: {
					viewport: { x: 0, y: 0, scale: 1 },
					nodes: [],
					edges: [],
				},
			};
			session.activeWorkflowId = 'current';
			session.runnerStatus = 'running';

			const rpc = createActivateRpc(
				bridge,
				session,
				async ({ workflowId }) => {
					if (workflowId === 'other' && !switchStarted) {
						return {
							ok: true as const,
							document: loadedDocument,
							repaired: false,
							droppedNodeIds: [],
							droppedEdgeIds: [],
						};
					}
					switchStarted = true;
					return {
						ok: false as const,
						code: 'NOT_FOUND',
						message: `Workflow ${workflowId} not found`,
					};
				},
				stopRun,
			);

			const result = (await rpc('workflow.activate', {
				workflow: 'other',
			})) as { ok: boolean; text: string };

			// The result reaches the agent BEFORE the switch touches the run.
			expect(result.ok).toBe(true);
			expect(result.text).toContain('Opening "Other" (other)');
			expect(result.text).toContain('fresh session');
			expect(stopRun).not.toHaveBeenCalled();

			// The switch runs on the next macrotask: it stops the running
			// graph first, then fails at the target load with stubbed deps
			// and broadcasts — never throws back into the tool handler.
			await vi.waitFor(() => {
				expect(stopRun).toHaveBeenCalled();
				expect(failures.length).toBeGreaterThan(0);
			});
			session.dispose();
		});
	});
});
