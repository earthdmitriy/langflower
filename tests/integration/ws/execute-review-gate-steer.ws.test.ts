import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filter, firstValueFrom, take, timeout } from 'rxjs';
import { isPortTelemetry } from '@langflower/runtime';
import {
	interruptRunner,
	sendHitlInput,
	waitForRunnerOutput,
	waitSessionReady,
	type LangflowerWsClient,
} from '@langflower/shared/langflower-ws-waits';
import { getRepoRoot } from '../helpers/repo-paths.js';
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
	ui,
} from '../helpers/workflow-scenario-builders.js';
import {
	createLangflowerWsClient,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';

/** `npm run test` in the project: records its pid, prints, never exits. */
const HANG_SCRIPT = `const fs = require('node:fs');
fs.appendFileSync('pids.txt', process.pid + '\\n');
console.log('suite-a is running');
setInterval(() => {}, 1000);
setTimeout(() => process.exit(1), 120000);
`;

const PACK = 'gate-pack';

/**
 * Pushable trigger source: the gate's own `trigger` has a default value,
 * so the runtime wires it at start and it cannot take pushes. Pushing
 * `go` twice triggers the gate twice in one run.
 */
const PULSE_NODE = `import { defineReactiveNode } from '@langflower/node-sdk';
import { map } from 'rxjs';

export default defineReactiveNode({
	type: 'fixture-pulse',
	displayName: 'Pulse',
	category: 'Logic',
	uiSchema: [] as const,
	bind(_ctx, { makeInput, configureOutput }) {
		const go = makeInput<string>('go', { name: 'go', wireType: 'string' });
		return {
			inputs: [go],
			outputs: [
				configureOutput('out', go.pipeValue(map((value) => value)), {
					wireType: 'string',
				}),
			],
		};
	},
});
`;

/** Seeds the skeleton `review-gate.ts` as-is, plus a hanging test script. */
const seedGateProject = async (projectDir: string): Promise<void> => {
	await fs.writeFile(path.join(projectDir, 'hang.cjs'), HANG_SCRIPT, 'utf8');
	await fs.writeFile(
		path.join(projectDir, 'package.json'),
		`${JSON.stringify(
			{
				name: 'gate-fixture',
				private: true,
				scripts: { test: 'node hang.cjs' },
			},
			null,
			'\t',
		)}\n`,
		'utf8',
	);
	const packDir = path.join(projectDir, '.langflower', 'nodes', PACK);
	await fs.mkdir(packDir, { recursive: true });
	await fs.copyFile(
		path.join(
			getRepoRoot(),
			'packages/server/skeleton/nodes/my-nodes/package.json',
		),
		path.join(packDir, 'package.json'),
	);
	await fs.copyFile(
		path.join(
			getRepoRoot(),
			'packages/server/skeleton/nodes/my-nodes/review-gate.ts',
		),
		path.join(packDir, 'review-gate.ts'),
	);
	await fs.writeFile(path.join(packDir, 'pulse.ts'), PULSE_NODE, 'utf8');
};

const gateWorkflow = () =>
	savePayload(
		'review-gate-steer',
		scenarioMetadata('Review gate steer'),
		[
			{
				id: 'pulse-1',
				type: 'fixture-pulse',
				params: {},
				inputs: {},
				ui: ui(0, 0, 'Pulse'),
			},
			{
				id: 'gate-1',
				type: 'my-review-gate',
				params: {},
				inputs: {},
				ui: ui(280, 0, 'Gate'),
			},
			previewNode('preview-1', { x: 560, y: 0 }),
		],
		[
			edge('e0', 'pulse-1', 'out', 'gate-1', 'trigger'),
			edge('e1', 'gate-1', 'fail', 'preview-1', 'input'),
		],
	);

/** Agent ⇄ gate: `response` → `trigger`, `fail` → `feedback`. */
const agentGateWorkflow = () =>
	savePayload(
		'review-gate-agent-loop',
		scenarioMetadata('Review gate agent loop'),
		[
			{
				id: 'pulse-1',
				type: 'fixture-pulse',
				params: {},
				inputs: {},
				ui: ui(0, 0, 'Pulse'),
			},
			fakeLlmNode(
				'agent-1',
				{ x: 280, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					scriptedToolTurns: [
						{ text: 'attempt one' },
						{ text: 'attempt two' },
						{ text: 'attempt three' },
					],
				},
				'Agent',
			),
			{
				id: 'gate-1',
				type: 'my-review-gate',
				params: {},
				inputs: {},
				ui: ui(560, 0, 'Gate'),
			},
		],
		[
			edge('e0', 'pulse-1', 'out', 'agent-1', 'userPrompt'),
			edge('e1', 'agent-1', 'response', 'gate-1', 'trigger'),
			edge('e2', 'gate-1', 'fail', 'agent-1', 'feedback'),
		],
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

const nextFailOutput = (client: LangflowerWsClient, ms: number) =>
	firstValueFrom(
		client['runner.port'].pipe(
			filter(
				(event) =>
					isPortTelemetry(event) &&
					event[0] === 'out' &&
					event[1] === 'gate-1' &&
					event[2] === 'fail' &&
					'value' in event[3],
			),
			take(1),
			timeout(ms),
		),
	);

describe('skeleton Review Gate (npm test) Steer (WS bridge)', () => {
	let projectDir: string;
	let urls: TestServerHandle;
	let client: LangflowerWsClient;

	beforeAll(async () => {
		projectDir = await createTempProject();
		await seedGateProject(projectDir);
		urls = await startTestServer({ projectDir });
		client = createLangflowerWsClient(urls.wsUrl);
		await waitSessionReady(client);
		await firstValueFrom(
			client['customPalette.snapshot'].pipe(
				filter((snapshot) =>
					['my-review-gate', 'fixture-pulse'].every((type) =>
						snapshot.nodes.some((node) => node.type === type),
					),
				),
				take(1),
				timeout(60_000),
			),
		);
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

	it('streams test output; Steer kills the run and sends the text on fail', async () => {
		await seedWorkflowFromDisk(client, projectDir, gateWorkflow());

		const progress = waitForRunnerOutput(client, {
			nodeId: 'gate-1',
			portId: 'progress',
			predicate: (value) => String(value).includes('suite-a is running'),
		});
		await sendHitlInput(client, {
			nodeId: 'pulse-1',
			portId: 'go',
			payload: 'go',
		});
		// Test output reaches the work log while the tests still run.
		await progress;
		expect(
			await waitUntil(
				async () => (await readPids(projectDir)).length > 0,
				20_000,
			),
		).toBe(true);

		const previewPromise = waitForRunnerOutput(client, {
			nodeId: 'preview-1',
			portId: 'text',
			predicate: (value) => value === 'wrong file, edit src/a.ts',
		});
		await sendHitlInput(client, {
			nodeId: 'gate-1',
			portId: 'steer',
			payload: 'wrong file, edit src/a.ts',
		});
		const preview = await previewPromise;
		expect(preview[3].value).toBe('wrong file, edit src/a.ts');

		// Every test process started so far is gone (tree kill on Windows).
		expect(
			await waitUntil(
				async () =>
					(await readPids(projectDir)).every((pid) => !isAlive(pid)),
				10_000,
			),
		).toBe(true);

		// The next trigger runs the tests again; the old Steer text does not
		// replay into it.
		const pidsBefore = (await readPids(projectDir)).length;
		const stale = nextFailOutput(client, 1_500).then(
			() => 'emitted',
			() => 'silent',
		);
		await sendHitlInput(client, {
			nodeId: 'pulse-1',
			portId: 'go',
			payload: 'again',
		});
		expect(await stale).toBe('silent');
		expect(
			await waitUntil(
				async () => (await readPids(projectDir)).length > pidsBefore,
				20_000,
			),
		).toBe(true);

		const second = waitForRunnerOutput(client, {
			nodeId: 'gate-1',
			portId: 'fail',
			predicate: (value) => value === 'second',
		});
		await sendHitlInput(client, {
			nodeId: 'gate-1',
			portId: 'steer',
			payload: 'second',
		});
		expect((await second)[3].value).toBe('second');
		await interruptRunner(client);
	}, 90_000);

	it('in an agent loop, Steer skips only the current gate turn', async () => {
		await seedWorkflowFromDisk(client, projectDir, agentGateWorkflow());
		const fails: unknown[] = [];
		const sub = client['runner.port'].subscribe((event) => {
			if (
				isPortTelemetry(event) &&
				event[0] === 'out' &&
				event[1] === 'gate-1' &&
				event[2] === 'fail' &&
				'value' in event[3]
			) {
				fails.push(event[3].value);
			}
		});
		const firstPass = waitForRunnerOutput(client, {
			nodeId: 'gate-1',
			portId: 'progress',
			predicate: (value) => String(value).includes('suite-a is running'),
		});
		await sendHitlInput(client, {
			nodeId: 'pulse-1',
			portId: 'go',
			payload: 'go',
		});
		await firstPass;

		const secondTurn = waitForRunnerOutput(client, {
			nodeId: 'agent-1',
			portId: 'response',
			predicate: (value) => value === 'attempt two',
		});
		await sendHitlInput(client, {
			nodeId: 'gate-1',
			portId: 'steer',
			payload: 'skip this one',
		});
		await secondTurn;

		// The agent's next answer starts a real test run; the Steer is spent.
		const pidsBefore = (await readPids(projectDir)).length;
		expect(
			await waitUntil(
				async () => (await readPids(projectDir)).length > pidsBefore,
				20_000,
			),
		).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		sub.unsubscribe();
		expect(fails).toEqual(['skip this one']);
		await interruptRunner(client);
	}, 90_000);
});
