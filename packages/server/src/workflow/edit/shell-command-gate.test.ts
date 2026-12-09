import type { LangflowerConfig } from '@langflower/shared/types/langflower-config.js';
import type { WorkflowLoadedPayload } from '@langflower/shared/types/langflower-workflow.js';
import type { RunId } from '@langflower/runtime';
import { describe, expect, it, vi } from 'vitest';
import { LangflowerSession } from '../../session/langflower-session.js';
import {
	createShellGate,
	createShellWiringGate,
} from './shell-command-gate.js';

type Decision = 'allow' | 'ask' | 'deny';

const setup = (
	agentBash: Decision | undefined,
	config: LangflowerConfig = {},
) => {
	const session = new LangflowerSession();
	session.runId = 'run-1' as RunId;
	session.activeWorkflow = {
		workflowId: 'w',
		metadata: { name: 'W', createdAt: '', updatedAt: '' },
		graph: {
			viewport: { x: 0, y: 0, scale: 1 },
			nodes: [
				{
					id: 'agent',
					type: 'common-fake-llm',
					params:
						agentBash === undefined
							? {}
							: { toolPermissions: { bash: agentBash } },
					inputs: {},
					ui: { position: { x: 0, y: 0 } },
				},
			],
			edges: [],
		},
	} satisfies WorkflowLoadedPayload;
	const asks: string[] = [];
	const gate = createShellGate(
		{
			session,
			langflowerConfigService: {
				read: async () => config,
			} as never,
			emitPermissionAsk: (ask) => asks.push(ask.detail),
			emitPermissionAccepted: () => undefined,
		},
		'agent',
	);
	const answerNext = (decision: 'allow' | 'deny') =>
		session.permissionAsks.reply({
			runId: 'run-1',
			askId: session.permissionAsks.list()[0]!.askId,
			decision,
		}) && decision;

	return { gate, asks, answerNext };
};

describe('createShellGate', () => {
	it('lets other node types and empty commands through', async () => {
		const { gate, asks } = setup('deny');

		expect(await gate('common-string', 'rm -rf x')).toBeUndefined();
		expect(await gate('common-cli', '  ')).toBeUndefined();
		expect(await gate('common-cli', undefined)).toBeUndefined();
		expect(asks).toEqual([]);
	});

	it('lets a command through when bash is allow', async () => {
		const { gate, asks } = setup('allow');

		expect(await gate('common-cli', 'git status')).toBeUndefined();
		expect(asks).toEqual([]);
	});

	it('refuses a command when the agent bash is deny', async () => {
		const { gate } = setup('deny');
		const refusal = await gate('common-cli-gate', 'npm test');

		expect(refusal?.ok).toBe(false);
		expect(refusal?.text).toContain(
			'Permission denied for bash (npm test)',
		);
	});

	it('holds the agent to the project floor', async () => {
		const { gate } = setup('allow', { permission: { bash: 'deny' } });

		expect((await gate('common-cli', 'ls'))?.ok).toBe(false);
	});

	it('asks the user on ask and runs on Allow', async () => {
		const { gate, asks, answerNext } = setup('ask');
		const pending = gate('common-cli', 'npm test');

		await vi.waitFor(() => expect(asks).toEqual(['npm test']));
		answerNext('allow');
		expect(await pending).toBeUndefined();
	});

	it('refuses on ask when the user denies', async () => {
		const { gate, asks, answerNext } = setup('ask');
		const pending = gate('common-cli', 'npm test');

		await vi.waitFor(() => expect(asks).toHaveLength(1));
		answerNext('deny');
		const refusal = await pending;

		expect(refusal?.ok).toBe(false);
		expect(refusal?.text).toContain('The user denied bash: npm test');
	});

	it('follows the project floor when the caller is not in the open workflow', async () => {
		const session = new LangflowerSession();
		const gate = createShellGate(
			{
				session,
				langflowerConfigService: {
					read: async () => ({ permission: { bash: 'deny' } }),
				} as never,
				emitPermissionAsk: () => undefined,
				emitPermissionAccepted: () => undefined,
			},
			undefined,
		);

		expect((await gate('common-cli', 'ls'))?.ok).toBe(false);
	});
});

describe('createShellWiringGate', () => {
	const gateFor = (
		agentBash: Decision | undefined,
		config: LangflowerConfig = {},
		callerId: string | null = 'agent',
	) => {
		const { session } = (() => {
			const s = new LangflowerSession();
			s.activeWorkflow = {
				workflowId: 'w',
				metadata: { name: 'W', createdAt: '', updatedAt: '' },
				graph: {
					viewport: { x: 0, y: 0, scale: 1 },
					nodes: [
						{
							id: 'agent',
							type: 'common-fake-llm',
							params:
								agentBash === undefined
									? {}
									: { toolPermissions: { bash: agentBash } },
							inputs: {},
							ui: { position: { x: 0, y: 0 } },
						},
					],
					edges: [],
				},
			};
			return { session: s };
		})();

		return createShellWiringGate(
			{
				session,
				langflowerConfigService: { read: async () => config } as never,
				emitPermissionAsk: () => undefined,
				emitPermissionAccepted: () => undefined,
			},
			callerId ?? undefined,
		);
	};

	it('checks nothing without a wire into a shell command', async () => {
		expect(await gateFor('deny')([])).toBeUndefined();
	});

	it('checks nothing without a caller', async () => {
		expect(await gateFor('deny', {}, null)(['common-cli'])).toBeUndefined();
	});

	it('lets a wire through when every bash rule is allow', async () => {
		expect(await gateFor('allow')(['common-cli'])).toBeUndefined();
		expect(await gateFor(undefined)(['common-cli'])).toBeUndefined();
	});

	it.each(['ask', 'deny'] as const)(
		'refuses a wire when the agent bash is %s, pointing to edit_node',
		async (decision) => {
			const refusal = await gateFor(decision)(['common-cli-gate']);

			expect(refusal?.ok).toBe(false);
			expect(refusal?.text).toContain('Set the command with edit_node');
		},
	);

	it('refuses a wire when the project allows only some commands (caller outside the open workflow)', async () => {
		const refusal = await gateFor(
			undefined,
			{ permission: { bash: { '*': 'allow', 'rm *': 'deny' } } },
			'ghost',
		)(['common-cli']);

		expect(refusal?.ok).toBe(false);
	});
});
