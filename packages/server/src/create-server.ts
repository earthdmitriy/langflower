import { DEFAULT_CONFIG } from '@langflower/shared/constants/defaults.js';
import { langflowerWsConfig } from '@langflower/shared/langflower-bus-config.js';
import { resolveServerLogsEnabled } from '@langflower/shared/langflower-config/resolve-server-logs-enabled.js';
import type { TerminalExecutionProgressStatus } from '@langflower/shared/execution/derive-run-settle-outcome.js';
import { createServer as createWsBridge } from '@langflower/websocket-bridge/create-server';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mountSessionUploadRoutes } from './api/session-upload-routes.js';
import { attachLangflowerBridge } from './bridge/attach-langflower-bridge.js';
import { listenHttpServer } from './listen-http-server.js';
import { warmCustomPalette } from './palette/warm-custom-palette.js';
import { createServerContext } from './server-context.js';
import { LangflowerSession } from './session/langflower-session.js';
import { WorkflowSessionStore } from './workflow-sessions/workflow-session-store.js';

export type CreateServerOptions = {
	readonly projectDir: string;
	readonly port?: number;
	readonly uiDistPath?: string;
	/** Fired once when a run settles naturally (`runner.done`). */
	readonly onRunSettled?: (status: TerminalExecutionProgressStatus) => void;
	/** Identity served at `GET /api/instance`. Absent for `langflower run`. */
	readonly instance?: {
		readonly id: string;
		readonly token: string;
	};
};

export async function createServer(
	options: CreateServerOptions,
): Promise<http.Server> {
	const context = {
		...(await createServerContext(options.projectDir)),
		...(options.instance !== undefined
			? { instanceId: options.instance.id }
			: {}),
	};
	await warmCustomPalette(context, process.stdout);

	const session = new LangflowerSession();
	const workflowSessions = new WorkflowSessionStore(options.projectDir);
	const app = express();
	const projectPath = await fs.realpath(options.projectDir);
	const instanceToken = options.instance?.token;
	app.get('/api/instance', (_request, response) => {
		if (instanceToken === undefined) {
			response.status(404).json({ message: 'No instance identity' });
			return;
		}

		response.json({ projectPath, token: instanceToken });
	});
	// Before the UI catch-all so `GET /api/session-uploads/:fileId` is served.
	mountSessionUploadRoutes(app, { session, store: workflowSessions });

	if (options.uiDistPath !== undefined) {
		const uiRoot = path.resolve(options.uiDistPath);
		app.use(express.static(uiRoot));
		app.get('*', (_request, response) => {
			response.sendFile(path.join(uiRoot, 'index.html'));
		});
	}

	const toolConfigRead = await context.configService.read();
	const toolConfig = toolConfigRead.ok
		? toolConfigRead.config
		: { ...DEFAULT_CONFIG, projectDir: options.projectDir };
	const langflowerConfig = await context.langflowerConfigService.read();
	const port = options.port ?? toolConfig.port;
	const httpServer = http.createServer(app);
	const bridge = createWsBridge(langflowerWsConfig, { httpServer });
	const detachBridge = attachLangflowerBridge(bridge, context, {
		session,
		workflowSessions,
		serverLogsEnabled: resolveServerLogsEnabled(langflowerConfig),
		...(options.onRunSettled !== undefined
			? { onRunSettled: options.onRunSettled }
			: {}),
	});

	let stopped: Promise<void> | undefined;
	const stopBridge = (): Promise<void> => {
		if (stopped === undefined) {
			stopped = detachBridge().then(() => {
				bridge.close();
			});
		}
		return stopped;
	};

	// `server.close(cb)` must wait until detach finishes the session head
	// flush and any in-flight point write. The close event fires before
	// that async work, and a new server can read a half-copied JSON file.
	const nativeClose = httpServer.close.bind(httpServer);
	httpServer.close = (callback) => {
		nativeClose((error) => {
			void stopBridge().finally(() => {
				callback?.(error);
			});
		});
		return httpServer;
	};

	try {
		await listenHttpServer(httpServer, port, '127.0.0.1');
	} catch (error) {
		await stopBridge();
		httpServer.close();
		throw error;
	}

	return httpServer;
}
