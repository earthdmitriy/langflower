import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
	parseInstanceRecord,
	readLiveInstances,
	writeInstanceFile,
	type InstanceRecord,
} from './instance-files.js';

const dirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
				}),
		),
	);
	await Promise.all(
		dirs
			.splice(0)
			.map((dir) => fs.rm(dir, { recursive: true, force: true })),
	);
});

const tempProject = async (): Promise<string> => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-instance-'));
	dirs.push(dir);
	return fs.realpath(dir);
};

const listen = (
	handler: http.RequestListener,
): Promise<{ readonly server: http.Server; readonly port: number }> =>
	new Promise((resolve) => {
		const server = http.createServer(handler);
		servers.push(server);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			if (address === null || typeof address === 'string') {
				throw new Error('expected a tcp port');
			}
			resolve({ server, port: address.port });
		});
	});

const record = (
	projectPath: string,
	overrides: Partial<InstanceRecord> = {},
): InstanceRecord => ({
	id: '11111111-1111-4111-8111-111111111111',
	pid: process.pid,
	port: 1,
	token: 'token-a',
	startedAt: '2026-12-12T00:00:00.000Z',
	projectPath,
	openedBrowser: false,
	...overrides,
});

describe('parseInstanceRecord', () => {
	it('rejects a record without a uuid id', () => {
		expect(parseInstanceRecord({ id: '../x' })).toBeUndefined();
	});
});

describe('readLiveInstances', () => {
	it('keeps a file whose process answers the same token and path', async () => {
		const projectPath = await tempProject();
		const { port } = await listen((_request, response) => {
			response.setHeader('content-type', 'application/json');
			response.end(JSON.stringify({ projectPath, token: 'token-a' }));
		});
		await writeInstanceFile(record(projectPath, { port }));

		const live = await readLiveInstances(projectPath);

		expect(live.map((item) => item.id)).toEqual([
			'11111111-1111-4111-8111-111111111111',
		]);
	});

	it('deletes a file when the live process answers a different token', async () => {
		const projectPath = await tempProject();
		const { port } = await listen((_request, response) => {
			response.setHeader('content-type', 'application/json');
			response.end(JSON.stringify({ projectPath, token: 'other' }));
		});
		await writeInstanceFile(record(projectPath, { port }));

		const live = await readLiveInstances(projectPath);

		expect(live).toEqual([]);
		await expect(
			fs.access(
				path.join(
					projectPath,
					'.langflower',
					'instances',
					'11111111-1111-4111-8111-111111111111.json',
				),
			),
		).rejects.toThrow();
	});

	it('deletes a file whose pid is not running', async () => {
		const projectPath = await tempProject();
		await writeInstanceFile(
			record(projectPath, { pid: 2_147_483_646, port: 9 }),
		);

		const live = await readLiveInstances(projectPath);

		expect(live).toEqual([]);
	});
});
