import { resolveProjectPath } from '../../path-sandbox.js';
import { runShellCommand } from '../../run-shell-command.js';
import { asString } from '../args.js';
import { fenceOptions } from '../fence.js';
import type { BuiltinTool, HandlerContext } from '../types.js';

const MAX_BASH_OUTPUT = 100_000;

const invoke = async (
	ctx: HandlerContext,
	args: Readonly<Record<string, unknown>>,
): Promise<string> => {
	if (!ctx.bashEnabled) {
		throw new Error(
			'bash is disabled (default-deny). Enable bash on the project harness to run shell commands.',
		);
	}

	const command = asString(args, 'command');

	if (command === undefined || command.trim().length === 0) {
		throw new Error('bash requires string argument «command».');
	}

	const cwdArg = asString(args, 'cwd') ?? '.';
	const cwd = resolveProjectPath(ctx.projectRoot, cwdArg, fenceOptions(ctx));

	const result = await runShellCommand(command, {
		cwd,
		maxOutputChars: MAX_BASH_OUTPUT,
		...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
	});

	return [
		`exit ${result.exitCode ?? 'null'}`,
		result.stdout.length > 0
			? `stdout:\n${result.stdout}`
			: 'stdout: (empty)',
		result.stderr.length > 0
			? `stderr:\n${result.stderr}`
			: 'stderr: (empty)',
	].join('\n');
};

/**
 * `exit 1` for a command that did not exit with 0. Its result is an ordinary
 * one: the agent reads the output, but the command did not succeed.
 */
export const failedBashExit = (result: string): string | undefined => {
	const exit = /^exit \S+/.exec(result)?.[0];
	return exit === 'exit 0' ? undefined : exit;
};

export const bashTool = {
	id: 'bash',
	registration: {
		toolId: 'bash',
		name: 'bash',
		description:
			'Run a shell command in the project root. Disabled unless the harness enables bash (default-deny). Not read-class — no postProcess.',
		inputSchema: {
			type: 'object',
			properties: {
				command: {
					type: 'string',
					description: 'Shell command to run',
				},
				cwd: {
					type: 'string',
					description:
						'Optional subdirectory relative to project root',
				},
			},
			required: ['command'],
			additionalProperties: false,
		},
	},
	invoke,
} as const satisfies BuiltinTool<'bash'>;
