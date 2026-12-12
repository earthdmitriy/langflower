import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	dropUnfinishedToolCalls,
	planInterruptedContinuation,
	type InterruptedContinuationNode,
} from './interrupted-continuation.js';

const agent = (id: string): InterruptedContinuationNode => ({
	id,
	stopsRun: false,
	chatEntry: false,
	inputsConfigs: [
		{
			portId: 'steerControl',
			hitl: { kind: 'textarea', title: 'Steer' },
		},
	],
});

const gate = (id: string): InterruptedContinuationNode => ({
	id,
	stopsRun: false,
	chatEntry: false,
	inputsConfigs: [
		{ portId: 'result' },
		{
			portId: 'approve',
			hitl: {
				kind: 'button',
				title: 'Approve',
				label: 'Approve',
				payload: true,
			},
		},
	],
});

const finish = (id: string): InterruptedContinuationNode => ({
	id,
	stopsRun: true,
	chatEntry: false,
	inputsConfigs: [{ portId: 'value' }],
});

const out = (nodeId: string, value: unknown) =>
	['out', nodeId, 'response', { value }, 0, [], null] as const;

describe('planInterruptedContinuation', () => {
	it('hands the last output to the nearest downstream gate', () => {
		expect(
			planInterruptedContinuation({
				runnerIdle: true,
				nodes: [agent('helper'), gate('review'), finish('done')],
				edges: [
					{ fromNodeId: 'helper', toNodeId: 'review' },
					{ fromNodeId: 'review', toNodeId: 'done' },
				],
				events: [out('helper', 'a draft')],
			}),
		).toEqual({
			kind: 'handoff',
			nodeId: 'review',
			fromNodeId: 'helper',
			result: 'a draft',
		});
	});

	it('opens Steer when nothing downstream can take the output', () => {
		expect(
			planInterruptedContinuation({
				runnerIdle: true,
				nodes: [agent('helper')],
				edges: [],
				events: [out('helper', 'partial')],
			}),
		).toEqual({ kind: 'steer', nodeId: 'helper' });
	});

	it('stays closed while the run is live', () => {
		expect(
			planInterruptedContinuation({
				runnerIdle: false,
				nodes: [agent('helper')],
				edges: [],
				events: [out('helper', 'partial')],
			}),
		).toEqual({ kind: 'none' });
	});

	it('does not offer continue after Finish', () => {
		expect(
			planInterruptedContinuation({
				runnerIdle: true,
				nodes: [agent('helper'), finish('done')],
				edges: [{ fromNodeId: 'helper', toNodeId: 'done' }],
				events: [out('helper', 'final'), out('done', 'done'), ['done']],
			}),
		).toEqual({ kind: 'finished' });
	});

	it('keeps a gate the log already shows waiting', () => {
		expect(
			planInterruptedContinuation({
				runnerIdle: true,
				nodes: [agent('helper'), gate('review')],
				edges: [{ fromNodeId: 'helper', toNodeId: 'review' }],
				events: [
					out('helper', 'a draft'),
					[
						'in',
						'review',
						'result',
						{ value: 'a draft' },
						0,
						[],
						null,
					],
				],
			}),
		).toEqual({ kind: 'waiting', nodeId: 'review' });
	});
});

describe('dropUnfinishedToolCalls', () => {
	it('drops an assistant tool call that has no result', () => {
		const history = [
			{ role: 'user', content: 'go' },
			{
				role: 'assistant',
				content: '',
				tool_calls: [{ id: 'call-1', name: 'read', arguments: '{}' }],
			},
		];
		expect(dropUnfinishedToolCalls(history)).toEqual([
			{ role: 'user', content: 'go' },
		]);
	});

	it('keeps a tool call whose result arrived', () => {
		const history = [
			{
				role: 'assistant',
				content: '',
				tool_calls: [{ id: 'call-1' }],
			},
			{ role: 'tool', tool_call_id: 'call-1', content: 'ok' },
		];
		expect(dropUnfinishedToolCalls(history)).toBe(history);
	});
});

const sessionsRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../../../../demo-project/.langflower/sessions',
);

const steerTypes = new Set([
	'common-openai-llm',
	'common-fake-llm',
	'common-review',
	'common-critique',
	'common-foreman',
	'common-sub-agent',
]);

const gateTypes = new Set([
	'common-hitl-review-gate',
	'common-chat-loop',
	'my-review-gate',
	'my-todo-gate',
]);

const nodeOf = (id: string, type: string): InterruptedContinuationNode => {
	if (type === 'common-finish') {
		return finish(id);
	}
	if (type === 'common-chat-input') {
		return {
			id,
			stopsRun: false,
			chatEntry: true,
			inputsConfigs: [
				{
					portId: 'message',
					hitl: {
						kind: 'textarea',
						title: 'Message',
						role: 'chat-start',
					},
				},
			],
		};
	}
	if (gateTypes.has(type)) {
		return gate(id);
	}
	if (steerTypes.has(type)) {
		return agent(id);
	}
	return {
		id,
		stopsRun: false,
		chatEntry: false,
		inputsConfigs: [],
	};
};

const lastRunEvents = (text: string): unknown[] => {
	const events: unknown[] = [];
	for (const line of text.split('\n')) {
		if (line.length === 0) {
			continue;
		}
		let value: unknown;
		try {
			value = JSON.parse(line) as unknown;
		} catch {
			continue;
		}
		if (
			typeof value === 'object' &&
			value !== null &&
			!Array.isArray(value) &&
			(value as { kind?: unknown }).kind === 'run'
		) {
			events.length = 0;
			continue;
		}
		if (Array.isArray(value)) {
			events.push(value);
		}
	}
	return events;
};

describe('saved demo sessions', () => {
	const present = existsSync(sessionsRoot);

	it.skipIf(!present)(
		'offers continue on an interrupted session and not after Finish',
		() => {
			const plans: Record<string, string> = {};
			for (const workflowId of readdirSync(sessionsRoot)) {
				const dir = path.join(sessionsRoot, workflowId);
				if (!statSync(dir).isDirectory()) {
					continue;
				}
				const file = readdirSync(dir).find(
					(name) =>
						name.endsWith('.json') && !name.endsWith('.feed.jsonl'),
				);
				if (file === undefined) {
					continue;
				}
				const saved = JSON.parse(
					readFileSync(path.join(dir, file), 'utf8'),
				) as {
					workflowSnapshot?: {
						graph?: {
							nodes?: readonly { id: string; type: string }[];
							edges?: readonly {
								fromNodeId: string;
								toNodeId: string;
							}[];
						};
					};
				};
				const graph = saved.workflowSnapshot?.graph;
				const feedName = file.replace(/\.json$/, '.feed.jsonl');
				const feedPath = path.join(dir, feedName);
				const events = existsSync(feedPath)
					? lastRunEvents(readFileSync(feedPath, 'utf8'))
					: [];
				const plan = planInterruptedContinuation({
					runnerIdle: true,
					nodes: (graph?.nodes ?? []).map((node) =>
						nodeOf(node.id, node.type),
					),
					edges: graph?.edges ?? [],
					events,
				});
				plans[workflowId] = plan.kind;
			}

			expect(plans['screenshot-maker']).toBe('finished');
			expect(plans['todos']).toBe('finished');
			for (const [workflowId, kind] of Object.entries(plans)) {
				if (
					workflowId === 'screenshot-maker' ||
					workflowId === 'todos'
				) {
					continue;
				}
				expect(kind, workflowId).not.toBe('finished');
			}
			expect(plans['starter']).not.toBe('none');
			expect(plans['inspect']).toBe('none');
		},
	);
});
