import { writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import open from 'open';
import { DEFAULT_PORT } from '@langflower/shared/constants/defaults.js';
import {
	readLiveInstances,
	removeInstanceFile,
	writeInstanceFile,
	type InstanceRecord,
} from '@langflower/shared/instance-files.js';
import { formatRunSettleLine } from '@langflower/shared/execution/derive-run-settle-outcome.js';
import {
	bootstrapProject,
	hasLangflowerProject,
} from '@langflower/server/bootstrap';
import { createServer } from '@langflower/server/create-server';

const packageRoot = (): string =>
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const resolveUiDistPath = async (): Promise<string> => {
	const root = packageRoot();
	const candidates = [
		path.join(root, 'ui-dist'),
		path.join(root, '../ui/dist/browser'),
	];

	for (const candidate of candidates) {
		try {
			await fs.access(path.join(candidate, 'index.html'));
			return candidate;
		} catch {
			/* try next */
		}
	}

	throw new Error(
		[
			'Langflower UI assets not found. Tried:',
			...candidates.map((candidate) => `  ${candidate}`),
			'From the monorepo: run `npm run build` (or `npm run install-local`).',
		].join('\n'),
	);
};

/** Parse CLI `--port` / `-p` into a listen port (1–65535). */
export const parseListenPort = (raw: string): number => {
	if (!/^\d+$/.test(raw)) {
		throw new Error(
			`Invalid --port "${raw}": expected an integer between 1 and 65535`,
		);
	}
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(
			`Invalid --port "${raw}": expected an integer between 1 and 65535`,
		);
	}
	return port;
};

type StartOpts = {
	readonly dev?: boolean;
	readonly port?: number;
	readonly noOpen?: boolean;
	readonly newInstance?: boolean;
};

export type CommanderStartOpts = {
	readonly dev?: boolean;
	readonly port?: string;
	readonly open?: boolean;
	readonly newInstance?: boolean;
};

/** Map Commander flags (`--no-open` → `open: false`) onto start options. */
export const toStartOpts = (opts: CommanderStartOpts): StartOpts => {
	const port =
		opts.port !== undefined ? parseListenPort(opts.port) : undefined;
	return {
		dev: opts.dev === true,
		noOpen: opts.open === false,
		newInstance: opts.newInstance === true,
		...(port !== undefined ? { port } : {}),
	};
};

/** A plain start must not bind when this folder already has a live instance. */
export const formatAlreadyRunning = (
	instances: readonly InstanceRecord[],
): string =>
	[
		'Langflower is already running for this folder.',
		...instances.map(
			(instance) =>
				`  ${instance.id}  http://127.0.0.1:${String(instance.port)}`,
		),
		'Pass --new-instance to start another.',
	].join('\n');

/** Machine-readable listen fact for the launcher (and other supervisors). */
export const formatReadyLine = (input: {
	readonly url: string;
	readonly port: number;
	readonly projectDir: string;
}): string =>
	`LANGFLOWER_READY ${JSON.stringify({
		url: input.url,
		port: input.port,
		projectDir: input.projectDir,
	})}`;

const startProject = async (
	projectDirArg: string,
	opts: StartOpts,
): Promise<void> => {
	const resolvedDir = path.resolve(projectDirArg);

	// First-run only: existing `.langflower/` is left alone. Operators refresh
	// skeleton templates via Settings → Bootstrap (force seed).
	if (!(await hasLangflowerProject(resolvedDir))) {
		await bootstrapProject(resolvedDir, { mode: 'create' });
	}

	const projectDir = await fs.realpath(resolvedDir);
	const live = await readLiveInstances(projectDir);
	if (live.length > 0 && opts.newInstance !== true) {
		throw new Error(formatAlreadyRunning(live));
	}

	const dev = opts.dev === true;
	const newInstance = opts.newInstance === true;
	const headless = opts.noOpen === true || dev || newInstance;
	const instanceId = randomUUID();
	const token = randomUUID();
	const listenPort = newInstance && opts.port === undefined ? 0 : opts.port;
	// CLI --port overrides project config for this run only (no config write).
	const httpServer = await createServer({
		projectDir,
		...(listenPort !== undefined ? { port: listenPort } : {}),
		...(dev ? {} : { uiDistPath: await resolveUiDistPath() }),
		instance: { id: instanceId, token },
		onRunSettled: (status) => {
			console.log(formatRunSettleLine(status));
		},
	});

	const address = httpServer.address();
	const port =
		address !== null && typeof address === 'object'
			? address.port
			: DEFAULT_PORT;

	await writeInstanceFile({
		id: instanceId,
		pid: process.pid,
		port,
		token,
		startedAt: new Date().toISOString(),
		projectPath: projectDir,
		openedBrowser: !headless,
	});

	const exitAfterForget = (code: number): void => {
		void removeInstanceFile(projectDir, instanceId).finally(() => {
			process.exit(code);
		});
	};
	process.once('SIGINT', () => {
		exitAfterForget(130);
	});
	process.once('SIGTERM', () => {
		exitAfterForget(143);
	});

	if (dev) {
		console.log(`Langflower API running at http://127.0.0.1:${port}`);
		console.log(
			`UI dev server: http://127.0.0.1:4200 (ng serve with proxy)`,
		);
		if (opts.port !== undefined && opts.port !== DEFAULT_PORT) {
			console.warn(
				`Warning: --dev with --port ${String(opts.port)}: ng serve proxy still targets http://127.0.0.1:${String(DEFAULT_PORT)}/ws`,
			);
		}
	} else {
		const url = `http://127.0.0.1:${port}`;
		if (!headless) {
			await open(url);
		}
		console.log(`Langflower running at ${url}`);
		writeSync(
			1,
			`${formatReadyLine({
				url,
				port,
				projectDir,
			})}\n`,
		);
	}

	console.log(`Project: ${projectDir}`);
};

const runStartAction = async (
	projectDir: string,
	opts: CommanderStartOpts,
): Promise<void> => {
	try {
		await startProject(projectDir, toStartOpts(opts));
	} catch (error) {
		const message =
			error instanceof Error
				? error.message
				: 'Failed to start Langflower';
		console.error(message);
		process.exit(1);
	}
};

const PORT_OPTION = [
	'-p, --port <number>',
	'HTTP listen port (overrides .langflower/config.json for this run)',
] as const;

const NO_OPEN_OPTION = [
	'--no-open',
	'Do not open the system browser after listen',
] as const;

const applyStartOptions = (command: Command): Command =>
	command
		.option('--dev', 'Dev mode: API-only server, UI served by ng serve')
		.option(...PORT_OPTION)
		.option(...NO_OPEN_OPTION)
		.option(
			'--new-instance',
			'Start another headless instance beside one that is already running',
		);

/**
 * Wire default `langflower [project-dir]` and alias `langflower start`.
 * Both commands carry the same flags. Positional options keep
 * `langflower start --no-open` on `start`; without that, Commander gives
 * those flags to the root command and `start` keeps the defaults.
 */
export const registerStartCommand = (
	program: Command,
	action: (
		projectDir: string,
		opts: CommanderStartOpts,
	) => void | Promise<void> = runStartAction,
): void => {
	program.enablePositionalOptions();
	applyStartOptions(
		program.argument('[project-dir]', 'Project directory', process.cwd()),
	).action(action);

	applyStartOptions(
		program
			.command('start')
			.description(
				'Start Langflower server and open UI in browser (alias)',
			)
			.argument('[project-dir]', 'Project directory', process.cwd()),
	).action(action);
};
