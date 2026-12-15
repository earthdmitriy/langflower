import { describe, expect, it } from 'vitest';
import { resolveMcpStdioCommand } from './resolve-mcp-stdio-command.js';

describe('resolveMcpStdioCommand', () => {
	it('interpolates lf_secrets in the command line', () => {
		expect(
			resolveMcpStdioCommand(
				'npx mcp-server --token {lf_secrets:API_TOKEN}',
				{
					secrets: { API_TOKEN: 'resolved-token' },
					env: {},
				},
			),
		).toEqual({
			ok: true,
			command: 'npx mcp-server --token resolved-token',
		});
	});

	it('resolves env refs from the supplied env map', () => {
		expect(
			resolveMcpStdioCommand('server --port {env:PORT}', {
				secrets: {},
				env: { PORT: '4100' },
			}),
		).toEqual({
			ok: true,
			command: 'server --port 4100',
		});
	});

	it('keeps literal commands untouched', () => {
		expect(
			resolveMcpStdioCommand('npx ts-scan -mcp', {
				secrets: {},
				env: {},
			}),
		).toEqual({ ok: true, command: 'npx ts-scan -mcp' });
	});

	it('fails loud on a missing secret without echoing values', () => {
		const result = resolveMcpStdioCommand(
			'server --token {lf_secrets:API_TOKEN}',
			{ secrets: { OTHER: 'sk-other' }, env: {} },
		);
		const message = result.ok ? '' : result.message;
		expect(result.ok).toBe(false);
		expect(message).toContain('API_TOKEN');
		expect(message).not.toContain('sk-other');
	});
});
