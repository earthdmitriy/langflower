import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	interruptRunner,
	waitSessionReady,
	type LangflowerWsClient,
} from '@langflower/shared/langflower-ws-waits';
import {
	createTempProject,
	removeTempProject,
} from '../helpers/temp-project.js';
import {
	startTestServer,
	stopTestServer,
	type TestServerHandle,
} from '../helpers/test-server.js';
import {
	edge,
	fakeLlmNode,
	previewNode,
	savePayload,
	scenarioMetadata,
	stringNode,
	toolPermissionsFromEnabledIds,
	ui,
} from '../helpers/workflow-scenario-builders.js';
import {
	createLangflowerWsClient,
	runFromNodeAndWaitForOutput,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';

const PACK_FILE = '.langflower/nodes/fence-pack/note.md';
const WORKFLOW_FILE = '.langflower/workflows/hand-made.json';

/** Scripted agent: write a pack file, then a workflow file, then answer. */
const writerAgent = (id: string, y: number) =>
	fakeLlmNode(
		id,
		{ x: 280, y },
		{
			rolePreset: 'custom',
			toolPermissions: toolPermissionsFromEnabledIds(['write']),
			maxIterations: 4,
			scriptedToolTurns: [
				{
					toolCalls: [
						{
							name: 'write',
							arguments: { path: PACK_FILE, content: id },
						},
					],
				},
				{
					toolCalls: [
						{
							name: 'write',
							arguments: { path: WORKFLOW_FILE, content: '{}' },
						},
					],
				},
				{ text: `${id} done` },
			],
		},
	);

const exists = (projectDir: string, relative: string): Promise<boolean> =>
	fs
		.access(path.join(projectDir, relative))
		.then(() => true)
		.catch(() => false);

describe('harness write fence (ADR-048, WS)', () => {
	let projectDir: string;
	let urls: TestServerHandle;
	let client: LangflowerWsClient;

	beforeAll(async () => {
		projectDir = await createTempProject();
		urls = await startTestServer({ projectDir });
		client = createLangflowerWsClient(urls.wsUrl);
		await waitSessionReady(client);
		await seedWorkflowFromDisk(
			client,
			projectDir,
			savePayload(
				'harness-write-fence',
				scenarioMetadata('Harness write fence'),
				[
					stringNode('prompt-1', 'write', { x: 0, y: 0 }, 'Prompt'),
					stringNode('prompt-2', 'write', { x: 0, y: 240 }, 'Prompt'),
					writerAgent('plain', 0),
					writerAgent('trusted', 240),
					{
						id: 'lf-tools',
						type: 'common-langflower-tools',
						params: {},
						inputs: {},
						ui: ui(0, 360, 'Langflower Tools'),
					},
					previewNode('preview-plain', { x: 560, y: 0 }),
					previewNode('preview-trusted', { x: 560, y: 240 }),
				],
				[
					edge('e-p1', 'prompt-1', 'value', 'plain', 'userPrompt'),
					edge('e-p2', 'prompt-2', 'value', 'trusted', 'userPrompt'),
					edge('e-tools', 'lf-tools', 'tools', 'trusted', 'tools'),
					edge('e-o1', 'plain', 'response', 'preview-plain', 'input'),
					edge(
						'e-o2',
						'trusted',
						'response',
						'preview-trusted',
						'input',
					),
				],
			),
		);
	});

	afterAll(async () => {
		client.close();
		await stopTestServer(urls);
		await removeTempProject(projectDir);
	});

	it('writes a node pack without a Langflower Tools wire, and never a workflow', async () => {
		await runFromNodeAndWaitForOutput(client, 'plain', {
			nodeId: 'plain',
			portId: 'response',
			predicate: (value) => value === 'plain done',
		});
		await interruptRunner(client);

		expect(
			await fs.readFile(path.join(projectDir, PACK_FILE), 'utf8'),
		).toBe('plain');
		expect(await exists(projectDir, WORKFLOW_FILE)).toBe(false);
	}, 60_000);

	it('an agent with Langflower Tools writes a pack but not a workflow', async () => {
		await runFromNodeAndWaitForOutput(client, 'trusted', {
			nodeId: 'trusted',
			portId: 'response',
			predicate: (value) => value === 'trusted done',
		});
		await interruptRunner(client);

		expect(
			await fs.readFile(path.join(projectDir, PACK_FILE), 'utf8'),
		).toBe('trusted');
		expect(await exists(projectDir, WORKFLOW_FILE)).toBe(false);
	}, 60_000);
});
