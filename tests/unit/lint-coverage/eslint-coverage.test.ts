import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

/**
 * Guards BUG-2026-12-05: ESLint config listed packages by hand and silently
 * skipped every package added later. Every workspace under `packages/` must
 * get typed rules for source and a parsable config for tests; generated
 * output must stay ignored.
 */

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../..',
);

/** Read from disk, not from a curated list, so a new package is covered. */
const workspaces = readdirSync(path.join(ROOT, 'packages')).filter((name) =>
	existsSync(path.join(ROOT, 'packages', name, 'package.json')),
);

const TYPED_RULE = '@typescript-eslint/no-unsafe-call';
const UNUSED_RULE = '@typescript-eslint/no-unused-vars';

const GENERATED = [
	'ui-dist/main.js',
	'.local-install/langflower/index.js',
	'.tools/rust/x.js',
	'.langflower/.cache/nodes/x.mjs',
	'packages/runtime/dist/x.js',
];

type FileConfig = {
	readonly rules?: Readonly<Record<string, unknown>>;
	readonly languageOptions?: {
		readonly parserOptions?: { readonly projectService?: unknown };
	};
};

/** The normalized severity: ESLint stores `[2, …]` for "error". */
const severity = (config: FileConfig, rule: string): unknown => {
	const value = config.rules?.[rule];
	return Array.isArray(value) ? value[0] : value;
};

const eslint = new ESLint({ cwd: ROOT });

const configFor = async (relPath: string): Promise<FileConfig> =>
	(await eslint.calculateConfigForFile(
		path.join(ROOT, relPath),
	)) as FileConfig;

describe('ESLint coverage', () => {
	it('finds the workspaces', () => {
		expect(workspaces).toContain('runtime');
		expect(workspaces.length).toBeGreaterThan(5);
	});

	it.each(workspaces)('%s: source gets typed rules', async (name) => {
		const file = `packages/${name}/src/__lint_probe__.ts`;

		expect(await eslint.isPathIgnored(path.join(ROOT, file))).toBe(false);
		const config = await configFor(file);
		expect(severity(config, TYPED_RULE)).toBe(2);
		expect(config.languageOptions?.parserOptions?.projectService).toBe(
			true,
		);
	});

	/** UI tests sit in a tsconfig (`tsconfig.vitest.json`), so they keep types. */
	it.each(workspaces)(
		'%s: tests are linted (typed only in ui)',
		async (name) => {
			const file = `packages/${name}/src/__lint_probe__.test.ts`;

			expect(await eslint.isPathIgnored(path.join(ROOT, file))).toBe(
				false,
			);
			const config = await configFor(file);
			expect(severity(config, UNUSED_RULE)).toBe(2);
			expect(config.languageOptions?.parserOptions?.projectService).toBe(
				name === 'ui',
			);
		},
	);

	it.each(GENERATED)('ignores generated output: %s', async (file) => {
		expect(await eslint.isPathIgnored(path.join(ROOT, file))).toBe(true);
	});
});
