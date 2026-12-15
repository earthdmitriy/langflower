import { describe, expect, it } from 'vitest';
import { resolveMcpStdioEnv } from './resolve-mcp-stdio-env.js';

describe('resolveMcpStdioEnv', () => {
	it('interpolates lf_secrets in env values', () => {
		expect(
			resolveMcpStdioEnv(
				{ API_TOKEN: '{lf_secrets:API_TOKEN}' },
				{ secrets: { API_TOKEN: 'resolved-token' }, env: {} },
			),
		).toEqual({
			ok: true,
			env: { API_TOKEN: 'resolved-token' },
		});
	});

	it('accepts a JSON string', () => {
		expect(
			resolveMcpStdioEnv('{"MODE":"production"}', {
				secrets: {},
				env: {},
			}),
		).toEqual({
			ok: true,
			env: { MODE: 'production' },
		});
	});

	it('resolves env refs from the supplied env map', () => {
		expect(
			resolveMcpStdioEnv(
				{ TOKEN: 'prefix-{env:TOKEN}' },
				{ secrets: {}, env: { TOKEN: 'from-env' } },
			),
		).toEqual({
			ok: true,
			env: { TOKEN: 'prefix-from-env' },
		});
	});

	it('keeps literal values untouched', () => {
		expect(
			resolveMcpStdioEnv(
				{ MODE: 'production' },
				{ secrets: {}, env: {} },
			),
		).toEqual({
			ok: true,
			env: { MODE: 'production' },
		});
	});

	it('treats empty string and empty object as no variables', () => {
		expect(resolveMcpStdioEnv('', { secrets: {}, env: {} })).toEqual({
			ok: true,
			env: {},
		});
		expect(resolveMcpStdioEnv('{}', { secrets: {}, env: {} })).toEqual({
			ok: true,
			env: {},
		});
		expect(resolveMcpStdioEnv(undefined, { secrets: {}, env: {} })).toEqual(
			{ ok: true, env: {} },
		);
	});

	it('fails invalid JSON without echoing secrets', () => {
		const result = resolveMcpStdioEnv('{not-json', {
			secrets: { LEAK: 'leak-me' },
			env: {},
		});
		expect(result.ok).toBe(false);
		if (result.ok) {
			return;
		}
		expect(result.message).toContain('invalid');
		expect(result.message).not.toContain('leak-me');
	});

	it('fails non-string env values', () => {
		expect(
			resolveMcpStdioEnv({ PORT: 1 }, { secrets: {}, env: {} }),
		).toEqual({
			ok: false,
			message: 'MCP stdio env values must be strings',
		});
	});

	it('fails missing secret without echoing other values', () => {
		const result = resolveMcpStdioEnv(
			{ API_TOKEN: '{lf_secrets:MISSING}' },
			{ secrets: { OTHER: 'leak-me' }, env: {} },
		);
		expect(result.ok).toBe(false);
		if (result.ok) {
			return;
		}
		expect(result.message).toContain('MISSING');
		expect(result.message).not.toContain('leak-me');
	});

	it('fails an empty secret as not set', () => {
		const result = resolveMcpStdioEnv(
			{ API_TOKEN: '{lf_secrets:API_TOKEN}' },
			{ secrets: { API_TOKEN: '' }, env: {} },
		);
		expect(result.ok).toBe(false);
		if (result.ok) {
			return;
		}
		expect(result.message).toContain('API_TOKEN');
	});

	it('fails missing env variable', () => {
		const result = resolveMcpStdioEnv(
			{ TOKEN: '{env:NOT_SET}' },
			{ secrets: {}, env: {} },
		);
		expect(result.ok).toBe(false);
		if (result.ok) {
			return;
		}
		expect(result.message).toContain('NOT_SET');
	});

	it('does not interpolate variable names', () => {
		expect(
			resolveMcpStdioEnv(
				{ '{lf_secrets:API_TOKEN}': 'plain' },
				{ secrets: { API_TOKEN: '' }, env: {} },
			),
		).toEqual({
			ok: true,
			env: { '{lf_secrets:API_TOKEN}': 'plain' },
		});
	});
});
