import { langflowerWsConfig } from '@langflower/shared/langflower-bus-config.js';
import {
	readLiveInstances,
	type InstanceRecord,
} from '@langflower/shared/instance-files.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
	createBridgeSession,
	type BridgeSession,
} from './create-bridge-session.js';

export type InstanceSessionPool = {
	readonly sessionFor: (
		instanceId: string,
		projectPath?: string,
	) => Promise<BridgeSession>;
	readonly list: (projectPath?: string) => Promise<readonly InstanceRecord[]>;
	readonly close: () => void;
};

const resolveProjectDir = async (projectPath?: string): Promise<string> => {
	const raw =
		projectPath !== undefined && projectPath.length > 0
			? projectPath
			: process.cwd();
	return fs.realpath(path.resolve(raw));
};

const wsUrlFor = (port: number): string => {
	const wsPath = langflowerWsConfig.transport?.path ?? '/ws';
	return `ws://127.0.0.1:${String(port)}${wsPath}`;
};

export const createInstanceSessionPool = (): InstanceSessionPool => {
	const sessions = new Map<string, BridgeSession>();

	const list = async (
		projectPath?: string,
	): Promise<readonly InstanceRecord[]> =>
		readLiveInstances(await resolveProjectDir(projectPath));

	const sessionFor = async (
		instanceId: string,
		projectPath?: string,
	): Promise<BridgeSession> => {
		const projectDir = await resolveProjectDir(projectPath);
		const live = await readLiveInstances(projectDir);
		const record = live.find((item) => item.id === instanceId);

		if (record === undefined) {
			throw new Error(
				`No live Langflower instance ${instanceId} in ${projectDir}. Call list_instances.`,
			);
		}

		const wsUrl = wsUrlFor(record.port);
		const existing = sessions.get(instanceId);
		if (existing !== undefined && existing.wsUrl === wsUrl) {
			return existing;
		}

		existing?.close();
		const session = createBridgeSession({ wsUrl });
		sessions.set(instanceId, session);
		return session;
	};

	return {
		sessionFor,
		list,
		close: () => {
			for (const session of sessions.values()) {
				session.close();
			}
			sessions.clear();
		},
	};
};
