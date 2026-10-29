import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
} from '../helpers/temp-project.js';
import {
	startTestServer,
	stopTestServer,
	type TestServerHandle,
} from '../helpers/test-server.js';
import { scenarioReadyById } from '../helpers/workflow-scenario-registry.js';
import { loopHandleWorkflow } from '../helpers/scenarios/agents-pilots.js';
import {
	createLangflowerWsClient,
	runFullGraphAndWaitForOutput,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';
import {
	interruptRunner,
	type LangflowerWsClient,
	waitSessionReady,
} from '@langflower/shared/langflower-ws-waits';

const SCENARIO_ID = 'loop-handle';

describe('execute loop-handle (WS bridge)', () => {
	it('wires the handle between Main and a two-agent chain', () => {
		const scenario = loopHandleWorkflow();
		const handle = scenario.graph.nodes.find(
			(node) => node.id === 'handle',
		);
		const hasEdge = (
			from: string,
			fromPort: string,
			to: string,
			toPort: string,
		): boolean =>
			scenario.graph.edges.some(
				(edge) =>
					edge.fromNodeId === from &&
					edge.fromPort[0] === fromPort &&
					edge.toNodeId === to &&
					edge.toPort[0] === toPort,
			);

		expect(scenario.workflowId).toBe(SCENARIO_ID);
		expect(handle?.type).toBe('common-loop-handle');
		expect(hasEdge('handle', 'tool', 'main', 'tools')).toBe(true);
		expect(hasEdge('handle', 'task', 'worker', 'userPrompt')).toBe(true);
		expect(hasEdge('polish', 'response', 'handle', 'taskResult')).toBe(
			true,
		);
	});

	describe('runtime', () => {
		scenarioReadyById(SCENARIO_ID);
		let projectDir: string;
		let urls: TestServerHandle;
		let client: LangflowerWsClient;

		beforeAll(async () => {
			projectDir = await createTempProject();
			urls = await startTestServer({ projectDir });
			client = createLangflowerWsClient(urls.wsUrl);
			await waitSessionReady(client);
		});

		afterEach(async () => {
			try {
				await interruptRunner(client);
			} catch {
				// run may already be idle
			}
		});

		afterAll(async () => {
			client.close();
			await stopTestServer(urls);
			await removeTempProject(projectDir);
		});

		it('returns the chain result to Main as the tool result', async () => {
			await seedWorkflowFromDisk(
				client,
				projectDir,
				loopHandleWorkflow(),
			);

			const { output } = await runFullGraphAndWaitForOutput(client, {
				nodeId: 'toolOut',
				portId: 'text',
				predicate: (value) =>
					String(value).includes('Polished: three bullets.'),
			});

			expect(String(output[3].value)).toContain('Planner');
			expect(String(output[3].value)).toContain(
				'Polished: three bullets.',
			);
		});

		it('lets Main finish after the pipeline answered', async () => {
			await seedWorkflowFromDisk(
				client,
				projectDir,
				loopHandleWorkflow(),
			);

			const { output } = await runFullGraphAndWaitForOutput(client, {
				nodeId: 'out',
				portId: 'text',
			});

			expect(String(output[3].value)).toContain('Pipeline done.');
		});
	});
});
