import { resolveWorkflowNodeDefinition } from '@langflower/common-nodes';
import { defineReactiveNode } from '@langflower/node-sdk';
import { filter, map } from 'rxjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LangflowerConfigService } from '../../config/langflower-config.service.js';
import { CustomNodeRegistry } from '../../palette/custom-node-registry.js';
import { tryNode, type TryNodeDeps } from './try-node.js';

const gateNode = defineReactiveNode({
	type: 'test-gate',
	displayName: 'Gate',
	category: 'Test',
	description: 'Passes answers that contain the word.',
	uiSchema: [
		{ field: 'word', type: 'string', label: 'Word', default: 'yes' },
	] as const,
	bind(ctx, { makeInput, configureOutput, combineInputs }) {
		const answer = makeInput<string>('answer', {
			wireType: 'string',
			required: true,
		});
		const verdict$ = combineInputs([ctx, answer], ([ec, text]) => {
			if (text === 'crash') {
				throw new Error('gate crashed');
			}
			const word = String(ec.params.word);
			return { pass: text.includes(word), text, word };
		});

		return {
			inputs: [answer],
			outputs: [
				configureOutput(
					'ok',
					verdict$.pipeValue(
						filter((verdict) => verdict.pass),
						map((verdict) => verdict.text),
					),
					{ wireType: 'string' },
				),
				configureOutput(
					'fail',
					verdict$.pipeValue(
						filter((verdict) => !verdict.pass),
						map((verdict) => `missing "${verdict.word}"`),
					),
					{ wireType: 'string' },
				),
			],
		};
	},
});

describe('tryNode', () => {
	let projectDir: string;
	let deps: TryNodeDeps;

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-try-node-'));
		const customNodeRegistry = new CustomNodeRegistry();
		customNodeRegistry.setNodes([gateNode]);
		deps = {
			projectDir,
			resolveDefinition: (node) =>
				customNodeRegistry.get(node.type) ??
				resolveWorkflowNodeDefinition(node),
			langflowerConfigService: new LangflowerConfigService(projectDir),
			customNodeRegistry,
			settleMs: 20,
			gateShell: async () => undefined,
		};
	});

	afterEach(async () => {
		await fs.rm(projectDir, { recursive: true, force: true });
	});

	it('runs nothing when the shell gate refuses the command', async () => {
		const gated: unknown[] = [];
		const result = await tryNode(
			{
				...deps,
				gateShell: async (type, command) => {
					gated.push([type, command]);
					return { ok: false, text: 'Permission denied for bash' };
				},
			},
			{ nodeType: 'common-cli', inputs: { command: 'echo ran' } },
		);

		expect(result).toEqual({
			ok: false,
			text: 'Permission denied for bash',
		});
		expect(gated).toEqual([['common-cli', 'echo ran']]);
	});

	it('reports the output that passed', async () => {
		const result = await tryNode(deps, {
			nodeType: 'test-gate',
			inputs: { answer: 'yes please' },
		});

		expect(result).toEqual({
			ok: true,
			text: 'test-gate gave:\n- ok: yes please',
		});
	});

	it('reports the output that failed, with settings applied', async () => {
		const result = await tryNode(deps, {
			nodeType: 'test-gate',
			inputs: { answer: 'yes please' },
			settings: { word: 'maybe' },
		});

		expect(result.text).toBe('test-gate gave:\n- fail: missing "maybe"');
	});

	it('reports an error as not ok', async () => {
		const result = await tryNode(deps, {
			nodeType: 'test-gate',
			inputs: { answer: 'crash' },
		});

		expect(result.ok).toBe(false);
		expect(result.text).toContain('gate crashed');
	});

	it('says when nothing came out in time', async () => {
		const result = await tryNode(deps, {
			nodeType: 'test-gate',
			timeoutSeconds: 0.1,
		});

		expect(result).toEqual({
			ok: false,
			text: 'test-gate gave no output in 0.1 s. Check that every input it waits for got a value.',
		});
	});

	it('runs a built-in node: CLI Gate passes and fails', async () => {
		const node = (script: string) => `node -e "${script}"`;

		const passed = await tryNode(deps, {
			nodeType: 'common-cli-gate',
			inputs: {
				trigger: 'answer',
				command: node("console.log('tests ok')"),
			},
		});
		expect(passed.ok).toBe(true);
		expect(passed.text).toContain('- ok: answer');
		expect(passed.text).toContain('tests ok');

		const failedRun = await tryNode(deps, {
			nodeType: 'common-cli-gate',
			inputs: {
				trigger: 'answer',
				command: node("console.error('1 failed'); process.exit(1)"),
			},
		});
		expect(failedRun.text).toContain('- fail: Command failed (exit 1).');
		expect(failedRun.text).toContain('1 failed');
		expect(failedRun.text).not.toContain('- ok:');
	}, 30_000);

	it('refuses unknown types, inputs and settings with the reason', async () => {
		expect((await tryNode(deps, { nodeType: 'no-such-node' })).text).toBe(
			'try_node: unknown node type "no-such-node". It runs any palette node; describe_node_types lists them. Custom node types: test-gate.',
		);
		expect(
			(
				await tryNode(deps, {
					nodeType: 'test-gate',
					inputs: { question: 'x' },
					settings: { size: 1 },
				})
			).text,
		).toBe(
			[
				'settings: test-gate has no setting "size". Settings: word.',
				'inputs: test-gate has no input "question". Inputs: answer.',
			].join('\n'),
		);
	});
});
