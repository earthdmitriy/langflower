import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { stripCommandOutput } from './strip-command-output.ts';

const execFileAsync = promisify(execFile);

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

export const TEST_TIMEOUT_MS = 180_000;

const BUILD_TIMEOUT_MS = 600_000;

const DEFAULT_TIMEOUT_MS = 120_000;

export type NpmScriptName =
	| 'build'
	| 'typecheck'
	| 'format'
	| 'format:check'
	| 'lint'
	| 'lint:fix'
	| 'test'
	| 'test:details'
	| 'test:unit'
	| 'test:integration'
	| 'verify'
	| 'verify:quick'
	| 'check:exports'
	| 'check:exports:fix'
	| 'check:dead-code'
	| 'check:dead-code:json'
	| 'clean-orphans'
	| 'docs-sync';

export type NpmScriptTool = {
	readonly script: NpmScriptName;
	readonly toolId: string;
	readonly timeoutMs: number;
	readonly description: string;
};

export const NPM_SCRIPT_TOOLS: readonly NpmScriptTool[] = [
	{
		script: 'build',
		toolId: 'npm_build',
		timeoutMs: BUILD_TIMEOUT_MS,
		description:
			'Runs `npm run build` (full ordered package build). Does not start the dev server.',
	},
	{
		script: 'typecheck',
		toolId: 'npm_typecheck',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run typecheck` across workspaces.',
	},
	{
		script: 'format',
		toolId: 'npm_format',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description:
			'Runs `npm run format`. Rewrites files in the project with Prettier.',
	},
	{
		script: 'format:check',
		toolId: 'npm_format_check',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run format:check` (no writes).',
	},
	{
		script: 'lint',
		toolId: 'npm_lint',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run lint` (ESLint, no writes).',
	},
	{
		script: 'lint:fix',
		toolId: 'npm_lint_fix',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run lint:fix`. Rewrites files in the project.',
	},
	{
		script: 'test',
		toolId: 'npm_test',
		timeoutMs: TEST_TIMEOUT_MS,
		description:
			'Runs `npm run test` (unit and integration). Returns failed tests only.',
	},
	{
		script: 'test:details',
		toolId: 'npm_test_details',
		timeoutMs: TEST_TIMEOUT_MS,
		description:
			'Runs `npm run test:details`. Agent text is still failed tests only.',
	},
	{
		script: 'test:unit',
		toolId: 'npm_test_unit',
		timeoutMs: TEST_TIMEOUT_MS,
		description: 'Runs `npm run test:unit`.',
	},
	{
		script: 'test:integration',
		toolId: 'npm_test_integration',
		timeoutMs: TEST_TIMEOUT_MS,
		description: 'Runs `npm run test:integration`.',
	},
	{
		script: 'verify',
		toolId: 'npm_verify',
		timeoutMs: BUILD_TIMEOUT_MS,
		description:
			'Runs `npm run verify` (build + unit + integration). Slow.',
	},
	{
		script: 'verify:quick',
		toolId: 'npm_verify_quick',
		timeoutMs: BUILD_TIMEOUT_MS,
		description:
			'Runs `npm run verify:quick` (build + unit). Not a full close-out gate.',
	},
	{
		script: 'check:exports',
		toolId: 'npm_check_exports',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run check:exports` (orphan export scan).',
	},
	{
		script: 'check:exports:fix',
		toolId: 'npm_check_exports_fix',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description:
			'Runs `npm run check:exports:fix`. May rewrite export files.',
	},
	{
		script: 'check:dead-code',
		toolId: 'npm_check_dead_code',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run check:dead-code` (knip).',
	},
	{
		script: 'check:dead-code:json',
		toolId: 'npm_check_dead_code_json',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run check:dead-code:json`.',
	},
	{
		script: 'clean-orphans',
		toolId: 'npm_clean_orphans',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description: 'Runs `npm run clean-orphans` (orphan export cleanup).',
	},
	{
		script: 'docs-sync',
		toolId: 'npm_docs_sync',
		timeoutMs: DEFAULT_TIMEOUT_MS,
		description:
			'Runs `npm run docs-sync` (skeleton skill copies to demo-project and .langflower).',
	},
];

const SCRIPT_BY_NAME: Readonly<Record<NpmScriptName, NpmScriptTool>> =
	Object.fromEntries(
		NPM_SCRIPT_TOOLS.map((tool) => [tool.script, tool]),
	) as Record<NpmScriptName, NpmScriptTool>;

export const isAllowedScript = (script: string): script is NpmScriptName =>
	Object.hasOwn(SCRIPT_BY_NAME, script);

export type TargetedSuite = 'unit' | 'integration' | 'all';

export const parseTargetedSuite = (value: unknown): TargetedSuite => {
	if (value === 'integration' || value === 'all' || value === 'unit') {
		return value;
	}

	return 'unit';
};

export const parsePathList = (value: unknown): readonly string[] => {
	if (Array.isArray(value)) {
		return value
			.filter(
				(item): item is string =>
					typeof item === 'string' && item.trim().length > 0,
			)
			.map((item) => item.trim());
	}

	if (typeof value === 'string' && value.trim().length > 0) {
		return [value.trim()];
	}

	return [];
};

export const buildTargetedTestArgv = (
	suite: TargetedSuite,
	relativePaths: readonly string[],
): readonly string[] => {
	const flags =
		suite === 'unit'
			? (['--unit'] as const)
			: suite === 'integration'
				? (['--integration'] as const)
				: ([] as const);
	return [...flags, '--', ...relativePaths];
};

const toPosix = (value: string): string => value.replaceAll('\\', '/');

/**
 * Resolve `relativeOrEmpty` under `projectDir`. Rejects escapes.
 */
export const resolveUnderProject = (
	projectDir: string,
	relativeOrEmpty: string,
): string => {
	const root = path.resolve(projectDir);
	const trimmed = relativeOrEmpty.trim();
	const resolved =
		trimmed.length === 0
			? root
			: path.isAbsolute(trimmed)
				? path.resolve(trimmed)
				: path.resolve(root, trimmed);
	const rel = path.relative(root, resolved);
	if (rel.startsWith('..') || path.isAbsolute(rel)) {
		throw new Error(`Path escapes projectDir: ${trimmed}`);
	}

	return resolved;
};

const toProjectRelative = (projectDir: string, resolved: string): string => {
	const rel = path.relative(path.resolve(projectDir), resolved);
	return toPosix(rel.length > 0 ? rel : '.');
};

const appendCaptured = (current: string, chunk: Buffer | string): string => {
	const next = current + String(chunk);
	if (next.length <= MAX_CAPTURE_BYTES) {
		return next;
	}

	return next.slice(-MAX_CAPTURE_BYTES);
};

/**
 * A package script that is only a bash wrapper around a Node entrypoint, e.g.
 * `"typecheck": "bash build/typecheck-all.sh"`. The wrapper does nothing but
 * `exec node build/typecheck-all.mjs`, so running the `.mjs` is equivalent.
 */
const BASH_WRAPPER = /^bash\s+(\S+\.sh)\s*$/;

type ResolvedCommand =
	| { readonly kind: 'shell'; readonly line: string }
	| {
			readonly kind: 'exec';
			readonly file: string;
			readonly args: readonly string[];
	  };

/**
 * Read `scripts[script]` from the project manifest. Returns null when the
 * manifest is missing/unreadable/unparseable, or the script is not declared.
 */
const readScriptCommand = (
	projectDir: string,
	script: NpmScriptName,
): string | null => {
	try {
		const raw = readFileSync(path.join(projectDir, 'package.json'), 'utf8');
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== 'object' || parsed === null) {
			return null;
		}

		const scripts = (parsed as { readonly scripts?: unknown }).scripts;
		if (typeof scripts !== 'object' || scripts === null) {
			return null;
		}

		const command = (scripts as Record<string, unknown>)[script];
		return typeof command === 'string' ? command : null;
	} catch {
		return null;
	}
};

/**
 * Resolve a bash-wrapped script to its Node entrypoint sibling.
 *
 * Windows resolves the literal name `bash` through PATH, where
 * `C:\Windows\System32\bash.exe` (the WSL launcher stub) shadows a real
 * shell. When WSL has no usable distro that stub fails before any script
 * runs (`MountDisk/HCS/ERROR_PATH_NOT_FOUND`), so `npm run typecheck` dies
 * with no compiler output at all. The repo ships a Node entrypoint next to
 * every bash wrapper, so we call that directly and never need a shell.
 */
const resolveNodeEntry = (
	projectDir: string,
	script: NpmScriptName,
): ResolvedCommand | null => {
	const command = readScriptCommand(projectDir, script);
	if (command === null) {
		return null;
	}

	const match = BASH_WRAPPER.exec(command.trim());
	if (match === null) {
		return null;
	}

	const shRelative = match[1] ?? '';
	const mjsRelative = shRelative.replace(/\.sh$/, '.mjs');
	if (mjsRelative === shRelative) {
		return null;
	}

	const root = path.resolve(projectDir);
	const mjsAbsolute = path.resolve(root, mjsRelative);
	const relative = path.relative(root, mjsAbsolute);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		return null;
	}

	if (!existsSync(mjsAbsolute)) {
		return null;
	}

	return { kind: 'exec', file: process.execPath, args: [mjsAbsolute] };
};

const resolveCommand = (
	script: NpmScriptName,
	projectDir: string,
): ResolvedCommand =>
	resolveNodeEntry(projectDir, script) ?? {
		kind: 'shell',
		line: `npm run ${script}`,
	};

type CaptureResult = {
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	readonly stdout: string;
	readonly stderr: string;
};

const runNpmSpawn = (
	script: NpmScriptName,
	projectDir: string,
	timeoutMs: number,
	onOutput?: (text: string) => void,
): Promise<CaptureResult> =>
	new Promise((resolve) => {
		const command = resolveCommand(script, projectDir);
		const signal = AbortSignal.timeout(timeoutMs);
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		let settled = false;
		const finish = (result: CaptureResult) => {
			if (settled) {
				return;
			}

			settled = true;
			resolve(result);
		};

		const child =
			command.kind === 'exec'
				? spawn(command.file, [...command.args], {
						cwd: projectDir,
						windowsHide: true,
						signal,
					})
				: spawn(command.line, {
						cwd: projectDir,
						shell: true,
						windowsHide: true,
						signal,
					});

		child.stdout?.on('data', (chunk: Buffer | string) => {
			stdout = appendCaptured(stdout, chunk);
			onOutput?.(String(chunk));
		});
		child.stderr?.on('data', (chunk: Buffer | string) => {
			stderr = appendCaptured(stderr, chunk);
			onOutput?.(String(chunk));
		});
		child.on('error', (error: Error) => {
			if (error.name === 'AbortError' || signal.aborted) {
				timedOut = true;
				return;
			}

			finish({
				exitCode: 1,
				timedOut: false,
				stdout,
				stderr:
					stderr.length > 0
						? `${stderr}\n${error.message}`
						: error.message,
			});
		});
		child.on('close', (code) => {
			finish({
				exitCode: timedOut ? null : (code ?? 1),
				timedOut,
				stdout,
				stderr,
			});
		});
	});

const requireProjectDir = (projectDir: string): string => {
	if (projectDir.length === 0) {
		throw new Error('lf-dev-tools requires ctx.projectDir.');
	}

	return projectDir;
};

export type AllowlistedNpmResult = {
	readonly ok: boolean;
	readonly text: string;
};

/** `onOutput` gets the raw output while the script runs (work log progress). */
export const runAllowlistedNpmResult = async (
	script: NpmScriptName,
	projectDir: string,
	onOutput?: (text: string) => void,
): Promise<AllowlistedNpmResult> => {
	const root = requireProjectDir(projectDir);
	const tool = SCRIPT_BY_NAME[script];
	const captured = await runNpmSpawn(script, root, tool.timeoutMs, onOutput);
	const ok = captured.exitCode === 0 && captured.timedOut === false;
	return {
		ok,
		text: stripCommandOutput({
			label: tool.toolId,
			exitCode: captured.exitCode,
			timedOut: captured.timedOut,
			stdout: captured.stdout,
			stderr: captured.stderr,
		}),
	};
};

export const runAllowlistedNpm = async (
	script: NpmScriptName,
	projectDir: string,
): Promise<string> => (await runAllowlistedNpmResult(script, projectDir)).text;

export const runTargetedTests = async (
	args: Readonly<Record<string, unknown>>,
	projectDir: string,
): Promise<string> => {
	const root = requireProjectDir(projectDir);
	const paths = parsePathList(args.paths);
	if (paths.length === 0) {
		return 'failed  run_targeted_tests  paths is required';
	}

	const relatives: string[] = [];
	for (const item of paths) {
		try {
			const resolved = resolveUnderProject(root, item);
			relatives.push(toProjectRelative(root, resolved));
		} catch (error) {
			const message =
				error instanceof Error ? error.message : String(error);
			return `failed  run_targeted_tests  ${message}`;
		}
	}

	const testMjs = path.join(root, 'build', 'test.mjs');
	if (!existsSync(testMjs)) {
		return 'failed  run_targeted_tests  build/test.mjs not found';
	}

	const suite = parseTargetedSuite(args.suite);
	const argv = buildTargetedTestArgv(suite, relatives);

	try {
		const { stdout, stderr } = await execFileAsync(
			process.execPath,
			[testMjs, ...argv],
			{
				cwd: root,
				timeout: TEST_TIMEOUT_MS,
				maxBuffer: MAX_CAPTURE_BYTES,
				windowsHide: true,
			},
		);
		return stripCommandOutput({
			label: 'run_targeted_tests',
			exitCode: 0,
			stdout: String(stdout),
			stderr: String(stderr),
		});
	} catch (error) {
		const err = error as {
			readonly killed?: boolean;
			readonly signal?: string | number | null;
			readonly code?: string | number;
			readonly stdout?: string;
			readonly stderr?: string;
			readonly message?: string;
		};
		const timedOut =
			err.killed === true ||
			err.signal === 'SIGTERM' ||
			err.signal === 'SIGKILL';
		const exitCode =
			typeof err.code === 'number' ? err.code : timedOut ? null : 1;
		return stripCommandOutput({
			label: 'run_targeted_tests',
			exitCode,
			timedOut,
			stdout: String(err.stdout ?? ''),
			stderr: String(err.stderr ?? err.message ?? ''),
		});
	}
};
