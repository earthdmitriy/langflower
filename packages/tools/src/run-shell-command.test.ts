import { describe, expect, it } from 'vitest';
import { runShellCommand } from './run-shell-command.js';

const node = (script: string): string =>
	`node -e "${script.replaceAll('"', '\\"')}"`;

// Each case spawns a real shell and Node; under a full parallel suite on
// Windows that alone can take longer than the 5 s default.
describe('runShellCommand', { timeout: 30_000 }, () => {
	it('resolves the exit code, stdout and stderr, and streams each chunk', async () => {
		const chunks: string[] = [];
		const result = await runShellCommand(
			node(
				"process.stdout.write('out'); process.stderr.write('err'); process.exit(3)",
			),
			{ cwd: process.cwd(), onOutput: (text) => chunks.push(text) },
		);

		expect(result).toEqual({ exitCode: 3, stdout: 'out', stderr: 'err' });
		expect([...chunks].sort()).toEqual(['err', 'out']);
	});

	it('chains commands with && and stops at the first failure', async () => {
		const result = await runShellCommand(
			`${node("console.log('one')")} && ${node('process.exit(1)')} && ${node("console.log('three')")}`,
			{ cwd: process.cwd() },
		);

		expect(result.exitCode).toBe(1);
		expect(result.stdout.trim()).toBe('one');
	});

	it('caps the captured output', async () => {
		const result = await runShellCommand(
			node("process.stdout.write('x'.repeat(50))"),
			{ cwd: process.cwd(), maxOutputChars: 10 },
		);

		expect(result.stdout).toBe('x'.repeat(10));
	});

	it('abort kills the command and rejects', async () => {
		const controller = new AbortController();
		const run = runShellCommand(node('setTimeout(() => {}, 60000)'), {
			cwd: process.cwd(),
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(new Error('stopped')), 200);

		await expect(run).rejects.toThrow('stopped');
	});
});
