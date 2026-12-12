import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import {
	formatAlreadyRunning,
	formatReadyLine,
	parseListenPort,
	registerStartCommand,
	toStartOpts,
	type CommanderStartOpts,
} from './start-command.js';

describe('parseListenPort', () => {
	it('accepts ports in 1..65535', () => {
		expect(parseListenPort('1')).toBe(1);
		expect(parseListenPort('4010')).toBe(4010);
		expect(parseListenPort('65535')).toBe(65535);
	});

	it('rejects non-integers and out-of-range values', () => {
		expect(() => parseListenPort('0')).toThrow(/Invalid --port/);
		expect(() => parseListenPort('65536')).toThrow(/Invalid --port/);
		expect(() => parseListenPort('4.5')).toThrow(/Invalid --port/);
		expect(() => parseListenPort('abc')).toThrow(/Invalid --port/);
		expect(() => parseListenPort('-1')).toThrow(/Invalid --port/);
		expect(() => parseListenPort('')).toThrow(/Invalid --port/);
	});
});

describe('toStartOpts', () => {
	it('maps Commander --no-open (open: false) to noOpen', () => {
		expect(toStartOpts({ open: false }).noOpen).toBe(true);
		expect(toStartOpts({}).noOpen).toBe(false);
		expect(toStartOpts({ open: true }).noOpen).toBe(false);
	});

	it('forwards --dev and parsed --port', () => {
		expect(toStartOpts({ dev: true, port: '4011' })).toEqual({
			dev: true,
			noOpen: false,
			newInstance: false,
			port: 4011,
		});
	});

	it('maps --new-instance', () => {
		expect(toStartOpts({ newInstance: true }).newInstance).toBe(true);
		expect(toStartOpts({}).newInstance).toBe(false);
	});
});

describe('registerStartCommand argv', () => {
	const parse = (argv: readonly string[]): CommanderStartOpts => {
		const seen: CommanderStartOpts[] = [];
		const program = new Command();
		program.exitOverride();
		registerStartCommand(program, (_projectDir, opts) => {
			seen.push(opts);
		});
		program.parse(['node', 'langflower', ...argv]);
		const opts = seen[0];
		if (opts === undefined) {
			throw new Error(`no start action for: ${argv.join(' ')}`);
		}
		return opts;
	};

	it('keeps flags on `langflower start`', () => {
		expect(
			toStartOpts(
				parse([
					'start',
					'--no-open',
					'--new-instance',
					'--port',
					'4011',
				]),
			),
		).toEqual({
			dev: false,
			noOpen: true,
			newInstance: true,
			port: 4011,
		});
	});

	it('keeps the same flags on the root command', () => {
		expect(
			toStartOpts(
				parse(['--no-open', '--new-instance', '--port', '4012']),
			),
		).toEqual({
			dev: false,
			noOpen: true,
			newInstance: true,
			port: 4012,
		});
	});

	it('leaves a plain start on the configured port with a browser', () => {
		expect(toStartOpts(parse(['start']))).toEqual({
			dev: false,
			noOpen: false,
			newInstance: false,
		});
	});
});

describe('formatAlreadyRunning', () => {
	it('names each live instance id and port', () => {
		expect(
			formatAlreadyRunning([
				{
					id: '11111111-1111-4111-8111-111111111111',
					pid: 1,
					port: 4010,
					token: 't',
					startedAt: '2026-12-12T00:00:00.000Z',
					projectPath: '/tmp/demo',
					openedBrowser: true,
				},
			]),
		).toContain(
			'11111111-1111-4111-8111-111111111111  http://127.0.0.1:4010',
		);
	});
});

describe('formatReadyLine', () => {
	it('prints a launcher-parseable READY fact', () => {
		expect(
			formatReadyLine({
				url: 'http://127.0.0.1:4011',
				port: 4011,
				projectDir: '/tmp/demo',
			}),
		).toBe(
			'LANGFLOWER_READY {"url":"http://127.0.0.1:4011","port":4011,"projectDir":"/tmp/demo"}',
		);
	});
});
