import { firstValueFrom, filter, race, timer, map } from 'rxjs';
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
import { loopHandleTransferWorkflow } from '../helpers/scenarios/agents-pilots.js';
import {
	createLangflowerWsClient,
	runFullGraphAndWaitForOutput,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';
import {
	interruptRunner,
	waitForRunnerDone,
	type LangflowerWsClient,
	waitSessionReady,
} from '@langflower/shared/langflower-ws-waits';

const SCENARIO_ID = 'loop-handle-transfer';

describe('execute loop-handle transfer (WS bridge)', () => {
	it('does not wire the chain back to taskResult', () => {
		const scenario = loopHandleTransferWorkflow();

		expect(scenario.workflowId).toBe(SCENARIO_ID);
		expect(
			scenario.graph.edges.some(
				(edge) =>
					edge.toNodeId === 'handle' &&
					edge.toPort[0] === 'taskResult',
			),
		).toBe(false);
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

		it('hands the rest of the run to the chain: specialist answers, Finish ends it, Main never resumes', async () => {
			await seedWorkflowFromDisk(
				client,
				projectDir,
				loopHandleTransferWorkflow(),
			);

			const mainResumed = firstValueFrom(
				race(
					client['runner.port'].pipe(
						filter(
							(event) =>
								event[0] === 'out' &&
								event[1] === 'mainOut' &&
								'value' in event[3],
						),
						map(() => true),
					),
					timer(1500).pipe(map(() => false)),
				),
			);
			const done = waitForRunnerDone(client);
			const { output } = await runFullGraphAndWaitForOutput(client, {
				nodeId: 'out',
				portId: 'text',
			});

			expect(String(output[3].value)).toContain('Specialist took over.');
			await done;
			await expect(mainResumed).resolves.toBe(false);
		});
	});
});
