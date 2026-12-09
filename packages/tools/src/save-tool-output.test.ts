import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveToolOutput } from './save-tool-output.js';

describe('saveToolOutput', () => {
	let projectDir: string;

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(
			path.join(os.tmpdir(), 'lf-tool-output-'),
		);
	});

	afterEach(async () => {
		await fs.rm(projectDir, { recursive: true, force: true });
	});

	it('writes the text under .langflower/temp named by tool and time', async () => {
		const at = new Date('2026-12-09T10:04:05.123Z');
		const saved = await saveToolOutput({
			projectDir,
			toolName: 'bash',
			text: 'full output',
			at,
		});

		expect(saved).toEqual({
			ok: true,
			path: '.langflower/temp/bash_2026-12-09T10-04-05-123.txt',
		});
		const text = await fs.readFile(
			path.join(
				projectDir,
				'.langflower/temp/bash_2026-12-09T10-04-05-123.txt',
			),
			'utf8',
		);
		expect(text).toBe('full output');
	});

	it('keeps both outputs when one tool saves twice in the same millisecond', async () => {
		const at = new Date('2026-12-09T10:04:05.123Z');
		const first = await saveToolOutput({
			projectDir,
			toolName: 'my tool/x',
			text: 'a',
			at,
		});
		const second = await saveToolOutput({
			projectDir,
			toolName: 'my tool/x',
			text: 'b',
			at,
		});

		expect(first).toEqual({
			ok: true,
			path: '.langflower/temp/my_tool_x_2026-12-09T10-04-05-123.txt',
		});
		expect(second).toEqual({
			ok: true,
			path: '.langflower/temp/my_tool_x_2026-12-09T10-04-05-123-2.txt',
		});
	});
});
