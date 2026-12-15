import { describe, expect, it } from 'vitest';
import type { LangflowerConfig } from '@langflower/shared/types/langflower-config.js';
import {
	formatHarnessSettings,
	stripUrlCredentials,
	viewHarnessSettings,
} from './view-harness-settings.js';

const configWithSecrets = (): LangflowerConfig => ({
	model: 'polza.ai/claude-opus',
	embedding: 'selectel/some-embed',
	currentWorkflowId: 'starter',
	provider: {
		'polza.ai': {
			name: 'Polza AI',
			options: {
				baseURL: 'https://user:pass@llm.polza.ai/v1',
				apiKey: '{env:POLZA_KEY}',
			},
			models: ['claude-opus', 'gpt-4o-mini'],
		},
		selectel: {
			name: 'Selectel',
			options: { apiKey: 'sk-live-secret-key-value' },
		},
		nobase: {
			name: 'No Base URL',
			models: ['a', 'b'],
		},
		brokenurl: {
			name: 'Broken URL',
			options: { baseURL: 'not a url', apiKey: '{lf_secrets:ID}' },
		},
	},
	mcp: {
		servers: {
			files: {
				kind: 'stdio',
				command: 'npx mcp-files',
				toolNames: 'read write',
				env: { MY_VAR: '{lf_secrets:API_TOKEN}' },
			},
			remote: {
				kind: 'http',
				url: 'https://user:token@mcp.example.com/sse?apikey=zzz',
				headers: { Authorization: 'Bearer {lf_secrets:API_TOKEN}' },
			},
			bad: { kind: 'weird' },
		},
	},
	permission: { bash: 'deny', read: 'allow' },
	harness: { denyPaths: ['.env'], allowedHosts: ['example.com'] },
	skills: [
		{
			id: 'langflower-helper',
			name: 'Langflower helper',
			description: 'Help',
			path: '.langflower/skills/langflower-helper/SKILL.md',
		},
	],
});

describe('stripUrlCredentials', () => {
	it('removes userinfo', () => {
		expect(stripUrlCredentials('https://user:pass@host/v1')).toBe(
			'https://host/v1',
		);
	});

	it('drops unparseable strings', () => {
		expect(stripUrlCredentials('not a url')).toBeUndefined();
		expect(stripUrlCredentials(undefined)).toBeUndefined();
		expect(stripUrlCredentials('')).toBeUndefined();
	});
});

describe('viewHarnessSettings', () => {
	it('keeps defaults, providers (no secrets) and hasApiKey flags', () => {
		const view = viewHarnessSettings(configWithSecrets());

		expect(view.defaultModel).toBe('polza.ai/claude-opus');
		expect(view.defaultEmbedding).toBe('selectel/some-embed');
		expect(view.currentWorkflowId).toBe('starter');

		expect(view.providers).toEqual([
			{
				id: 'polza.ai',
				name: 'Polza AI',
				baseURL: 'https://llm.polza.ai/v1',
				hasApiKey: true,
				models: ['claude-opus', 'gpt-4o-mini'],
			},
			{
				id: 'selectel',
				name: 'Selectel',
				hasApiKey: true,
			},
			{
				id: 'nobase',
				name: 'No Base URL',
				hasApiKey: false,
				models: ['a', 'b'],
			},
			{
				id: 'brokenurl',
				name: 'Broken URL',
				hasApiKey: true,
			},
		]);
	});

	it('never emits apiKey values, env names or secret ids', () => {
		const serialized = JSON.stringify(
			viewHarnessSettings(configWithSecrets()),
		);

		expect(serialized).not.toContain('POLZA_KEY');
		expect(serialized).not.toContain('{env:');
		expect(serialized).not.toContain('sk-live-secret-key-value');
		expect(serialized).not.toContain('{lf_secrets:');
		expect(serialized).not.toContain('API_TOKEN');
		expect(serialized).not.toContain('ID}');
	});

	it('never emits URL credentials (provider baseURL, MCP url)', () => {
		const serialized = JSON.stringify(
			viewHarnessSettings(configWithSecrets()),
		);

		expect(serialized).not.toContain('user:pass@');
		expect(serialized).not.toContain('user:token@');
		expect(serialized).not.toContain('apikey=zzz');
	});

	it('redacts MCP servers to kind, command/url host and header keys', () => {
		const view = viewHarnessSettings(configWithSecrets());

		expect(view.mcpServers).toEqual([
			{
				id: 'files',
				kind: 'stdio',
				hasCommand: true,
				toolNames: 'read write',
				envKeys: ['MY_VAR'],
			},
			{
				id: 'remote',
				kind: 'http',
				hasCommand: false,
				urlHost: 'mcp.example.com',
				headerKeys: ['Authorization'],
			},
		]);
	});

	it('keeps permission floor, harness sandbox and skills', () => {
		const view = viewHarnessSettings(configWithSecrets());

		expect(view.permission).toEqual({ bash: 'deny', read: 'allow' });
		expect(view.harness).toEqual({
			denyPaths: ['.env'],
			allowedHosts: ['example.com'],
		});
		expect(view.skills).toEqual([
			{
				id: 'langflower-helper',
				name: 'Langflower helper',
				description: 'Help',
				path: '.langflower/skills/langflower-helper/SKILL.md',
			},
		]);
	});

	it('handles an empty config without throwing', () => {
		const view = viewHarnessSettings({});

		expect(view.providers).toEqual([]);
		expect(view.mcpServers).toEqual([]);
		expect(view.skills).toEqual([]);
		expect(view.defaultModel).toBeUndefined();
	});
});

describe('formatHarnessSettings', () => {
	it('renders terse lines with secrets absent', () => {
		const text = formatHarnessSettings(
			viewHarnessSettings(configWithSecrets()),
		);

		expect(text).toContain('defaultModel: polza.ai/claude-opus');
		expect(text).toContain('polza.ai: name="Polza AI"');
		expect(text).toContain('apiKey=yes');
		expect(text).toContain('models: claude-opus, gpt-4o-mini');
		expect(text).toContain('remote (http): urlHost=mcp.example.com');
		expect(text).toContain('headerKeys=[Authorization]');
		expect(text).toContain('envKeys=[MY_VAR]');
		expect(text).toContain('bash: deny');
		expect(text).toContain('langflower-helper: Langflower helper');

		expect(text).not.toContain('{env:');
		expect(text).not.toContain('sk-live-secret');
		expect(text).not.toContain('{lf_secrets:');
		expect(text).not.toContain('user:pass@');
		expect(text).not.toContain('Bearer');
	});

	it('says (none) for empty sections', () => {
		const text = formatHarnessSettings(viewHarnessSettings({}));

		expect(text).toContain('Providers (0)');
		expect(text).toContain('- (none)');
		expect(text).toContain('MCP servers (0)');
		expect(text).toContain('Skills (0)');
		expect(text).toContain('(not set)');
	});
});
