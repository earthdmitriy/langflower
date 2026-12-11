import path from 'node:path';
import type { Command } from 'commander';
import type {
	runWorkflowCall,
	WorkflowCallInput,
} from '@langflower/server/workflow-call';

type WorkflowCallOutcome = Awaited<ReturnType<typeof runWorkflowCall>>;
type WorkflowCallStatus = WorkflowCallOutcome['status'];

/** Exit code per outcome: what a calling script branches on. */
export const RUN_EXIT_CODES: Readonly<Record<WorkflowCallStatus, number>> = {
	finished: 0,
	failed: 1,
	'needs-input': 2,
	timeout: 3,
	// A node stall. `langflower run` does not set the watchdog, so this is
	// unused there; scripts still see a failure.
	stalled: 1,
	refused: 4,
	// Ctrl-C: the conventional SIGINT code, after the session is flushed.
	stopped: 130,
};

export type RunCommandOptions = {
	readonly project?: string;
	readonly input?: string;
	/** `--session <id>`, or `false` from `--no-session` (one Commander option). */
	readonly session?: string | false;
	readonly reply?: string;
	readonly text?: string;
	readonly allow?: readonly string[];
	readonly timeout?: string;
	readonly json?: boolean;
	readonly verbose?: boolean;
};

type ParsedRun =
	| {
			readonly ok: true;
			readonly input: WorkflowCallInput;
			readonly timeoutMs: number;
	  }
	| { readonly ok: false; readonly message: string };

const DEFAULT_TIMEOUT_S = 1800;

/** Flags → one call input, or why the flags do not make one. */
export const parseRunOptions = (opts: RunCommandOptions): ParsedRun => {
	const timeoutS =
		opts.timeout === undefined ? DEFAULT_TIMEOUT_S : Number(opts.timeout);
	if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
		return {
			ok: false,
			message: `Invalid --timeout "${String(opts.timeout)}": expected seconds > 0`,
		};
	}
	const timeoutMs = timeoutS * 1000;

	const sessionId =
		typeof opts.session === 'string' ? opts.session : undefined;
	if (sessionId !== undefined || opts.reply !== undefined) {
		if (sessionId === undefined || opts.reply === undefined) {
			return {
				ok: false,
				message: '--session and --reply go together.',
			};
		}
		if (opts.input !== undefined) {
			return {
				ok: false,
				message:
					'--input starts a run; a reply continues one. Pass one.',
			};
		}
		const dot = opts.reply.indexOf('.');
		if (dot <= 0 || dot === opts.reply.length - 1) {
			return {
				ok: false,
				message: `Invalid --reply "${opts.reply}": expected <nodeId>.<portId>`,
			};
		}
		return {
			ok: true,
			timeoutMs,
			input: {
				kind: 'reply',
				sessionId,
				nodeId: opts.reply.slice(0, dot),
				portId: opts.reply.slice(dot + 1),
				...(opts.text !== undefined ? { text: opts.text } : {}),
			},
		};
	}

	if (opts.input === undefined || opts.input.trim().length === 0) {
		return {
			ok: false,
			message: 'Pass the task with --input "<text>".',
		};
	}
	return { ok: true, timeoutMs, input: { kind: 'task', text: opts.input } };
};

const describeGates = (outcome: WorkflowCallOutcome): string[] =>
	(outcome.gates ?? []).flatMap((gate) => [
		`Waiting: ${gate.label} (${gate.nodeId})`,
		...(gate.question !== undefined
			? [
					`  ${typeof gate.question === 'string' ? gate.question : JSON.stringify(gate.question)}`,
				]
			: []),
		...gate.replies.map(
			(reply) =>
				`  --reply ${gate.nodeId}.${reply.portId}${reply.kind === 'textarea' ? ' --text "…"' : ''}  (${reply.label ?? reply.title})`,
		),
	]);

/** The stderr settle line and the notes a text-mode caller needs. */
const formatRunReport = (
	workflowId: string,
	outcome: WorkflowCallOutcome,
): string[] => [
	`${workflowId}: ${outcome.status}${outcome.sessionLabel !== undefined ? ` · session ${outcome.sessionLabel} (${String(outcome.sessionId)})` : ''} · ${(outcome.elapsedMs / 1000).toFixed(1)}s`,
	...(outcome.status !== 'finished' ? [outcome.result] : []),
	...describeGates(outcome),
	...(outcome.asks ?? []).map(
		(ask) => `ask_user answered for the agent: ${ask}`,
	),
	...(outcome.denied ?? []).map(
		(denial) =>
			`Denied ${denial.toolId} (${denial.summary}); allow it with --allow ${denial.toolId}`,
	),
];

const runWorkflowAction = async (
	workflowId: string,
	opts: RunCommandOptions,
): Promise<void> => {
	const parsed = parseRunOptions(opts);
	if (!parsed.ok) {
		process.stderr.write(`${parsed.message}\n`);
		process.exit(RUN_EXIT_CODES.refused);
	}

	const { runWorkflowCall } =
		await import('@langflower/server/workflow-call');
	// Ctrl-C stops the run, flushes the session and exits 130.
	const interrupt = new AbortController();
	process.once('SIGINT', () => {
		interrupt.abort();
	});
	const outcome = await runWorkflowCall({
		projectDir: path.resolve(opts.project ?? process.cwd()),
		workflowId,
		input: parsed.input,
		keepSession: opts.session !== false,
		allowTools: opts.allow ?? [],
		timeoutMs: parsed.timeoutMs,
		verbose: opts.verbose === true,
		signal: interrupt.signal,
		onStarted: (started) => {
			process.stderr.write(
				`Started ${workflowId}${started.sessionLabel !== undefined ? ` · session ${started.sessionLabel} (${String(started.sessionId)})` : ''}\n`,
			);
		},
		onProgress: (line) => {
			process.stderr.write(`${line}\n`);
		},
	});

	if (opts.json === true) {
		process.stdout.write(`${JSON.stringify(outcome)}\n`);
	} else if (outcome.status === 'finished') {
		process.stdout.write(`${outcome.result}\n`);
	}
	process.stderr.write(
		`${formatRunReport(workflowId, outcome).join('\n')}\n`,
	);
	process.exit(RUN_EXIT_CODES[outcome.status]);
};

const collect = (value: string, previous: readonly string[]): string[] => [
	...previous,
	value,
];

/** `langflower run <workflow>`: run one workflow headless and print its result. */
export const registerRunCommand = (program: Command): void => {
	program
		.command('run')
		.description(
			'Run a workflow headless: the task goes into its Chat Input, the first Finish value is printed. Exit 0 finished, 1 failed, 2 needs input, 3 timeout, 4 refused.',
		)
		.argument(
			'<workflow>',
			'Workflow id (file name in .langflower/workflows)',
		)
		.option('-i, --input <text>', 'Task for the Chat Input')
		.option(
			'--project <dir>',
			'Project directory (default: current folder)',
		)
		.option('--session <id>', 'Continue this session (with --reply)')
		.option(
			'--reply <nodeId.portId>',
			'Answer a waiting review gate (with --session)',
		)
		.option('--text <text>', 'Reply text for a textarea reply')
		.option(
			'--allow <tool>',
			'Allow a tool whose permission is ask (repeatable)',
			collect,
			[],
		)
		.option('--timeout <seconds>', 'Give up after this long (exit 3)')
		.option(
			'--no-session',
			'Write no session; a waiting gate cannot be continued',
		)
		.option('--json', 'Print one JSON object with the whole outcome')
		.option('--verbose', 'Report each output value on stderr')
		.action(runWorkflowAction);
};
