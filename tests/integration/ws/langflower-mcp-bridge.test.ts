import { buildToolCatalog } from '@langflower/mcp/build-tool-catalog';
import { handleToolCall } from '@langflower/mcp/handle-tool-call';
import { createInstanceSessionPool } from '@langflower/mcp/instance-session-pool';
import {
	removeInstanceFile,
	writeInstanceFile,
} from '@langflower/shared/instance-files';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
} from '../helpers/temp-project.js';
import {
	startTestServer,
	stopTestServer,
	type TestServerHandle,
} from '../helpers/test-server.js';

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';

describe('langflower-mcp bridge (in-process)', () => {
	let urls: TestServerHandle | undefined;
	let projectDir: string | undefined;

	afterEach(async () => {
		await stopTestServer(urls);
		urls = undefined;
		if (projectDir !== undefined) {
			await removeInstanceFile(projectDir, INSTANCE_ID);
			await removeTempProject(projectDir);
			projectDir = undefined;
		}
	});

	it('connects by instance id and lists workflows via MCP action tools', async () => {
		const created = await createTempProject();
		projectDir = await fs.realpath(created);
		const token = randomUUID();
		urls = await startTestServer({
			projectDir,
			instance: { id: INSTANCE_ID, token },
		});
		const port = Number(new URL(urls.httpBaseUrl).port);
		await writeInstanceFile({
			id: INSTANCE_ID,
			pid: process.pid,
			port,
			token,
			startedAt: new Date().toISOString(),
			projectPath: projectDir,
			openedBrowser: false,
		});

		const pool = createInstanceSessionPool();
		const tools = buildToolCatalog();
		const toolsByName = new Map(
			tools.map((tool) => [tool.name, tool] as const),
		);
		const instance = { instanceId: INSTANCE_ID, projectPath: projectDir };

		try {
			const connected = await handleToolCall(
				pool,
				toolsByName,
				'ensure_connected',
				instance,
			);
			expect(connected.ok).toBe(true);

			// Late re-call must not hang: session.ready is hot and already cached.
			const connectedAgain = await handleToolCall(
				pool,
				toolsByName,
				'ensure_connected',
				instance,
			);
			expect(connectedAgain.ok).toBe(true);

			const listed = await handleToolCall(
				pool,
				toolsByName,
				'workflow_list_requested',
				{ ...instance, payload: {} },
			);
			expect(listed.ok).toBe(true);
			expect(listed.text).toContain('workflows');

			const waitCurrent = await handleToolCall(
				pool,
				toolsByName,
				'wait_event',
				{
					...instance,
					event: 'workflow.current.snapshot',
					mode: 'latest',
				},
			);
			expect(waitCurrent.ok).toBe(true);
		} finally {
			pool.close();
		}
	});
});
