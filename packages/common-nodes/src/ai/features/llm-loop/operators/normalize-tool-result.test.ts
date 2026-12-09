import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeToolResult } from './normalize-tool-result.js';

describe('normalizeToolResult', () => {
	let projectDir: string;

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lf-normalize-'));
	});

	afterEach(async () => {
		await fs.rm(projectDir, { recursive: true, force: true });
	});

	it('passes a result within the limit as is', async () => {
		expect(
			await normalizeToolResult({
				text: 'short',
				maxChars: 10,
				toolName: 'read',
				projectDir,
			}),
		).toBe('short');
	});

	it('trims a long result and points to the saved full text', async () => {
		const text = 'x'.repeat(30);
		const trimmed = await normalizeToolResult({
			text,
			maxChars: 10,
			toolName: 'read',
			projectDir,
		});

		const match =
			/^x{10}\n\n\(output has been trimmed to 10 characters, find the full response in (\.langflower\/temp\/read_[\d-]+T[\d-]+\.txt)\)$/.exec(
				trimmed,
			);
		expect(match).not.toBeNull();
		expect(
			await fs.readFile(
				path.join(projectDir, String(match?.[1])),
				'utf8',
			),
		).toBe(text);
	});

	it('says how much was cut when the project is unknown', async () => {
		expect(
			await normalizeToolResult({
				text: 'x'.repeat(30),
				maxChars: 10,
				toolName: 'read',
			}),
		).toBe(
			`${'x'.repeat(10)}\n\n[tool result truncated: 20 characters omitted]`,
		);
	});
});
