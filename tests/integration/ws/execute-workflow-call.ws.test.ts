import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
	writeWorkflowDocument,
} from '../helpers/temp-project.js';
import {
	startTestServer,
	stopTestServer,
	type TestServerHandle,
} from '../helpers/test-server.js';
import { toolLogText } from '../helpers/tool-log-text.js';
import { scenarioReadyById } from '../helpers/workflow-scenario-registry.js';
import {
	workflowCallChildWorkflow,
	workflowCallParentWorkflow,
} from '../helpers/scenarios/workflow-call.js';
import {
	createLangflowerWsClient,
	seedWorkflowFromDisk,
} from './langflower-ws-client.js';
import {
	interruptRunner,
	sendHitlInput,
	waitForRunnerOutput,
	type LangflowerWsClient,
	waitSessionReady,
} from '@langflower/shared/langflower-ws-waits';

describe('execute Workflow call (WS bridge)', () => {
	scenarioReadyById('workflow-call-child');
	scenarioReadyById('workflow-call-parent');
	let projectDir: string;
	let urls: TestServerHandle;
	let client: LangflowerWsClient;

	beforeAll(async () => {
		projectDir = await createTempProject();
		await writeWorkflowDocument(projectDir, workflowCallChildWorkflow());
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

	it('an agent in the UI run calls another workflow and reads its result', async () => {
		await seedWorkflowFromDisk(
			client,
			projectDir,
			workflowCallParentWorkflow(),
		);

		const toolResult = waitForRunnerOutput(client, {
			nodeId: 'agent',
			portId: 'toolLog',
			predicate: (value) => toolLogText(value).startsWith('← child: '),
		});
		const settled = waitForRunnerOutput(client, {
			nodeId: 'handle',
			portId: 'progress',
			predicate: (value) =>
				typeof value === 'string' &&
				value.startsWith('workflow-call-child: finished'),
		});

		await sendHitlInput(client, {
			nodeId: 'goal',
			portId: 'message',
			payload: 'go',
		});

		expect(toolLogText((await toolResult)[3].value)).toBe(
			'← child: child answer',
		);
		await settled;
	}, 30_000);
});
