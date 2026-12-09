import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyResolveSecret } from '@langflower/node-sdk';
import { createNodeHarness } from '@langflower/node-sdk/testing';
import { of, Subject } from 'rxjs';
import lfReviewGate from './lf-review-gate.ts';

vi.mock('node:child_process', () => ({
	spawn: vi.fn(),
	execFile: vi.fn(),
}));

const mockSpawn = vi.mocked(spawn);

const emitSpawn = (exitCode: number, stdout = '', stderr = '') => {
	const child = new EventEmitter() as ReturnType<typeof spawn>;
	const out = new EventEmitter();
	const err = new EventEmitter();
	Object.assign(child, { stdout: out, stderr: err });
	queueMicrotask(() => {
		if (stdout.length > 0) {
			out.emit('data', stdout);
		}

		if (stderr.length > 0) {
			err.emit('data', stderr);
		}

		child.emit('close', exitCode);
	});
	return child;
};

const spawnCommands = (): readonly string[] =>
	mockSpawn.mock.calls.map((call) => String(call[0]));

describe('lf-review-gate', () => {
	afterEach(() => {
		mockSpawn.mockReset();
	});

	it('declares ok as trigger passthrough without a live inferTypeFrom stream', () => {
		const okOut = lfReviewGate.outputsConfigs.find(
			(port) => port.portId === 'ok',
		);
		expect(okOut).toMatchObject({
			fromInput: 'trigger',
			wireType: 'dynamic',
		});
		expect(okOut).not.toHaveProperty('inferTypeFrom');
		expect(() => JSON.stringify(okOut)).not.toThrow();
		expect(JSON.stringify(okOut)).not.toContain('currentObservers');
	});

	it('formats even when prettier exits non-zero, then runs typecheck, test, and docs-sync', async () => {
		mockSpawn
			.mockImplementationOnce(() =>
				emitSpawn(1, '', 'packages/foo.ts format check failed'),
			)
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'))
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'))
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'));
		const harness = createNodeHarness(lfReviewGate, {
			projectDir: '/proj',
		});
		const ok = harness.next<unknown>('ok');
		const payload = { run: 1 };
		harness.send('trigger', payload);
		await expect(ok).resolves.toEqual(payload);
		expect(spawnCommands()).toEqual([
			'npm run format',
			'npm run typecheck',
			'npm run test',
			'npm run docs-sync',
		]);
		harness.dispose();
	});

	it('declares the composer Skip button with closeOnOutput', () => {
		const skipIn = lfReviewGate.inputsConfigs.find(
			(input) => input.portId === 'skip',
		);
		expect(skipIn).toMatchObject({
			dir: 'in',
			wireType: 'boolean',
			hidden: true,
			hitl: {
				title: 'Skip checks',
				kind: 'button',
				label: 'Skip',
				payload: true,
				closeOnOutput: true,
			},
		});
	});

	it('Skip click ends the queue before the next step and passthroughs trigger on ok', async () => {
		// The first step never finishes on its own until the click lands.
		let closeFirstStep: (() => void) | undefined;
		mockSpawn.mockImplementationOnce(() => {
			const child = new EventEmitter() as ReturnType<typeof spawn>;
			const out = new EventEmitter();
			const err = new EventEmitter();
			Object.assign(child, { stdout: out, stderr: err });
			closeFirstStep = () => child.emit('close', 0);
			return child;
		});
		const harness = createNodeHarness(lfReviewGate, {
			projectDir: '/proj',
		});
		const okOut = harness.next<unknown>('ok');
		const payload = { run: 1 };
		harness.send('trigger', payload);

		// Click Skip while the first step is in flight.
		harness.send('skip', true);
		closeFirstStep?.();

		await expect(okOut).resolves.toEqual(payload);
		// Only the in-flight step ran; the rest was not started.
		expect(spawnCommands()).toEqual(['npm run format']);
		harness.dispose();
	});

	it('Skip bypasses only the current gate turn; the next trigger runs every step', async () => {
		let closeFirstStep: (() => void) | undefined;
		mockSpawn
			.mockImplementationOnce(() => {
				const child = new EventEmitter() as ReturnType<typeof spawn>;
				Object.assign(child, {
					stdout: new EventEmitter(),
					stderr: new EventEmitter(),
				});
				closeFirstStep = () => child.emit('close', 0);
				return child;
			})
			.mockImplementation(() => emitSpawn(0, 'ok\n'));
		// Subjects, as the runtime pushes a composer click: the harness's
		// `send` reconnects `of(value)`, which repeats to every subscriber.
		const instance = lfReviewGate.getInstance();
		const triggers = new Subject<unknown>();
		const clicks = new Subject<boolean>();
		instance.ctxConnection.connect(
			of({
				projectDir: '/proj',
				runId: 'test',
				nodeId: 'gate',
				params: {},
				uiSchema: lfReviewGate.uiSchema,
				resolveSecret: emptyResolveSecret,
			}),
		);
		instance.inputs['trigger']?.connect(triggers);
		instance.inputs['skip']?.connect(clicks);
		const ok: unknown[] = [];
		const sub = instance.outputs['ok']?.value$.subscribe((value) =>
			ok.push(value),
		);

		triggers.next({ run: 1 });
		clicks.next(true);
		closeFirstStep?.();
		await vi.waitFor(() => expect(ok).toEqual([{ run: 1 }]));

		triggers.next({ run: 2 });
		await vi.waitFor(() => expect(ok).toEqual([{ run: 1 }, { run: 2 }]));
		expect(spawnCommands()).toEqual([
			'npm run format',
			'npm run format',
			'npm run typecheck',
			'npm run test',
			'npm run docs-sync',
		]);
		sub?.unsubscribe();
	});

	it('a fail verdict ends the queue and ok stays silent', async () => {
		mockSpawn
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'))
			.mockImplementationOnce(() =>
				emitSpawn(1, '', 'packages/foo.ts(1,1): error TS2345: boom'),
			);
		const harness = createNodeHarness(lfReviewGate, {
			projectDir: '/proj',
		});
		const fail = harness.next<string>('fail');
		const ok = harness.collect<unknown>('ok');
		harness.send('trigger', { run: 1 });
		// No click: the failing typecheck is the verdict and `ok` stays
		// silent.
		await expect(fail).resolves.toContain('TS2345');
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(ok.values).toEqual([]);
		expect(spawnCommands()).toEqual([
			'npm run format',
			'npm run typecheck',
		]);
		harness.dispose();
	});

	it('stops after typecheck failure once format passed', async () => {
		mockSpawn
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'))
			.mockImplementationOnce(() =>
				emitSpawn(1, '', 'packages/foo.ts(1,1): error TS2345: boom'),
			);
		const harness = createNodeHarness(lfReviewGate, {
			projectDir: '/proj',
		});
		const fail = harness.next<string>('fail');
		harness.send('trigger', { run: 1 });
		const detail = await fail;
		expect(detail).toContain('failed  npm_typecheck');
		expect(detail).toContain('TS2345');
		expect(spawnCommands()).toEqual([
			'npm run format',
			'npm run typecheck',
		]);
		harness.dispose();
	});

	it('streams each step and its output on progress', async () => {
		mockSpawn.mockImplementation(() => emitSpawn(0, 'step output\n'));
		const harness = createNodeHarness(lfReviewGate, {
			projectDir: '/proj',
		});
		const progress = harness.collect<string>('progress');
		const ok = harness.next<unknown>('ok');
		harness.send('trigger', { run: 1 });
		await ok;
		expect(progress.values.join('')).toBe(
			['format', 'typecheck', 'test', 'docs-sync']
				.map((script) => `$ npm run ${script}\nstep output\n`)
				.join(''),
		);
		harness.dispose();
	});

	it('passthroughs trigger on ok when all steps pass', async () => {
		mockSpawn.mockImplementation(() => emitSpawn(0, 'ok\n'));
		const harness = createNodeHarness(lfReviewGate, {
			projectDir: '/proj',
		});
		const ok = harness.next<unknown>('ok');
		const payload = { run: 1 };
		harness.send('trigger', payload);
		await expect(ok).resolves.toEqual(payload);
		expect(spawnCommands()).toEqual([
			'npm run format',
			'npm run typecheck',
			'npm run test',
			'npm run docs-sync',
		]);
		harness.dispose();
	});

	it('runs docs-sync after the gate but a docs-sync failure does not fail the gate', async () => {
		mockSpawn
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'))
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'))
			.mockImplementationOnce(() => emitSpawn(0, 'ok\n'))
			.mockImplementationOnce(() =>
				emitSpawn(1, '', 'docs-sync: dirty copies rejected'),
			);
		const harness = createNodeHarness(lfReviewGate, {
			projectDir: '/proj',
		});
		const ok = harness.next<unknown>('ok');
		const payload = { run: 1 };
		harness.send('trigger', payload);
		await expect(ok).resolves.toEqual(payload);
		expect(spawnCommands()).toEqual([
			'npm run format',
			'npm run typecheck',
			'npm run test',
			'npm run docs-sync',
		]);
		harness.dispose();
	});
});
