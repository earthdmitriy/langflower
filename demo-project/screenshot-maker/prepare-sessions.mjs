/**
 * Run each shot workflow until it finishes or stops on a user turn.
 * Exit 0 is finished. Exit 2 is needs-input (a review gate or ask_user).
 * The session stays on disk. shoot.mjs loads it later and does not run again.
 *
 *   node screenshot-maker/prepare-sessions.mjs
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
);
const cli = path.join(root, '..', 'packages', 'cli', 'bin', 'langflower.js');

/** Chat-entry text. Workflows without a chat input ignore it and start. */
const runs = [
	['starter', 'Write a custom node'],
	['red-team', 'Draft a short plan to add a dark-mode toggle.'],
	['capabilities', 'List the tools you can use, then call one.'],
	['checks', 'Add a /health JSON endpoint.'],
	['fan-out', 'Should this project add a public HTTP API?'],
	['permissions', 'Read and implement spec.md'],
	['coding-workflow', 'Read and implement spec.md'],
	['inspect', 'Begin.'],
	['langflower-dev', 'Begin. Show your first step.'],
];

const runOne = (workflowId, input) =>
	new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[
				cli,
				'run',
				workflowId,
				'--input',
				input,
				'--timeout',
				'900',
				'--json',
			],
			{ cwd: root, stdio: 'inherit', windowsHide: true },
		);
		child.on('exit', (code) => {
			resolve(code ?? 1);
		});
	});

for (const [workflowId, input] of runs) {
	const code = await runOne(workflowId, input);
	if (code !== 0 && code !== 2) {
		throw new Error(`${workflowId} exited ${String(code)}.`);
	}
	console.log(`${workflowId} saved (exit ${String(code)}).`);
}
