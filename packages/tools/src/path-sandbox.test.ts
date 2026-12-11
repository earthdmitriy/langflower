import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	resolveFenceRoot,
	resolveProjectPath,
	resolveWritablePath,
	toHarnessDisplayPath,
} from './path-sandbox.js';

describe('path-sandbox allowedRoots', () => {
	let projectRoot: string;
	let vaultRoot: string;

	beforeEach(async () => {
		projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-proj-'));
		vaultRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-vault-'));
		await fs.writeFile(path.join(vaultRoot, 'note.md'), '# hi', 'utf8');
	});

	afterEach(async () => {
		await fs.rm(projectRoot, { recursive: true, force: true });
		await fs.rm(vaultRoot, { recursive: true, force: true });
	});

	it('rejects escape when allowedRoots is empty', () => {
		expect(() =>
			resolveProjectPath(projectRoot, path.join(vaultRoot, 'note.md')),
		).toThrow(/escapes project root/);
	});

	it('allows absolute paths under harness.allowedRoots', () => {
		const absolute = path.join(vaultRoot, 'note.md');
		const resolved = resolveProjectPath(projectRoot, absolute, {
			allowedRoots: [vaultRoot],
		});
		expect(resolved).toBe(path.resolve(absolute));
		expect(resolveFenceRoot(projectRoot, resolved, [vaultRoot])).toBe(
			path.resolve(vaultRoot),
		);
		expect(toHarnessDisplayPath(projectRoot, resolved, [vaultRoot])).toBe(
			absolute.split(path.sep).join('/'),
		);
	});

	it('still resolves project-relative paths', async () => {
		await fs.writeFile(path.join(projectRoot, 'in.md'), 'x', 'utf8');
		const resolved = resolveProjectPath(projectRoot, 'in.md', {
			allowedRoots: [vaultRoot],
		});
		expect(resolved).toBe(path.join(projectRoot, 'in.md'));
		expect(toHarnessDisplayPath(projectRoot, resolved, [vaultRoot])).toBe(
			'in.md',
		);
	});

	it('applies deny patterns inside an allowed vault', () => {
		expect(() =>
			resolveProjectPath(
				projectRoot,
				path.join(vaultRoot, '.git', 'config'),
				{ allowedRoots: [vaultRoot] },
			),
		).toThrow(/denied by sandbox/);
	});
});

describe('resolveWritablePath (ADR-048)', () => {
	const root = path.resolve('project');
	const write = (userPath: string, hasLangflowerTools = false): string =>
		resolveWritablePath(root, userPath, { hasLangflowerTools });

	it.each([
		'.langflower/workflows/starter.json',
		'.langflower/langflower.jsonc',
		'.langflower/schemas/workflow.schema.json',
		'.langflower/sessions/starter/a.json',
		'.langflower',
		'.LANGFLOWER/Workflows/x.json',
	])('never lets file tools change %s', (userPath) => {
		expect(() => write(userPath, true)).toThrow(/Path is protected/);
	});

	it('names edit_workflow when a workflow file is refused', () => {
		expect(() => write('.langflower/workflows/new.json', true)).toThrow(
			/edit_workflow/,
		);
	});

	it.each([
		'.langflower/nodes/my-nodes/tool.ts',
		'.langflower/skills/x/SKILL.md',
	])('does not treat %s as a Langflower Tools privilege', (userPath) => {
		expect(write(userPath, false)).toBe(path.resolve(root, userPath));
		expect(write(userPath, true)).toBe(path.resolve(root, userPath));
	});

	it.each([
		'src/todo.js',
		'.langflower/memory/notes.md',
		'.langflower/temp/out.txt',
		'.langflowerish/x.txt',
	])('leaves %s writable', (userPath) => {
		expect(write(userPath)).toBe(path.resolve(root, userPath));
	});

	it('still applies the read fence', () => {
		expect(() => write('.langflower/secrets/key', true)).toThrow(
			/denied by sandbox policy/,
		);
	});
});
