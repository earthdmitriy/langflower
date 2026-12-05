import type { ToolHandle } from '@langflower/node-sdk';
import type { ForemanControl } from '@langflower/node-sdk/llm';
import type { ObservationState, TargetView } from './observation-fold.js';

/** Ends the Foreman's turn. */
const FOREMAN_WAIT_TOOL = 'wait';

type CommandTool = 'steer' | 'send' | 'resume' | 'accept';

export type CommandDecision =
	| {
			readonly ok: true;
			readonly nodeId: string;
			readonly command: ForemanControl;
			readonly text: string;
	  }
	| { readonly ok: false; readonly text: string };

const refuse = (text: string): CommandDecision => ({ ok: false, text });

/** By title (case-insensitive), then by node id. */
const resolveTarget = (
	targets: readonly TargetView[],
	name: string,
): TargetView | string => {
	const wanted = name.trim().toLowerCase();
	const byTitle = targets.filter(
		(target) => target.title.toLowerCase() === wanted,
	);
	if (byTitle.length === 1) {
		return byTitle[0]!;
	}
	const byId = targets.find((target) => target.nodeId === name.trim());
	if (byId !== undefined) {
		return byId;
	}
	return byTitle.length > 1
		? `Error: ambiguous target "${name}"; use its node id.`
		: `Error: unknown target "${name}". Targets: ${targets.map((target) => target.title).join(', ') || 'none'}.`;
};

const canDeliver = (target: TargetView): boolean =>
	target.hold === 'pausing' ||
	target.hold === 'paused' ||
	target.hold === 'holding';

const notYours = (target: TargetView): CommandDecision =>
	refuse(
		target.hold === 'superseded'
			? `Error: superseded by operator; ${target.title} already continued.`
			: `Error: ${target.title} is not paused by you.`,
	);

/**
 * What one control tool call does, from the current observation state
 * (foreman epic, Control tools). Pure: the caller sends the command.
 */
export const decideCommand = (
	state: ObservationState,
	tool: CommandTool,
	args: Readonly<Record<string, unknown>>,
): CommandDecision => {
	const resolved = resolveTarget(
		state.targets,
		typeof args['target'] === 'string' ? args['target'] : '',
	);
	if (typeof resolved === 'string') {
		return refuse(resolved);
	}

	const target = resolved;
	const by = state.foremanNodeId;
	const ok = (command: ForemanControl, text: string): CommandDecision => ({
		ok: true,
		nodeId: target.nodeId,
		command,
		text,
	});

	switch (tool) {
		case 'steer':
			if (target.status === 'idle') {
				return refuse(
					`Error: ${target.title} is idle (its turn ended).`,
				);
			}
			if (
				target.status !== 'working' ||
				target.hold === 'pausing' ||
				target.hold === 'paused'
			) {
				return refuse(`Error: ${target.title} is already paused.`);
			}
			return ok(
				{ kind: 'pause', by },
				`Paused ${target.title}. Send instructions with send, or resume.`,
			);
		case 'send': {
			const text = typeof args['text'] === 'string' ? args['text'] : '';
			if (text.trim().length === 0) {
				return refuse('Error: send needs non-empty text.');
			}
			return canDeliver(target)
				? ok(
						{ kind: 'steer', text, by },
						`Delivered to ${target.title}.`,
					)
				: notYours(target);
		}
		case 'resume':
			if (target.hold === 'holding') {
				return refuse(
					`Error: ${target.title} holds an answer; use accept or send.`,
				);
			}
			return target.hold === 'pausing' || target.hold === 'paused'
				? ok({ kind: 'resume', by }, `Resumed ${target.title}.`)
				: notYours(target);
		case 'accept':
			if (target.hold === 'holding' && target.heldAnswer !== undefined) {
				return ok(
					{ kind: 'accept', by },
					`Accepted ${target.title}'s answer.`,
				);
			}
			return target.hold === 'superseded'
				? notYours(target)
				: refuse(
						`Error: no answer from ${target.title} is awaiting acceptance.`,
					);
	}
};

/**
 * Is the Foreman done after this round of calls? Yes when it called `wait`,
 * or when its commands went through and nobody waits for it: no agent it
 * paused needs instructions, no answer it was shown needs a verdict. A refused
 * command always gives it another try. (An answer it has not been shown yet
 * comes as the next observation.)
 */
export const isTurnSettled = (
	state: ObservationState,
	round: {
		readonly tools: readonly string[];
		readonly results: readonly string[];
	},
): boolean => {
	if (round.results.some((result) => result.startsWith('Error:'))) {
		return false;
	}
	if (round.tools.includes(FOREMAN_WAIT_TOOL)) {
		return true;
	}

	return (
		round.tools.every((tool) =>
			['accept', 'send', 'resume'].includes(tool),
		) &&
		!state.targets.some(
			(target) =>
				target.hold === 'pausing' ||
				target.hold === 'paused' ||
				(target.hold === 'holding' && target.answerShown),
		)
	);
};

const targetProperty = {
	target: {
		type: 'string',
		description:
			'Target title as shown in the observation (or its node id).',
	},
} as const;

const TOOL_SPECS: readonly {
	readonly tool: CommandTool;
	readonly description: string;
	readonly inputSchema: object;
}[] = [
	{
		tool: 'steer',
		description:
			'Pause a target now. Call it as soon as you decide to intervene; write instructions after, with send.',
		inputSchema: {
			type: 'object',
			properties: targetProperty,
			required: ['target'],
		},
	},
	{
		tool: 'send',
		description:
			'Deliver instructions to a target you paused, or reject its held answer with the reason.',
		inputSchema: {
			type: 'object',
			properties: {
				...targetProperty,
				text: {
					type: 'string',
					description: 'Instructions for the target.',
				},
			},
			required: ['target', 'text'],
		},
	},
	{
		tool: 'resume',
		description: 'Let a target you paused continue without instructions.',
		inputSchema: {
			type: 'object',
			properties: targetProperty,
			required: ['target'],
		},
	},
	{
		tool: 'accept',
		description: "Accept a target's answer awaiting acceptance.",
		inputSchema: {
			type: 'object',
			properties: targetProperty,
			required: ['target'],
		},
	},
];

/**
 * The Foreman's control tools. `readState` gives the current observation
 * state; `sendCommand` delivers to the target (both are the run's edges).
 */
export const createForemanControlTools = (edges: {
	readonly readState: () => Promise<ObservationState>;
	readonly sendCommand: (nodeId: string, command: ForemanControl) => void;
}): readonly ToolHandle[] => [
	...TOOL_SPECS.map((spec): ToolHandle => ({
		toolId: spec.tool,
		name: spec.tool,
		description: spec.description,
		inputSchema: spec.inputSchema,
		invoke: async (args) => {
			const decision = decideCommand(
				await edges.readState(),
				spec.tool,
				args,
			);
			if (decision.ok) {
				edges.sendCommand(decision.nodeId, decision.command);
			}
			return decision.text;
		},
	})),
	{
		toolId: FOREMAN_WAIT_TOOL,
		name: FOREMAN_WAIT_TOOL,
		description: 'Nothing needs you now; end this turn.',
		inputSchema: { type: 'object', properties: {} },
		// TODO(lint): require-await — dropping async changes the Promise contract the caller relies on.
		invoke: async () => 'Turn ended.',
	},
];
