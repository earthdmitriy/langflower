import type { NodeId, PortTelemetry, RunId } from '@langflower/runtime';
import type { ExecutionFeedSnapshotPayload } from '@langflower/shared/types/langflower-bootstrap';
import type { PaletteNodeDefinition } from '@langflower/shared/types/langflower-palette';
import type { WorkflowCurrentSnapshotPayload } from '@langflower/shared/types/langflower-workflow';
import { Subject } from 'rxjs';
import { describe, expect, it } from 'vitest';
import type {
	InputPortTelemetry,
	OutputPortTelemetry,
} from '../../../services/execution-chrome-fold';
import { createHitlTriggeredNodes$ } from '../execution-hitl-fold';

const runId = 'r1' as RunId;
const nodeId = 'n1' as NodeId;

const agentDef = {
	type: 'agent',
	displayName: 'Agent',
	category: 'llm',
	source: 'system',
	uiSchema: [],
	inputsConfigs: [
		{ dir: 'in', portId: 'prompt', wireType: 'string' },
		{
			dir: 'in',
			portId: 'reply',
			wireType: 'string',
			hitl: { kind: 'text' },
		},
	],
	outputsConfigs: [],
	bypassPorts: {},
	emitOncePerActivation: false,
	stopsRun: false,
	chatEntry: false,
} as unknown as PaletteNodeDefinition;

const promptIn = (value: string): PortTelemetry => [
	'in',
	nodeId,
	'prompt',
	{ value },
	0,
	[],
	null,
];

const workflowSnapshot = (): WorkflowCurrentSnapshotPayload => ({
	activeWorkflow: {
		workflowId: 'wf-1',
		metadata: {
			name: 'wf',
			createdAt: '0',
			updatedAt: '0',
		},
		graph: {
			nodes: [
				{
					id: nodeId,
					type: 'agent',
					params: {},
					inputs: {},
					ui: { position: { x: 0, y: 0 } },
				},
			],
			edges: [],
			viewport: { x: 0, y: 0, scale: 1 },
		},
	},
	currentStatus: { status: 'pristine' },
});

const hitlFeedSnapshot = (): ExecutionFeedSnapshotPayload => ({
	runId,
	workflowId: 'wf-1',
	status: 'running',
	events: [promptIn('hi')],
});

describe('createHitlTriggeredNodes$', () => {
	it('does not restore awaiting ids from a settled feed when palette re-emits', () => {
		const workflowSnapshot$ = new Subject<WorkflowCurrentSnapshotPayload>();
		const paletteSnapshot$ = new Subject<{
			readonly nodes: readonly PaletteNodeDefinition[];
		}>();
		const executionFeedSnapshot$ =
			new Subject<ExecutionFeedSnapshotPayload | null>();
		const inputReceived$ = new Subject<InputPortTelemetry>();
		const outputEmitted$ = new Subject<OutputPortTelemetry>();
		const runnerStarted$ = new Subject<RunId>();
		const runnerStartNodeStarted$ = new Subject<RunId>();
		const runnerDone$ = new Subject<unknown>();
		const runnerInterrupted$ = new Subject<unknown>();
		const hitlOpenLocal$ = new Subject<string>();
		const hitlResolveLocal$ = new Subject<string>();
		const ids: ReadonlySet<string>[] = [];

		const subscription = createHitlTriggeredNodes$({
			workflowSnapshot$,
			paletteSnapshot$,
			executionFeedSnapshot$,
			inputReceived$,
			outputEmitted$,
			runnerStarted$,
			runnerStartNodeStarted$,
			runnerDone$,
			runnerInterrupted$,
			hitlOpenLocal$,
			hitlResolveLocal$,
		}).subscribe((value) => {
			ids.push(value);
		});

		const workflow = workflowSnapshot();
		const palette = { nodes: [agentDef] };
		const feed = hitlFeedSnapshot();

		workflowSnapshot$.next(workflow);
		paletteSnapshot$.next(palette);
		executionFeedSnapshot$.next(feed);

		expect([...ids.at(-1)!]).toEqual([nodeId]);

		runnerDone$.next(undefined);
		expect([...ids.at(-1)!]).toEqual([]);

		paletteSnapshot$.next({ nodes: [agentDef] });
		expect([...ids.at(-1)!]).toEqual([]);

		subscription.unsubscribe();
	});
});

