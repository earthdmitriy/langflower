import type { ToolHandle } from '@langflower/node-sdk';
import {
	formatPermissionDeniedText,
	resolvePermission,
} from '@langflower/tools/permission';
import type {
	ChatCompletionMessage,
	ChatCompletionToolCall,
} from '../chat-completion-stream.js';
import type { ToolPermissionsMap } from '../llm-role-preset.js';
import { parseToolArgs } from './inventory-tool-round.js';

export const HANDOVER_TOOL_ID = 'handover';
const SKILL_TOOL_ID = 'skill';

/** Handovers allowed in one turn. Iterations are not reset, so they also bound it. */
export const DEFAULT_MAX_HANDOVERS = 3;

const HANDOVER_BRIEF_PREFIX =
	'You handed over from your previous context to this one. The brief below was written by that earlier you, and it is all you remember: everything said and every tool result before it is gone. The user request above still stands. Build on the earlier work and do not repeat what the brief says is done. Files and other state are as that context left them; re-read a file when you need its exact content.';

const HANDOVER_DESCRIPTION = [
	'Start a fresh context for yourself. Everything said so far and every tool result are erased from your memory. You keep only your system instructions, the original user request, and the brief you pass in «task». The call ends the current turn of work: it is terminal, call it alone.',
	'',
	'Call it when:',
	'- the context is noisy: dead ends, large tool results, finished sub-goals whose detail you no longer need;',
	'- the kind of work changes, for example from research to implementation, from planning to coding, or from coding to review.',
	'',
	'Do not call it:',
	'- in the middle of a step, to avoid a hard problem, or because you are unsure;',
	'- just because the conversation is long, if the details still matter;',
	'- to ask the user something (use ask_user).',
	'',
	'«task» is a handoff brief, not a summary of everything. It is the only thing the next context will know about your work, so extract what the NEXT phase needs. Write it as instructions to yourself, as if briefing a capable colleague who has read only the original request. Cover, in this order:',
	'1. Goal: what the next phase must achieve and how it serves the original request. State it as one concrete objective.',
	"2. User requirements: every instruction, preference or constraint the user gave AFTER the original request (only the first user message survives, so restate the rest, in the user's words when it matters).",
	'3. Done: what is finished and verified, and the files you changed or created, each with what changed and its state (saved, uncommitted, untested).',
	'4. Decisions: what you chose and why, and the options you rejected or tried and abandoned, so they are not tried again.',
	'5. Facts to keep: file paths with the role of each, identifiers, commands that work, and results you only know from tool output (numbers, error messages, versions). Give the exact value; do not paste long output, quote only the decisive lines.',
	'6. Open issues: unresolved bugs, risks, assumptions you have not checked, questions for the user.',
	'7. Next step: the first concrete action, then the remaining steps in order.',
	'8. Finish line: how you will know the work is done and how to verify it (the command or check), and what not to touch.',
	'When unsure whether a detail matters, keep it. Drop raw tool results, dead-end exploration and anything you can cheaply re-read from a file (name the path instead).',
	'Self-check before you send: could someone who has read only the original request and this brief continue without asking you anything? If not, add what is missing.',
	'',
	'Optional «skill» is a skill id to load into the new context. It replaces the skill you have now. Without it the new context has no skill, so pass one when the next phase needs it.',
	'',
	'Good «task»: "Goal: add retry with backoff to the HTTP client and cover it with tests. User requirements: keep the public API unchanged; no new dependencies (said after the first message). Done: research only, no files changed. Decisions: exponential backoff, 3 attempts, only for 5xx and network errors; rejected a retry library (dependency). Facts: client is src/http/client.ts, all requests go through send(); there is no retry today; tests use msw in src/http/client.test.ts; run them with npm test (currently green, 42 tests). Open: unsure whether POST is safe to retry, so do not retry POST. Next: implement in send(), then add two tests (5xx retried, 4xx not). Finish: npm test green and send() signature unchanged."',
	'Bad «task»: "Continue with the task." or "Implement it." or "We found the client file, go on." (the next context cannot know what «it» is, which file, or what was decided).',
	'',
	'There is a limit on handovers per turn. If the call returns an error, the context is unchanged and you continue in it.',
].join('\n');

const SKILL_DESCRIPTION = [
	'Load a skill into the current context. Returns the skill instructions as the result and keeps everything else, so you can follow them from now on.',
	'',
	'Call it when the task matches the description of a skill in the skill list. Do not load a skill that is already in your context, and do not load skills speculatively.',
	'',
	'Pass the skill id exactly as listed. An unknown id returns an error and nothing is loaded.',
].join('\n');

export type LlmHandoverConfig = {
	readonly maxHandovers: number;
	/** Absent when the host cannot read skills: a handover then cannot pass one. */
	readonly readSkill?: (skillId: string) => Promise<string>;
	/** System prompt for the new context, with the given skill markdown. */
	readonly buildSystemPrompt: (skillMarkdown: string) => string;
	/** Present when the node permission is `ask`. */
	readonly confirm?: (task: string) => Promise<boolean>;
};

export type HandoverResult =
	| { readonly ok: true; readonly messages: readonly ChatCompletionMessage[] }
	| { readonly ok: false; readonly text: string };

const stringArg = (
	args: Readonly<Record<string, unknown>>,
	key: string,
): string => {
	const value = args[key];

	return typeof value === 'string' ? value.trim() : '';
};

/**
 * Control tools use the same reader as other cells. A missing cell is deny,
 * so the tool stays off. `ask` and `allow` both offer it.
 */
const isControlToolEnabled = (
	permissions: ToolPermissionsMap,
	toolId: string,
): boolean => resolvePermission(permissions, toolId, '*') !== 'deny';

