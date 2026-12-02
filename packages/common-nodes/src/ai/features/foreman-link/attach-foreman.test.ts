import type {
	AgentActivity,
	ForemanControl,
	ForemanHandle,
	ForemanTarget,
} from '@langflower/node-sdk/llm';
import { BehaviorSubject, of, Subject } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { activityEventsOf } from './agent-activity.js';
import {
	briefingEvents,
	createForemanAttachments,
	foremanIdentityOf,
} from './attach-foreman.js';
import { withObservedAgentSection } from './observed-agent-section.js';

/** A handle that records attaches and the activity it receives. */
const recordingHandle = () => {
	const targets: ForemanTarget[] = [];
	const seen: AgentActivity[] = [];
	const commands$ = new Subject<ForemanControl>();
	const handle: ForemanHandle = {
		foremanNodeId: 'boss',
		title: 'Boss',
		attach: (target) => {
			targets.push(target);
			target.activity$.subscribe((event) => {
				seen.push(event);
			});
			return commands$;
		},
	};
	return { handle, targets, seen, commands$ };
};

describe('activityEventsOf', () => {
	it('maps activity chunks and tool lines with call facts', () => {
		expect(
			activityEventsOf({
				kind: 'agentActivity',
				event: { kind: 'status', phase: 'working' },
			}),
		).toEqual([{ kind: 'status', phase: 'working' }]);
		expect(
			activityEventsOf({
				kind: 'toolLog',
				callId: 'c1',
				status: 'running',
				text: '→ read({})',
				call: { name: 'read', args: '{}' },
			}),
		).toEqual([
			{
				kind: 'tool',
				callId: 'c1',
				name: 'read',
				status: 'running',
				args: '{}',
			},
		]);
	});

	it('ignores notices, drafts and tool lines without call facts', () => {
		expect(activityEventsOf({ kind: 'toolLog', text: 'Paused.' })).toEqual(
			[],
		);
		expect(activityEventsOf({ kind: 'draftResponse' })).toEqual([]);
	});
});

describe('createForemanAttachments', () => {
	const coder = { nodeId: 'coder', nodeTitle: 'Coder' };

	it('attaches once per handle, however often the loop listens, and numbers activity', () => {
		const { handle, targets, seen, commands$ } = recordingHandle();
		const chunks$ = new Subject<{ readonly kind: string }>();
		const controlFor = createForemanAttachments({
			briefing$: new BehaviorSubject(
				briefingEvents({
					effectiveSystemPrompt: 'sys',
					prompt: 'do it',
				}),
			),
			chunks$,
		});

		const received: ForemanControl[] = [];
		controlFor(handle, coder)
			.subscribe((command) => received.push(command))
			.unsubscribe();
		controlFor(handle, coder).subscribe((command) =>
			received.push(command),
		);
		chunks$.next({
			kind: 'agentActivity',
			event: { kind: 'status', phase: 'working' },
		});
		commands$.next({ kind: 'pause', by: 'boss' });

		expect(targets.map((target) => [target.nodeId, target.title])).toEqual([
			['coder', 'Coder'],
		]);
		expect(seen).toEqual([
			{ kind: 'session', systemPrompt: 'sys', seq: 1 },
			{ kind: 'input', source: 'userPrompt', text: 'do it', seq: 2 },
			{ kind: 'status', phase: 'working', seq: 3 },
		]);
		expect(received).toEqual([{ kind: 'pause', by: 'boss' }]);
	});

	it("attaches again to the next run's handle", () => {
		const first = recordingHandle();
		const second = recordingHandle();
		const controlFor = createForemanAttachments({
			briefing$: of([]),
			chunks$: of(),
		});

		controlFor(first.handle, coder).subscribe();
		controlFor(second.handle, coder).subscribe();
		expect(first.targets).toHaveLength(1);
		expect(second.targets).toHaveLength(1);
	});

	it('gives no commands and attaches nothing without a handle', () => {
		const received: ForemanControl[] = [];
		createForemanAttachments({ briefing$: of([]), chunks$: of() })(false, {
			nodeId: 'n1',
		}).subscribe({ next: (command) => received.push(command) });
		expect(received).toEqual([]);
	});

	it('names the agent by its canvas title, else its node id', () => {
		const { handle, targets } = recordingHandle();
		createForemanAttachments({ briefing$: of([]), chunks$: of() })(handle, {
			nodeId: 'n1',
		}).subscribe();
		expect(targets[0]?.title).toBe('n1');
	});
});

describe('foreman link helpers', () => {
	it('reads the Foreman identity from the handle', () => {
		const { handle } = recordingHandle();
		expect(foremanIdentityOf(handle)).toEqual({
			nodeId: 'boss',
			title: 'Boss',
		});
		expect(foremanIdentityOf(false)).toBeUndefined();
	});

	it('appends the observed-agent section only with a Foreman', () => {
		expect(withObservedAgentSection('Be helpful.', undefined)).toBe(
			'Be helpful.',
		);
		const prompt = withObservedAgentSection('Be helpful.', 'Boss');
		expect(prompt.startsWith('Be helpful.\n\n---\n\n')).toBe(true);
		expect(prompt).toContain('observed by the Foreman agent "Boss"');
		expect(prompt).toContain('[Foreman Boss]');
	});

	it('briefs with the system prompt and a non-blank opening prompt', () => {
		expect(
			briefingEvents({ effectiveSystemPrompt: 's', prompt: '  ' }),
		).toEqual([{ kind: 'session', systemPrompt: 's' }]);
	});
});
