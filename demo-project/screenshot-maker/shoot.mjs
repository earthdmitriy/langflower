/**
 * Load each saved workflow session, press Arrange, press Fit to nodes,
 * and write one canvas screenshot. Does not start or resume a run.
 *
 * Uses the global `langflower` from `npm run install-local`.
 *
 *   npm run make-screenshots
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { filter, firstValueFrom, timeout } from 'rxjs';
import { chromium } from 'playwright';
import { createClient } from '../../packages/websocket-bridge/dist/create-client.js';
import { langflowerWsConfig } from '../../packages/shared/dist/langflower-bus-config.js';

const chromiumReady = () => {
	try {
		return existsSync(chromium.executablePath());
	} catch {
		return false;
	}
};

/**
 * Use a browser cache that actually contains this Playwright build.
 * Otherwise download Chromium into the default cache.
 */
const ensureChromium = () => {
	if (chromiumReady()) {
		return;
	}
	const chosen = process.env.PLAYWRIGHT_BROWSERS_PATH;
	delete process.env.PLAYWRIGHT_BROWSERS_PATH;
	if (chromiumReady()) {
		return;
	}
	const cache = path.join(os.tmpdir(), 'cursor-sandbox-cache');
	let names = [];
	try {
		names = readdirSync(cache);
	} catch {
		names = [];
	}
	for (const name of names) {
		process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(
			cache,
			name,
			'playwright',
		);
		if (chromiumReady()) {
			return;
		}
	}
	if (typeof chosen === 'string' && chosen.length > 0) {
		process.env.PLAYWRIGHT_BROWSERS_PATH = chosen;
	} else {
		delete process.env.PLAYWRIGHT_BROWSERS_PATH;
	}
	if (chromiumReady()) {
		return;
	}
	const cli = path.join(root, 'node_modules', 'playwright', 'cli.js');
	console.log('Installing Playwright Chromium...');
	const installed = spawnSync(
		process.execPath,
		[cli, 'install', 'chromium'],
		{
			cwd: root,
			stdio: 'inherit',
		},
	);
	if (installed.status !== 0 || !chromiumReady()) {
		throw new Error(
			'Playwright Chromium is not installed. Run npx playwright install chromium in demo-project.',
		);
	}
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shotsDir = path.join(root, 'screenshot-maker', 'shots');
const instancesDir = path.join(root, '.langflower', 'instances');

const workflowIds = [
	'starter',
	'red-team',
	'capabilities',
	'checks',
	'fan-out',
	'permissions',
	'coding-workflow',
	'inspect',
	'langflower-dev',
];

const waitFor = async (step, source, predicate, ms) => {
	try {
		return await firstValueFrom(
			source.pipe(filter(predicate), timeout(ms)),
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`${step}: ${message}`);
	}
};

const readInstances = async () => {
	const names = await readdir(instancesDir).catch(() => []);
	const files = await Promise.all(
		names
			.filter((name) => name.endsWith('.json'))
			.map(async (name) => {
				const body = await readFile(
					path.join(instancesDir, name),
					'utf8',
				);
				return JSON.parse(body);
			}),
	);
	return files;
};

const latestSessionOnDisk = async (workflowId) => {
	const dir = path.join(root, '.langflower', 'sessions', workflowId);
	const names = await readdir(dir).catch(() => []);
	const files = names.filter(
		(name) => name.endsWith('.json') && !name.endsWith('.feed.jsonl'),
	);
	const rows = await Promise.all(
		files.map(async (name) => {
			const body = JSON.parse(
				await readFile(path.join(dir, name), 'utf8'),
			);
			return {
				sessionId: body.sessionId,
				label: body.label,
				updatedAt: body.updatedAt,
			};
		}),
	);
	rows.sort((left, right) =>
		String(right.updatedAt).localeCompare(String(left.updatedAt)),
	);
	return rows[0];
};

const workflowTitle = async (workflowId) => {
	const file = path.join(
		root,
		'.langflower',
		'workflows',
		`${workflowId}.json`,
	);
	const body = JSON.parse(await readFile(file, 'utf8'));
	return typeof body.metadata?.name === 'string'
		? body.metadata.name
		: workflowId;
};

const startInstance = async () => {
	const before = new Set((await readInstances()).map((row) => row.id));
	const child = spawn('langflower', ['start', '.', '--new-instance'], {
		cwd: root,
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true,
		shell: true,
	});
	child.stdout?.on('data', (chunk) => {
		process.stdout.write(chunk);
	});
	child.stderr?.on('data', (chunk) => {
		process.stderr.write(chunk);
	});

	const started = Date.now();
	while (Date.now() - started < 40_000) {
		const rows = await readInstances();
		const created = rows.find((row) => !before.has(row.id));
		if (created !== undefined) {
			return { child, instance: created };
		}
		await delay(200);
	}

	child.kill();
	throw new Error('The shot instance did not write an instance file.');
};

const stopInstance = async (child, instance) => {
	child.kill();
	if (typeof instance?.pid === 'number') {
		spawn('taskkill', ['/F', '/T', '/PID', String(instance.pid)], {
			windowsHide: true,
			shell: true,
		});
	}
	if (typeof instance?.id === 'string') {
		await rm(path.join(instancesDir, `${instance.id}.json`), {
			force: true,
		});
	}
};

const connect = async (port) => {
	const client = createClient(langflowerWsConfig, {
		url: `ws://127.0.0.1:${String(port)}/ws`,
	});
	await waitFor(
		'connect',
		client.status$,
		(status) => status === 'connected',
		15_000,
	);
	await waitFor(
		'workflow list',
		client['workflow.list.snapshot'],
		(snapshot) => Array.isArray(snapshot?.workflows),
		30_000,
	);
	return client;
};

const loadSession = async (client, workflowId, session) => {
	const loaded = waitFor(
		`${workflowId} load`,
		client['workflow.current.snapshot'],
		(snapshot) => snapshot?.activeWorkflow?.workflowId === workflowId,
		45_000,
	);
	const failed = waitFor(
		`${workflowId} load failed`,
		client['workflow.load.failed'],
		(snapshot) => snapshot?.workflowId === workflowId,
		45_000,
	);
	const selected = waitFor(
		`${workflowId} select`,
		client['workflowSession.current.snapshot'],
		(snapshot) => snapshot?.sessionId === session.sessionId,
		45_000,
	);
	void loaded.catch(() => undefined);
	void failed.catch(() => undefined);
	void selected.catch(() => undefined);
	client['workflow.load.requested'].next({ workflowId });
	const loadResult = await Promise.race([
		loaded.then((snapshot) => ({ ok: true, snapshot })),
		failed.then((snapshot) => ({ ok: false, snapshot })),
	]);
	if (!loadResult.ok) {
		throw new Error(
			`${workflowId} load failed: ${loadResult.snapshot?.message ?? 'unknown'}`,
		);
	}

	const bound = await Promise.race([
		selected.then(() => true),
		delay(1_000).then(() => false),
	]);
	if (!bound) {
		client['workflowSession.select.requested'].next({
			sessionId: session.sessionId,
		});
		await selected;
	}
};

const shootOne = async (page, client, workflowId) => {
	const session = await latestSessionOnDisk(workflowId);
	if (session === undefined) {
		throw new Error(`No saved session for ${workflowId}.`);
	}
	const title = await workflowTitle(workflowId);
	console.log(`loading ${workflowId} (${session.label})`);
	await loadSession(client, workflowId, session);
	await page.getByText(title, { exact: true }).first().waitFor({
		timeout: 20_000,
	});

	const arrange = page.locator('button[aria-label="Arrange nodes"]');
	await arrange.waitFor({ state: 'visible', timeout: 20_000 });
	const arranged = waitFor(
		`${workflowId} arrange`,
		client['editor.updateNodes'],
		() => true,
		20_000,
	);
	void arranged.catch(() => undefined);
	client['editor.arrange.requested'].next({});
	await arrange.click();
	await arranged;

	await page.locator('button[aria-label="Fit to nodes"]').click();
	await delay(700);
	const file = path.join(shotsDir, `${workflowId}.png`);
	await page.screenshot({ path: file, fullPage: false });
	console.log(`${workflowId} ${session.label} ${file}`);
};

const main = async () => {
	ensureChromium();
	const { child, instance } = await startInstance();
	let client;
	let browser;
	try {
		console.log(`instance ${instance.id} port ${instance.port}`);
		client = await connect(instance.port);
		client.errors$.subscribe((error) => {
			console.error(`bus ${error.code}: ${error.message}`);
		});
		browser = await chromium.launch({ headless: true });
		const page = await browser.newPage({
			viewport: { width: 1600, height: 1000 },
		});
		await page.goto(`http://127.0.0.1:${String(instance.port)}/`, {
			waitUntil: 'domcontentloaded',
		});
		await page
			.locator('button[aria-label="Fit to nodes"]')
			.waitFor({ state: 'visible', timeout: 30_000 });

		for (const workflowId of workflowIds) {
			await shootOne(page, client, workflowId);
		}
	} finally {
		await browser?.close();
		client?.close();
		await stopInstance(child, instance);
	}
};

main().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