/**
 * The handover is applied by the loop (it replaces the history), so this
 * handle only declares the tool: schema, description, inventory and
 * permission entry. A node that cannot apply it never calls this body.
 */
export const createHandoverToolHandle = (): ToolHandle => ({
	toolId: HANDOVER_TOOL_ID,
	name: HANDOVER_TOOL_ID,
	description: HANDOVER_DESCRIPTION,
	inputSchema: {
		type: 'object',
		properties: {
			task: {
				type: 'string',
				description:
					'Handoff brief for the new context, in order: goal; user requirements given after the first message; done and files changed; decisions and rejected options; facts to keep (paths, commands, exact values); open issues; next step; finish line and how to verify. Self-contained: someone who has read only the original request must be able to continue.',
			},
			skill: {
				type: 'string',
				description:
					'Optional skill id to load into the new context. Replaces the current skill; omitted means no skill.',
			},
		},
		required: ['task'],
		additionalProperties: false,
	},
	invoke: () =>
		Promise.reject(new Error('handover is not available in this node.')),
});

export const createSkillToolHandle = (options: {
	readonly readSkill: (skillId: string) => Promise<string>;
	readonly confirm?: (id: string) => Promise<boolean>;
}): ToolHandle => ({
	toolId: SKILL_TOOL_ID,
	name: SKILL_TOOL_ID,
	description: SKILL_DESCRIPTION,
	inputSchema: {
		type: 'object',
		properties: {
			id: {
				type: 'string',
				description: 'Skill id exactly as listed.',
			},
		},
		required: ['id'],
		additionalProperties: false,
	},
	invoke: async (args) => {
		const id = stringArg(args, 'id');

		if (id.length === 0) {
			throw new Error('skill requires a non-empty id.');
		}

		if (options.confirm !== undefined && !(await options.confirm(id))) {
			throw new Error(formatPermissionDeniedText(SKILL_TOOL_ID, id));
		}

		const markdown = await options.readSkill(id);

		if (markdown.trim().length === 0) {
			throw new Error(`Unknown skill «${id}». Nothing was loaded.`);
		}

		return markdown;
	},
});

/**
 * Control tools for a node, from its effective `toolPermissions`. Missing
 * entries mean off.
 */
export const createControlToolHandles = (options: {
	readonly permissions: ToolPermissionsMap;
	readonly readSkill?: (skillId: string) => Promise<string>;
	readonly confirm?: (toolId: string, detail: string) => Promise<boolean>;
}): readonly ToolHandle[] => {
	const handles: ToolHandle[] = [];

	if (isControlToolEnabled(options.permissions, HANDOVER_TOOL_ID)) {
		handles.push(createHandoverToolHandle());
	}

	const { readSkill, confirm } = options;

	if (
		readSkill !== undefined &&
		isControlToolEnabled(options.permissions, SKILL_TOOL_ID)
	) {
		handles.push(
			createSkillToolHandle({
				readSkill,
				...(options.permissions[SKILL_TOOL_ID] === 'ask' &&
				confirm !== undefined
					? { confirm: (id: string) => confirm(SKILL_TOOL_ID, id) }
					: {}),
			}),
		);
	}

	return handles;
};

/**
 * Calls to run for a provider round. A handover is terminal: when the tool is
 * available the other calls of the same message are dropped, not run.
 */
export const narrowToHandover = (
	calls: readonly ChatCompletionToolCall[],
	handoverAvailable: boolean,
): readonly ChatCompletionToolCall[] => {
	if (!handoverAvailable) {
		return calls;
	}

	const handover = calls.find((call) => call.name === HANDOVER_TOOL_ID);

	return handover === undefined ? calls : [handover];
};

/**
 * New history for a handover: system prompt (with the passed skill or none),
 * the first user message of the run, and the brief. On any failure the
 * history stays and the model gets the error text.
 */
export const applyHandover = async (
	config: LlmHandoverConfig,
	input: {
		readonly call: ChatCompletionToolCall;
		readonly handovers: number;
		readonly runMessages: readonly ChatCompletionMessage[];
	},
): Promise<HandoverResult> => {
	const args = parseToolArgs(input.call.arguments);
	const task = stringArg(args, 'task');

	if (task.length === 0) {
		return { ok: false, text: 'handover requires a non-empty task.' };
	}

	if (input.handovers >= config.maxHandovers) {
		return {
			ok: false,
			text: `Handover limit reached (${config.maxHandovers} per turn). The context is unchanged: continue in it.`,
		};
	}

	if (config.confirm !== undefined && !(await config.confirm(task))) {
		return {
			ok: false,
			text: formatPermissionDeniedText(HANDOVER_TOOL_ID, ''),
		};
	}

	const skillId = stringArg(args, 'skill');
	let skillMarkdown = '';

	if (skillId.length > 0) {
		if (config.readSkill === undefined) {
			return {
				ok: false,
				text: 'Skills are not available in this run. Call handover without «skill».',
			};
		}

		skillMarkdown = await config.readSkill(skillId);

		if (skillMarkdown.trim().length === 0) {
			return {
				ok: false,
				text: `Unknown skill «${skillId}». The context is unchanged.`,
			};
		}
	}

	const original = input.runMessages.find(
		(message) => message.role === 'user',
	);

	return {
		ok: true,
		messages: [
			{
				role: 'system',
				content: config.buildSystemPrompt(skillMarkdown),
			},
			...(original === undefined ? [] : [original]),
			{
				role: 'user',
				content: `${HANDOVER_BRIEF_PREFIX}\n\n${task}`,
			},
		],
	};
};
