import { emptyResolveSecret } from '@langflower/node-sdk';
import { of, Subject, type Subscription } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliGateNode } from './node.js';

/** A shell step that runs `script` in Node, so the tests run on any OS. */
const step = (script: string): string =>
	`node -e "${script.replaceAll('"', '\\"')}"`;

const subscriptions: Subscription[] = [];

/** Inputs fed by Subjects, as the runtime pushes a trigger or a Steer. */
const startGate = (command: string) => {
	const instance = cliGateNode.getInstance();
	const trigger = new Subject<unknown>();
	const steer = new Subject<string>();
	instance.ctxConnection.connect(
		of({
			projectDir: process.cwd(),
			runId: 'test',
			nodeId: 'gate',
			params: {},
			uiSchema: cliGateNode.uiSchema,
			resolveSecret: emptyResolveSecret,
		}),
	);
	instance.inputs['trigger']?.connect(trigger);
	instance.inputs['command']?.connect(of(command));
	instance.inputs['steer']?.connect(steer);
	const ok: unknown[] = [];
	const fail: string[] = [];
	const progress: string[] = [];
	subscriptions.push(
		instance.outputs['ok']!.value$.subscribe((value) => ok.push(value)),
		instance.outputs['fail']!.value$.subscribe((value) =>
			fail.push(String(value)),
		),
		instance.outputs['progress']!.value$.subscribe((value) =>
			progress.push(String(value)),
		),
	);
	return { trigger, steer, ok, fail, progress };
};

describe('common-cli-gate', () => {
	afterEach(() => {
		for (const subscription of subscriptions.splice(0)) {
			subscription.unsubscribe();
		}
	});

	it('passes trigger on ok when every step exits with 0, and streams the output', async () => {
		const gate = startGate(
			`${step("console.log('typecheck ok')")}\n${step("console.log('tests ok')")}`,
		);

		gate.trigger.next({ draft: 1 });

		await vi.waitFor(() => expect(gate.ok).toEqual([{ draft: 1 }]), {
			timeout: 10_000,
		});
		expect(gate.fail).toEqual([]);
		const log = gate.progress.join('');
		expect(log).toContain('$ node -e');
		expect(log).toContain('typecheck ok');
		expect(log).toContain('tests ok');
	});

	it('sends the exit code and the end of the output on fail, and stops the later steps', async () => {
		const gate = startGate(
			[
				step("console.error('2 tests failed'); process.exit(2)"),
				step("console.log('never runs')"),
			].join('\n'),
		);

		gate.trigger.next('draft');

		await vi.waitFor(() => expect(gate.fail).toHaveLength(1), {
			timeout: 10_000,
		});
		expect(gate.fail[0]).toContain('exit 2');
		expect(gate.fail[0]).toContain('2 tests failed');
		expect(gate.fail[0]).not.toContain('never runs');
		expect(gate.ok).toEqual([]);
	});

	it('Steer stops the command and sends its text on fail; the next trigger runs again', async () => {
		const gate = startGate(
			`${step("console.log('started'); setTimeout(() => {}, 60000)")}`,
		);

		gate.trigger.next('draft one');
		await vi.waitFor(
			() => expect(gate.progress.join('')).toContain('started'),
			{ timeout: 10_000 },
		);
		gate.steer.next('wrong file, fix src/a.ts');
		expect(gate.fail).toEqual(['wrong file, fix src/a.ts']);

		const before = gate.progress.length;
		gate.trigger.next('draft two');
		await vi.waitFor(
			() =>
				expect(gate.progress.slice(before).join('')).toContain(
					'started',
				),
			{ timeout: 10_000 },
		);
		// The earlier Steer is not applied to the new pass.
		expect(gate.fail).toEqual(['wrong file, fix src/a.ts']);
		gate.steer.next('stop again');
		expect(gate.fail).toEqual(['wrong file, fix src/a.ts', 'stop again']);
	});
});
