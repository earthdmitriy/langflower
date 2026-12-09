import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	interruptRunner,
	sendHitlInput,
	startRunner,
	waitForRunnerOutput,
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
	chatInputNode,
	edge,
	fakeLlmNode,
	previewNode,
	savePayload,
	scenarioMetadata,
	ui,
} from '../helpers/workflow-scenario-builders.js';
import {
	createLangflowerWsClient,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';

/** Fails on its first run, passes after: a check the agent fixes. */
const CHECK_SCRIPT = `const fs = require('node:fs');
const runs = Number(fs.existsSync('runs.txt') ? fs.readFileSync('runs.txt', 'utf8') : 0) + 1;
fs.writeFileSync('runs.txt', String(runs));
if (runs === 1) {
	console.error('1 test failed: adds two numbers');
	process.exit(1);
}
console.log('all tests passed');
`;

/** Records its pid, prints, never exits. */
const HANG_SCRIPT = `const fs = require('node:fs');
fs.appendFileSync('pids.txt', process.pid + '\\n');
console.log('suite is running');
setInterval(() => {}, 1000);
setTimeout(() => process.exit(1), 120000);
`;

/** Sending the chat entry's message starts the run, as the composer does. */
const sendGoal = (client: LangflowerWsClient, message: string) =>
	sendHitlInput(client, {
		nodeId: 'goal-1',
		portId: 'message',
		payload: message,
	});

/** Agent ⇄ CLI Gate: `response` → `trigger`, `fail` → `feedback`, `ok` → Preview. */
const agentGateWorkflow = () =>
	savePayload(
		'cli-gate-agent-loop',
		scenarioMetadata('CLI Gate agent loop'),
		[
			chatInputNode('goal-1', { x: 0, y: 0 }, 'Goal'),
			fakeLlmNode(
				'agent-1',
				{ x: 280, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					scriptedToolTurns: [
						{ text: 'attempt one' },
						{ text: 'attempt two' },
					],
				},
				'Agent',
			),
			{
				id: 'gate-1',
				type: 'common-cli-gate',
				params: {},
				inputs: { command: 'node --version\nnode check.cjs' },
				ui: ui(560, 0, 'CLI Gate'),
			},
			previewNode('preview-1', { x: 840, y: 0 }),
		],
		[
			edge('e0', 'goal-1', 'message', 'agent-1', 'userPrompt'),
			edge('e1', 'agent-1', 'response', 'gate-1', 'trigger'),
			edge('e2', 'gate-1', 'fail', 'agent-1', 'feedback'),
			edge('e3', 'gate-1', 'ok', 'preview-1', 'input'),
		],
	);

const steerWorkflow = () =>
	savePayload(
		'cli-gate-steer',
		scenarioMetadata('CLI Gate steer'),
		[
			chatInputNode('goal-1', { x: 0, y: 0 }, 'Goal'),
			{
				id: 'gate-1',
				type: 'common-cli-gate',
				params: {},
				inputs: { command: 'node hang.cjs' },
				ui: ui(280, 0, 'CLI Gate'),
			},
			previewNode('preview-1', { x: 560, y: 0 }),
		],
		[
			edge('e0', 'goal-1', 'message', 'gate-1', 'trigger'),
			edge('e1', 'gate-1', 'fail', 'preview-1', 'input'),
		],
	);

const cliWorkflow = () =>
	savePayload(
		'cli-output',
		scenarioMetadata('CLI output'),
		[
			{
				id: 'cli-1',
				type: 'common-cli',
				params: {},
				inputs: { command: 'node -e "console.log(6 * 7)"' },
				ui: ui(0, 0, 'CLI'),
			},
			previewNode('preview-1', { x: 280, y: 0 }),
		],
		[edge('e0', 'cli-1', 'output', 'preview-1', 'input')],
	);

const readPids = async (projectDir: string): Promise<readonly number[]> => {
	const text = await fs
		.readFile(path.join(projectDir, 'pids.txt'), 'utf8')
		.catch(() => '');
	return text
		.split('\n')
		.filter((line) => line.trim().length > 0)
		.map(Number);
};

const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const waitUntil = async (
	check: () => Promise<boolean>,
	ms: number,
): Promise<boolean> => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await check()) {
			return true;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return check();
};

describe('CLI and CLI Gate nodes (WS bridge)', () => {
	let projectDir: string;
	let urls: TestServerHandle;
	let client: LangflowerWsClient;

	beforeAll(async () => {
		projectDir = await createTempProject();
		await fs.writeFile(
			path.join(projectDir, 'check.cjs'),
			CHECK_SCRIPT,
			'utf8',
		);
		await fs.writeFile(
			path.join(projectDir, 'hang.cjs'),
			HANG_SCRIPT,
			'utf8',
		);
		urls = await startTestServer({ projectDir });
		client = createLangflowerWsClient(urls.wsUrl);
		await waitSessionReady(client);
	}, 90_000);

	afterAll(async () => {
		try {
			await interruptRunner(client);
		} catch {
			// run may already be idle
		}
		client.close();
		await stopTestServer(urls);
		await removeTempProject(projectDir);
	});

	it('CLI Gate sends a failure to the agent and passes its fixed answer on ok', async () => {
		await seedWorkflowFromDisk(client, projectDir, agentGateWorkflow());

		const fail = waitForRunnerOutput(client, {
			nodeId: 'gate-1',
			portId: 'fail',
		});
		const passed = waitForRunnerOutput(client, {
			nodeId: 'preview-1',
			portId: 'text',
		});
		await sendGoal(client, 'go');

		const failValue = String((await fail)[3].value);
		expect(failValue).toContain('exit 1');
		expect(failValue).toContain('1 test failed: adds two numbers');
		expect((await passed)[3].value).toBe('attempt two');
		await interruptRunner(client);
	}, 60_000);

	it('Steer stops the CLI Gate command tree and sends the text on fail', async () => {
		await seedWorkflowFromDisk(client, projectDir, steerWorkflow());

		const running = waitForRunnerOutput(client, {
			nodeId: 'gate-1',
			portId: 'progress',
			predicate: (value) => String(value).includes('suite is running'),
		});
		await sendGoal(client, 'go');
		await running;

		const preview = waitForRunnerOutput(client, {
			nodeId: 'preview-1',
			portId: 'text',
		});
		await sendHitlInput(client, {
			nodeId: 'gate-1',
			portId: 'steer',
			payload: 'wrong approach',
		});
		expect((await preview)[3].value).toBe('wrong approach');
		expect(
			await waitUntil(
				async () =>
					(await readPids(projectDir)).every((pid) => !isAlive(pid)),
				10_000,
			),
		).toBe(true);
		await interruptRunner(client);
	}, 60_000);

	it('CLI runs on Start and sends its standard output', async () => {
		await seedWorkflowFromDisk(client, projectDir, cliWorkflow());

		const preview = waitForRunnerOutput(client, {
			nodeId: 'preview-1',
			portId: 'text',
		});
		await startRunner(client);

		expect((await preview)[3].value).toBe('42');
		await interruptRunner(client);
	}, 60_000);
});
