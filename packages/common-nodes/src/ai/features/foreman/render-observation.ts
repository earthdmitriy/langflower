import type {
	ObservationLimits,
	TargetView,
	TrackedCall,
	TurnInput,
} from './observation-fold.js';

const TRUNCATED = '…[truncated]';

const truncate = (text: string, max: number): string =>
	max > 0 && text.length > max ? `${text.slice(0, max)}${TRUNCATED}` : text;

const formatSize = (chars: number): string =>
	chars < 1024 ? `${chars} chars` : `${(chars / 1024).toFixed(1)} KB`;

const statusLine = (target: TargetView, foremanNodeId: string): string => {
	const holder =
		target.status === 'paused' || target.status === 'awaiting-accept'
			? target.pausedBy === foremanNodeId
				? ' (by you)'
				: target.pausedBy === undefined
					? ' (by the operator)'
					: ` (by ${target.pausedBy})`
			: '';
	return `## ${target.title} (node ${target.nodeId}) — status: ${target.status}${holder}`;
};

const inputLine = (input: TurnInput): string =>
	`- ${input.source}: ${JSON.stringify(input.text)}`;

const callLine = (call: TrackedCall, limits: ObservationLimits): string => {
	const seen = call.seen ? ' (seen)' : '';
	if (call.status === 'generating') {
		const size =
			call.chars !== undefined ? `, ${formatSize(call.chars)}` : '';
		return `- ${call.name} — generating arguments${size}${seen}`;
	}

	const args = truncate(call.args ?? '', limits.maxArgChars);
	const outcome =
		call.status === 'running'
			? ' — running'
			: call.failed !== undefined
				? ` — failed (${call.failed})`
				: '';
	return `- ${call.name}(${args})${outcome}${seen}`;
};

const section = (
	heading: string,
	lines: readonly string[],
): readonly string[] =>
	lines.length === 0 ? [] : [`### ${heading}`, ...lines];

const targetBlock = (
	target: TargetView,
	foremanNodeId: string,
	limits: ObservationLimits,
): string =>
	[
		statusLine(target, foremanNodeId),
		...(target.briefed
			? []
			: [
					...section(
						'System prompt',
						target.systemPrompt === undefined
							? []
							: [target.systemPrompt],
					),
					...section(
						'Initial prompt',
						target.prompt === undefined ? [] : [target.prompt],
					),
				]),
		...section('New inputs', target.newInputs.map(inputLine)),
		...section(
			'Tool calls this turn',
			target.calls.map((call) => callLine(call, limits)),
		),
		...section(
			'Answer awaiting acceptance',
			target.heldAnswer === undefined ||
				target.status !== 'awaiting-accept'
				? []
				: [
						JSON.stringify(
							truncate(
								target.heldAnswer,
								limits.maxResponseChars,
							),
						),
					],
		),
	].join('\n');

/**
 * One observation turn in the fixed format (foreman epic, Observation
 * format): a block per target, sections in a fixed order, empty sections
 * left out.
 */
export const renderObservation = (
	targets: readonly TargetView[],
	foremanNodeId: string,
	limits: ObservationLimits,
): string =>
	targets
		.map((target) => targetBlock(target, foremanNodeId, limits))
		.join('\n\n');