const gateDef = (closeOnOutput: boolean): PaletteNodeDefinition =>
	({
		...agentDef,
		type: 'agent',
		inputsConfigs: [
			{ dir: 'in', portId: 'prompt', wireType: 'string' },
			{
				dir: 'in',
				portId: 'reply',
				wireType: 'string',
				hidden: true,
				hitl: { title: 'Steer', kind: 'textarea', closeOnOutput },
			},
		],
	}) as unknown as PaletteNodeDefinition;

const okOut = (): PortTelemetry => [
	'out',
	nodeId,
	'ok',
	{ value: true },
	0,
	[],
	null,
];

const watchFold = (definition: PaletteNodeDefinition) => {
	const inputReceived$ = new Subject<InputPortTelemetry>();
	const outputEmitted$ = new Subject<OutputPortTelemetry>();
	const executionFeedSnapshot$ =
		new Subject<ExecutionFeedSnapshotPayload | null>();
	const workflowSnapshot$ = new Subject<WorkflowCurrentSnapshotPayload>();
	const paletteSnapshot$ = new Subject<{
		readonly nodes: readonly PaletteNodeDefinition[];
	}>();
	const ids: ReadonlySet<string>[] = [];
	const subscription = createHitlTriggeredNodes$({
		workflowSnapshot$,
		paletteSnapshot$,
		executionFeedSnapshot$,
		inputReceived$,
		outputEmitted$,
		runnerStarted$: new Subject<RunId>(),
		runnerStartNodeStarted$: new Subject<RunId>(),
		runnerDone$: new Subject<unknown>(),
		runnerInterrupted$: new Subject<unknown>(),
		hitlOpenLocal$: new Subject<string>(),
		hitlResolveLocal$: new Subject<string>(),
	}).subscribe((value) => {
		ids.push(value);
	});
	workflowSnapshot$.next(workflowSnapshot());
	paletteSnapshot$.next({ nodes: [definition] });
	return {
		inputReceived$,
		outputEmitted$,
		executionFeedSnapshot$,
		latest: () => [...ids.at(-1)!],
		subscription,
	};
};

describe('createHitlTriggeredNodes$ closeOnOutput', () => {
	it('closes the await when the gate emits a value by itself', () => {
		const fold = watchFold(gateDef(true));
		fold.executionFeedSnapshot$.next(null);

		fold.inputReceived$.next(promptIn('run') as InputPortTelemetry);
		expect(fold.latest()).toEqual([nodeId]);

		fold.outputEmitted$.next(okOut() as OutputPortTelemetry);
		expect(fold.latest()).toEqual([]);

		fold.inputReceived$.next(promptIn('again') as InputPortTelemetry);
		expect(fold.latest()).toEqual([nodeId]);

		fold.subscription.unsubscribe();
	});

	it('stays open while the gate streams progress', () => {
		const progress: PortTelemetry = [
			'out',
			nodeId,
			'progress',
			{ value: 'running' },
			0,
			[],
			{ role: 'progress', streaming: true },
		];
		const live = watchFold(gateDef(true));
		live.executionFeedSnapshot$.next(null);
		live.inputReceived$.next(promptIn('run') as InputPortTelemetry);
		live.outputEmitted$.next(progress as OutputPortTelemetry);
		expect(live.latest()).toEqual([nodeId]);
		live.subscription.unsubscribe();

		const hydrated = watchFold(gateDef(true));
		hydrated.executionFeedSnapshot$.next({
			...hitlFeedSnapshot(),
			events: [promptIn('run'), progress],
		});
		expect(hydrated.latest()).toEqual([nodeId]);
		hydrated.subscription.unsubscribe();
	});

	it('keeps the await open on output without closeOnOutput', () => {
		const fold = watchFold(gateDef(false));
		fold.executionFeedSnapshot$.next(null);

		fold.inputReceived$.next(promptIn('run') as InputPortTelemetry);
		fold.outputEmitted$.next(okOut() as OutputPortTelemetry);
		expect(fold.latest()).toEqual([nodeId]);

		fold.subscription.unsubscribe();
	});

	it('hydrates a finished gate as closed and a running gate as open', () => {
		const finished = watchFold(gateDef(true));
		finished.executionFeedSnapshot$.next({
			...hitlFeedSnapshot(),
			events: [promptIn('run'), okOut()],
		});
		expect(finished.latest()).toEqual([]);
		finished.subscription.unsubscribe();

		const running = watchFold(gateDef(true));
		running.executionFeedSnapshot$.next(hitlFeedSnapshot());
		expect(running.latest()).toEqual([nodeId]);
		running.subscription.unsubscribe();
	});
});

