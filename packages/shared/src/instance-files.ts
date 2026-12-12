import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * One Langflower process, recorded under `.langflower/instances/<id>.json`.
 * Server and `langflower-mcp` both read this directory. Shared owns the
 * files because the package DAG lets neither of those two depend on the
 * other. This module is the filesystem exception in `@langflower/shared`.
 */
export type InstanceRecord = {
	readonly id: string;
	readonly pid: number;
	readonly port: number;
	readonly token: string;
	readonly startedAt: string;
	readonly projectPath: string;
	readonly openedBrowser: boolean;
	readonly workflowId?: string;
};

const INSTANCE_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const instancesDir = (projectDir: string): string =>
	path.join(projectDir, '.langflower', 'instances');

const instanceFilePath = (projectDir: string, id: string): string =>
	path.join(instancesDir(projectDir), `${id}.json`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseInstanceRecord = (
	value: unknown,
): InstanceRecord | undefined => {
	if (!isRecord(value)) {
		return undefined;
	}

	const id = value['id'];
	const pid = value['pid'];
	const port = value['port'];
	const token = value['token'];
	const startedAt = value['startedAt'];
	const projectPath = value['projectPath'];
	const openedBrowser = value['openedBrowser'];
	const workflowId = value['workflowId'];

	if (typeof id !== 'string' || !INSTANCE_ID.test(id)) {
		return undefined;
	}
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	if (
		typeof port !== 'number' ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535
	) {
		return undefined;
	}
	if (typeof token !== 'string' || token.length === 0) {
		return undefined;
	}
	if (typeof startedAt !== 'string' || startedAt.length === 0) {
		return undefined;
	}
	if (typeof projectPath !== 'string' || projectPath.length === 0) {
		return undefined;
	}
	if (typeof openedBrowser !== 'boolean') {
		return undefined;
	}
	if (workflowId !== undefined && typeof workflowId !== 'string') {
		return undefined;
	}

	return {
		id,
		pid,
		port,
		token,
		startedAt,
		projectPath,
		openedBrowser,
		...(typeof workflowId === 'string' && workflowId.length > 0
			? { workflowId }
			: {}),
	};
};

const replaceFile = async (filePath: string, body: string): Promise<void> => {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const tempPath = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
	await fs.writeFile(tempPath, body, 'utf8');

	try {
		await fs.copyFile(tempPath, filePath);
	} finally {
		await fs.unlink(tempPath).catch(() => undefined);
	}
};

export const writeInstanceFile = async (
	record: InstanceRecord,
): Promise<void> => {
	await replaceFile(
		instanceFilePath(record.projectPath, record.id),
		`${JSON.stringify(record, null, '\t')}\n`,
	);
};

export const removeInstanceFile = async (
	projectDir: string,
	id: string,
): Promise<void> => {
	await fs.unlink(instanceFilePath(projectDir, id)).catch(() => undefined);
};

/** `true` when the pid exists. `EPERM` still means the process is there. */
const pidIsAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error: unknown) {
		const code =
			typeof error === 'object' &&
			error !== null &&
			'code' in error &&
			typeof error.code === 'string'
				? error.code
				: undefined;
		return code === 'EPERM';
	}
};

type InstanceIdentity = {
	readonly projectPath: string;
	readonly token: string;
};

const readIdentity = (port: number): Promise<InstanceIdentity | undefined> =>
	new Promise((resolve) => {
		const request = http.get(
			`http://127.0.0.1:${String(port)}/api/instance`,
			{ timeout: 1000 },
			(response) => {
				const chunks: Buffer[] = [];
				response.on('data', (chunk: Buffer) => {
					chunks.push(chunk);
				});
				response.on('end', () => {
					if (response.statusCode !== 200) {
						resolve(undefined);
						return;
					}
					try {
						const parsed: unknown = JSON.parse(
							Buffer.concat(chunks).toString('utf8'),
						);
						if (
							isRecord(parsed) &&
							typeof parsed['projectPath'] === 'string' &&
							typeof parsed['token'] === 'string'
						) {
							resolve({
								projectPath: parsed['projectPath'],
								token: parsed['token'],
							});
							return;
						}
					} catch {
						/* not this instance */
					}
					resolve(undefined);
				});
			},
		);
		request.on('timeout', () => {
			request.destroy();
			resolve(undefined);
		});
		request.on('error', () => {
			resolve(undefined);
		});
	});

const pathsMatch = async (left: string, right: string): Promise<boolean> => {
	try {
		const [a, b] = await Promise.all([
			fs.realpath(left),
			fs.realpath(right),
		]);
		return a === b;
	} catch {
		return path.resolve(left) === path.resolve(right);
	}
};

/**
 * Drop a file whose pid is dead, or whose live process answers a different
 * token or a different project path. Pid reuse must not adopt a stranger.
 */
const keepRecord = async (record: InstanceRecord): Promise<boolean> => {
	if (!pidIsAlive(record.pid)) {
		return false;
	}

	const identity = await readIdentity(record.port);
	if (identity === undefined || identity.token !== record.token) {
		return false;
	}

	return pathsMatch(identity.projectPath, record.projectPath);
};

const readRecordFile = async (
	filePath: string,
): Promise<InstanceRecord | undefined> => {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
		return parseInstanceRecord(parsed);
	} catch {
		return undefined;
	}
};

/** Live instances for this folder. Stale files are deleted. */
export const readLiveInstances = async (
	projectDir: string,
): Promise<readonly InstanceRecord[]> => {
	const directory = instancesDir(projectDir);
	let names: string[];

	try {
		names = await fs.readdir(directory);
	} catch (error: unknown) {
		const code =
			typeof error === 'object' &&
			error !== null &&
			'code' in error &&
			typeof error.code === 'string'
				? error.code
				: undefined;
		if (code === 'ENOENT') {
			return [];
		}
		throw error;
	}

	const live: InstanceRecord[] = [];

	for (const name of names) {
		if (!name.endsWith('.json')) {
			continue;
		}

		const filePath = path.join(directory, name);
		const record = await readRecordFile(filePath);

		if (record === undefined || !(await keepRecord(record))) {
			await fs.unlink(filePath).catch(() => undefined);
			continue;
		}

		live.push(record);
	}

	return live;
};

export const rememberOpenWorkflow = async (
	projectDir: string,
	instanceId: string | undefined,
	workflowId: string,
): Promise<void> => {
	if (instanceId === undefined) {
		return;
	}

	const record = await readRecordFile(
		instanceFilePath(projectDir, instanceId),
	);
	if (record === undefined) {
		return;
	}

	await writeInstanceFile({ ...record, workflowId });
};
