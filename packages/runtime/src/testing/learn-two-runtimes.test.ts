import { filter, firstValueFrom, map } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { RuntimeFacade } from '../runtime.js';
import { isPortValueTelemetry, isRuntimeDone } from '../types.js';
import { createConstantTestNode } from './nodes/constant-node.js';
import { createDelayTestNode } from './nodes/delay-node.js';
import { createFinishTestNode } from './nodes/finish-node.js';
import { createHitlTestNode } from './nodes/hitl-node.js';
import { wireEdge } from './workflows/workflow-events.js';

/**
 * Learning tests for the Workflow call epic (R1): can one process hold two
 * runtimes that run at the same time? They pin current behaviour, not a
 * design. See docs/_archive/DONE/EPICS/57-workflow-call.md.
 */

/** `src` → `delay` → `finish`, with the same node ids in every runtime. */
const delayedFinish = (value: string, delayMs: number): RuntimeFacade => {
	const runtime = new RuntimeFacade();
	runtime.editor.addNode(createConstantTestNode({ nodeId: 'src', value }));
	runtime.editor.addNode(createDelayTestNode({ nodeId: 'delay', delayMs }));
	runtime.editor.addNode(createFinishTestNode({ nodeId: 'finish' }));
	wireEdge(runtime.editor, {
		fromNodeId: 'src',
		fromPort: ['value', 0],
		toNodeId: 'delay',
		toPort: ['value', 0],
	});
	wireEdge(runtime.editor, {
		fromNodeId: 'delay',
		fromPort: ['value', 0],
		toNodeId: 'finish',
		toPort: ['value', 0],
	});
	return runtime;
};

/** `src` → `gate.question`; `gate.reply` → `finish`. Parks until a reply. */
const gatedFinish = (
	question: string,
): {
	readonly runtime: RuntimeFacade;
	readonly reply: (answer: string) => void;
} => {
	const runtime = new RuntimeFacade();
	const gate = createHitlTestNode({ nodeId: 'gate' });
	runtime.editor.addNode(
		createConstantTestNode({ nodeId: 'src', value: question }),
	);
	runtime.editor.addNode(gate.node);
	runtime.editor.addNode(createFinishTestNode({ nodeId: 'finish' }));
	wireEdge(runtime.editor, {
		fromNodeId: 'src',
		fromPort: ['value', 0],
		toNodeId: 'gate',
		toPort: ['question', 0],
	});
	wireEdge(runtime.editor, {
		fromNodeId: 'gate',
		fromPort: ['reply', 0],
		toNodeId: 'finish',
		toPort: ['value', 0],
	});
	return { runtime, reply: gate.submitReply };
};

/** Every value the runtime's `finish.value` output gives. */
const finishValues = (runtime: RuntimeFacade): unknown[] => {
	const values: unknown[] = [];
	runtime.runner.events$
		.pipe(
			filter(
				(event) =>
					isPortValueTelemetry(event) &&
					event[0] === 'out' &&
					event[1] === 'finish' &&
					event[2] === 'value',
			),
			map((event) =>
				isPortValueTelemetry(event) ? event[3].value : undefined,
			),
		)
		.subscribe((value) => values.push(value));
	return values;
};

const done = (runtime: RuntimeFacade): Promise<unknown> =>
	firstValueFrom(runtime.runner.events$.pipe(filter(isRuntimeDone)));

const tick = (ms = 10): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

describe('two runtimes in one process', () => {
	it('run at the same time with the same node ids, each to its own result', async () => {
		const outer = delayedFinish('outer', 30);
		const inner = delayedFinish('inner', 10);
		const outerValues = finishValues(outer);
		const innerValues = finishValues(inner);
		const outerDone = done(outer);
		const innerDone = done(inner);

		const outerRun = outer.runner.start();
		const innerRun = inner.runner.start();

		expect(outerRun).not.toBe(false);
		expect(innerRun).not.toBe(false);
		expect(outerRun).not.toBe(innerRun);

		await innerDone;
		// The inner run finished first; the outer one is still running.
		expect(outer.runner.status).toBe('running');
		await outerDone;

		expect(innerValues).toEqual(['inner']);
		expect(outerValues).toEqual(['outer']);
	});

	it('an inner run starts and finishes while the outer run waits on a gate', async () => {
		const outer = gatedFinish('approve?');
		const inner = delayedFinish('inner result', 5);
		const outerValues = finishValues(outer.runtime);
		const innerDone = done(inner);
		const outerDone = done(outer.runtime);

		outer.runtime.runner.start();
		await tick();
		expect(outer.runtime.runner.status).toBe('running');

		// The one runner refuses a second start while it runs.
		expect(outer.runtime.runner.start()).toBe(false);
		// A second runtime does not.
		expect(inner.runner.start()).not.toBe(false);
		await innerDone;
		expect(outer.runtime.runner.status).toBe('running');

		outer.reply('approved');
		await outerDone;
		expect(outerValues).toEqual(['approved']);
	});

	it('interrupting one runtime leaves the other running', async () => {
		const first = gatedFinish('first?');
		const second = gatedFinish('second?');
		const secondValues = finishValues(second.runtime);
		const secondDone = done(second.runtime);

		first.runtime.runner.start();
		second.runtime.runner.start();
		await tick();

		first.runtime.runner.interrupt('cancel');
		await tick();
		expect(first.runtime.runner.status).not.toBe('running');
		expect(second.runtime.runner.status).toBe('running');

		second.reply('still here');
		await secondDone;
		expect(secondValues).toEqual(['still here']);
	});
});