describe('createHitlTriggeredNodes$ Foreman-opened Steer', () => {
	const out = (portId: string, value: unknown): PortTelemetry => [
		'out',
		nodeId,
		portId,
		{ value },
		0,
		[],
		null,
	];
	const steerIn = (value: unknown): PortTelemetry => [
		'in',
		nodeId,
		'steerControl',
		{ value },
		0,
		[],
		null,
	];
	const foremanNotice = out('recovery', {
		code: 'suspended',
		text: 'Waiting for Boss to accept the answer.',
		pausedBy: { nodeId: 'boss', title: 'Boss' },
	});
	const operatorNotice = out('recovery', {
		code: 'suspended',
		text: 'Retry budget exhausted; paused for Steer or Resume.',
	});

	it('closes when the agent works again or delivers its answer', () => {
		const fold = watchFold(agentDef);
		fold.executionFeedSnapshot$.next(null);

		fold.outputEmitted$.next(foremanNotice as OutputPortTelemetry);
		expect(fold.latest()).toEqual([nodeId]);

		fold.outputEmitted$.next(
			out('response', 'accepted answer') as OutputPortTelemetry,
		);
		expect(fold.latest()).toEqual([]);

		fold.outputEmitted$.next(foremanNotice as OutputPortTelemetry);
		fold.outputEmitted$.next(
			out('draftResponse', 'working on it') as OutputPortTelemetry,
		);
		expect(fold.latest()).toEqual([]);

		fold.subscription.unsubscribe();
	});

	it('keeps a non-Foreman Steer open on output', () => {
		const fold = watchFold(agentDef);
		fold.executionFeedSnapshot$.next(null);

		fold.outputEmitted$.next(operatorNotice as OutputPortTelemetry);
		fold.outputEmitted$.next(out('toolLog', 'line') as OutputPortTelemetry);
		expect(fold.latest()).toEqual([nodeId]);

		fold.subscription.unsubscribe();
	});

	it('hands the tab to the operator once they pause the same agent', () => {
		const fold = watchFold(agentDef);
		fold.executionFeedSnapshot$.next(null);

		fold.outputEmitted$.next(foremanNotice as OutputPortTelemetry);
		fold.inputReceived$.next(
			steerIn({ kind: 'steer', text: 'mine' }) as InputPortTelemetry,
		);
		expect(fold.latest()).toEqual([]);

		fold.inputReceived$.next(
			steerIn({ kind: 'pause' }) as InputPortTelemetry,
		);
		fold.outputEmitted$.next(out('toolLog', 'line') as OutputPortTelemetry);
		expect(fold.latest()).toEqual([nodeId]);

		fold.subscription.unsubscribe();
	});

	it('hydrates the same way from a snapshot', () => {
		const settled = watchFold(agentDef);
		settled.executionFeedSnapshot$.next({
			...hitlFeedSnapshot(),
			events: [foremanNotice, out('response', 'done')],
		});
		expect(settled.latest()).toEqual([]);
		settled.subscription.unsubscribe();

		const waiting = watchFold(agentDef);
		waiting.executionFeedSnapshot$.next({
			...hitlFeedSnapshot(),
			events: [foremanNotice],
		});
		expect(waiting.latest()).toEqual([nodeId]);
		waiting.subscription.unsubscribe();
	});
});
