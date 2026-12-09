import { emptyResolveSecret } from '@langflower/node-sdk';
import { BehaviorSubject, filter, firstValueFrom, of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { cliNode } from './node.js';

/** A shell step that runs `script` in Node, so the tests run on any OS. */
const step = (script: string): string =>
	`node -e "${script.replaceAll('"', '\\"')}"`;

const startCli = (command: string) => {
	const instance = cliNode.getInstance();
	const run = new BehaviorSubject<unknown>(null);
	instance.ctxConnection.connect(
		of({
			projectDir: process.cwd(),
			runId: 'test',
			nodeId: 'cli',
			params: {},
			uiSchema: cliNode.uiSchema,
			resolveSecret: emptyResolveSecret,
		}),
	);
	instance.inputs['command']?.connect(of(command));
	instance.inputs['run']?.connect(run);
	return { instance, run };
};

describe('common-cli', () => {
	it('runs on start and sends stdout on output; run runs it again', async () => {
		const { instance, run } = startCli(
			`${step("console.log('one')")}\n${step("console.log('two')")}`,
		);
		const outputs: string[] = [];
		const progress: string[] = [];
		const subscriptions = [
			instance.outputs['output']!.value$.subscribe((value) =>
				outputs.push(String(value)),
			),
			instance.outputs['progress']!.value$.subscribe((value) =>
				progress.push(String(value)),
			),
		];

		await vi.waitFor(() => expect(outputs).toHaveLength(1), {
			timeout: 10_000,
		});
		expect(outputs[0]?.split(/\r?\n/)).toEqual(['one', 'two']);
		expect(progress.join('')).toContain('$ node -e');

		run.next('again');
		await vi.waitFor(() => expect(outputs).toHaveLength(2), {
			timeout: 10_000,
		});
		for (const subscription of subscriptions) {
			subscription.unsubscribe();
		}
	});

	it('a failing command is the node error with the exit code and the output end', async () => {
		const { instance } = startCli(
			step("console.error('no such script'); process.exit(4)"),
		);

		const error = await firstValueFrom(
			instance.outputs['output']!.error$.pipe(
				filter((value): value is Error => value !== false),
			),
		);

		expect(error.message).toContain('exit 4');
		expect(error.message).toContain('no such script');
	});
});
