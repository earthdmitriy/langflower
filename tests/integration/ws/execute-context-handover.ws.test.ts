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
import { contextHandoverWorkflow } from '../helpers/scenarios/agents-pilots.js';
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

const SCENARIO_ID = 'context-handover';

describe('execute context-handover (WS bridge)', () => {
	it('allows handover on the agent node only by permission', () => {
		const scenario = contextHandoverWorkflow();
		const agent = scenario.graph.nodes.find((node) => node.id === 'agent');

		expect(scenario.workflowId).toBe(SCENARIO_ID);
		expect(agent?.type).toBe('common-fake-llm');
		expect(agent?.params['toolPermissions']).toEqual({ handover: 'allow' });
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

		it('continues in a fresh context and answers', async () => {
			await seedWorkflowFromDisk(
				client,
				projectDir,
				contextHandoverWorkflow(),
			);

			const { output } = await runFullGraphAndWaitForOutput(client, {
				nodeId: 'out',
				portId: 'text',
			});

			expect(String(output[3].value)).toContain(
				'Phase 2 done after handover.',
			);
		});

		it('shows the handover in the tool log', async () => {
			await seedWorkflowFromDisk(
				client,
				projectDir,
				contextHandoverWorkflow(),
			);

			const { output } = await runFullGraphAndWaitForOutput(client, {
				nodeId: 'log',
				portId: 'text',
				predicate: (value) =>
					String(value).includes('Context handed over'),
			});

			expect(String(output[3].value)).toContain('Context handed over');
		});
	});
});
