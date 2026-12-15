import { describe, expect, it } from 'vitest';
import {
	DEFAULT_PERMISSION_CONFIG,
	bashPolicy,
	clampToolPermission,
	decide,
	everyBashRuleIsAllow,
	formatPermissionDeniedText,
	isToolAlwaysDenied,
	matchPermissionPattern,
	mergePermissionConfigs,
	mergeProjectAndNodePermissions,
	permissionDetailForCall,
	permissionDetailsForCall,
	resolvePermission,
	resolvePermissionRule,
	toolFloorDecision,
	validNodePermissionOptions,
	type BashPolicy,
	type DecideResult,
} from './permission.js';

describe('matchPermissionPattern', () => {
	it('matches * and exact strings', () => {
		expect(matchPermissionPattern('*', 'anything')).toBe(true);
		expect(matchPermissionPattern('git status', 'git status')).toBe(true);
		expect(matchPermissionPattern('git status', 'git status --short')).toBe(
			false,
		);
	});

	it('matches command trailing wildcards', () => {
		expect(matchPermissionPattern('git diff*', 'git diff')).toBe(true);
		expect(matchPermissionPattern('git diff*', 'git diff HEAD')).toBe(true);
		expect(matchPermissionPattern('rm *', 'rm -rf /')).toBe(true);
		expect(matchPermissionPattern('npm test', 'npm run test')).toBe(false);
	});

	it('matches path globs', () => {
		expect(matchPermissionPattern('**/*.md', 'docs/a.md')).toBe(true);
		expect(matchPermissionPattern('**/*.md', 'a.txt')).toBe(false);
		expect(matchPermissionPattern('docs/**', 'docs/x/y.ts')).toBe(true);
		expect(matchPermissionPattern('docs/**', 'src/x.ts')).toBe(false);
	});
});

describe('resolvePermission', () => {
	it('applies safe defaults when config is missing', () => {
		expect(resolvePermission(undefined, 'read', 'src/a.ts')).toBe('allow');
		expect(resolvePermission(undefined, 'write', 'src/a.ts')).toBe('allow');
		expect(resolvePermission(undefined, 'edit', 'src/a.ts')).toBe('allow');
		expect(resolvePermission(undefined, 'create', 'src/a.ts')).toBe(
			'allow',
		);
		expect(resolvePermission(undefined, 'delete', 'src/a.ts')).toBe(
			'allow',
		);
		expect(resolvePermission(undefined, 'move', 'src/a.ts')).toBe('allow');
		expect(resolvePermission(undefined, 'bash', 'echo hi')).toBe('allow');
		expect(resolvePermission(undefined, 'background_task', '*')).toBe(
			'deny',
		);
		expect(resolvePermission(undefined, 'ask_user', 'Scope?')).toBe(
			'allow',
		);
	});

	it('uses longest matching pattern; ties prefer deny', () => {
		const config = {
			bash: {
				'*': 'ask',
				'git *': 'allow',
				'git status': 'deny',
			},
		} as const;

		expect(resolvePermission(config, 'bash', 'git status')).toBe('deny');
		expect(resolvePermission(config, 'bash', 'git diff')).toBe('allow');
		expect(resolvePermission(config, 'bash', 'npm test')).toBe('ask');
	});

	it('accepts shorthand tool decision', () => {
		expect(resolvePermission({ bash: 'ask' }, 'bash', 'npm test')).toBe(
			'ask',
		);
	});

	it('merges user rules over defaults', () => {
		expect(
			resolvePermission(
				{ write: { 'docs/**': 'allow', '*': 'deny' } },
				'write',
				'docs/a.md',
			),
		).toBe('allow');
		expect(
			resolvePermission(
				{ write: { 'docs/**': 'allow', '*': 'deny' } },
				'write',
				'src/a.ts',
			),
		).toBe('deny');
		expect(
			resolvePermission({ write: { 'docs/**': 'allow' } }, 'read', 'x'),
		).toBe('allow');
	});
});

describe('permissionDetailForCall', () => {
	it('extracts bash command and file path', () => {
		expect(permissionDetailForCall('bash', { command: 'npm test' })).toBe(
			'npm test',
		);
		expect(permissionDetailForCall('write', { path: 'docs\\a.md' })).toBe(
			'docs/a.md',
		);
		expect(
			permissionDetailForCall('ask_user', { question: 'Scope?' }),
		).toBe('Scope?');
		expect(
			permissionDetailForCall('ask_user', {
				questions: [{ prompt: 'Stack?' }],
			}),
		).toBe('Stack?');
		expect(DEFAULT_PERMISSION_CONFIG.bash).toEqual({ '*': 'allow' });
		expect(DEFAULT_PERMISSION_CONFIG.ask_user).toEqual({ '*': 'allow' });
		expect(DEFAULT_PERMISSION_CONFIG.move).toEqual({ '*': 'allow' });
		expect(DEFAULT_PERMISSION_CONFIG.sleep).toEqual({ '*': 'allow' });
		expect(DEFAULT_PERMISSION_CONFIG.background_task).toBeUndefined();
		expect(
			permissionDetailForCall('background_task', {
				mode: 'spawn',
				command: 'npm run dev',
			}),
		).toBe('npm run dev');
		expect(
			permissionDetailForCall('background_task', {
				mode: 'check',
				task_id: 'bg-1',
			}),
		).toBe('bg-1');
		expect(
			permissionDetailForCall('background_task', { mode: 'list' }),
		).toBe('*');
	});

	it('extracts sleep duration', () => {
		expect(permissionDetailForCall('sleep', { seconds: 12 })).toBe('12s');
		expect(permissionDetailForCall('sleep', {})).toBe('*');
	});

	it('extracts move from and to', () => {
		expect(
			permissionDetailsForCall('move', {
				from: 'src\\a.ts',
				to: 'lib\\a.ts',
			}),
		).toEqual(['src/a.ts', 'lib/a.ts']);
		expect(permissionDetailForCall('move', { from: 'src\\a.ts' })).toBe(
			'src/a.ts',
		);
	});
});

describe('mergePermissionConfigs', () => {
	it('lets later layers replace per-tool rules', () => {
		const merged = mergePermissionConfigs(
			{ bash: 'deny', write: 'ask' },
			{ bash: 'ask' },
		);

		expect(merged.bash).toBe('ask');
		expect(merged.write).toBe('ask');
	});
});

describe('isToolAlwaysDenied', () => {
	it('treats explicit bash deny as always-deny', () => {
		expect(isToolAlwaysDenied(undefined, 'bash')).toBe(false);
		expect(isToolAlwaysDenied({}, 'bash')).toBe(false);
		expect(isToolAlwaysDenied({ bash: 'deny' }, 'bash')).toBe(true);
		expect(isToolAlwaysDenied({ bash: 'ask' }, 'bash')).toBe(false);
		expect(
			isToolAlwaysDenied(
				{ bash: { '*': 'deny', 'npm *': 'ask' } },
				'bash',
			),
		).toBe(false);
	});

	it('does not mark unknown / wired tools as always-deny', () => {
		expect(isToolAlwaysDenied({}, 'crawl_fetch')).toBe(false);
	});

	it('treats background_task as always-deny until a config sets it', () => {
		expect(isToolAlwaysDenied(undefined, 'background_task')).toBe(true);
		expect(isToolAlwaysDenied({}, 'background_task')).toBe(true);
		expect(
			isToolAlwaysDenied({ background_task: 'ask' }, 'background_task'),
		).toBe(false);
		expect(
			isToolAlwaysDenied(
				{ background_task: { '*': 'allow' } },
				'background_task',
			),
		).toBe(false);
	});
});

describe('floor helpers', () => {
	it('clamps node choices to the project floor', () => {
		expect(clampToolPermission('ask', 'allow')).toBe('ask');
		expect(clampToolPermission('allow', 'ask')).toBe('ask');
		expect(clampToolPermission('allow', 'deny')).toBe('deny');
		expect(validNodePermissionOptions('allow')).toEqual([
			'deny',
			'ask',
			'allow',
		]);
		expect(validNodePermissionOptions('ask')).toEqual(['deny', 'ask']);
		expect(validNodePermissionOptions('deny')).toEqual([]);
		expect(toolFloorDecision({ bash: 'ask' }, 'bash')).toBe('ask');
	});

	it('merges project floor with node toolPermissions', () => {
		const merged = mergeProjectAndNodePermissions(
			{ bash: 'ask' },
			{ bash: 'allow', read: 'deny' },
		);
		expect(resolvePermission(merged, 'bash', 'ls')).toBe('ask');
		expect(resolvePermission(merged, 'read', 'a.ts')).toBe('deny');
	});

	it('keeps the floor allow for background_task so a node can enable it', () => {
		expect(toolFloorDecision(undefined, 'background_task')).toBe('allow');

		const enabled = mergeProjectAndNodePermissions(undefined, {
			background_task: 'allow',
		});
		expect(resolvePermission(enabled, 'background_task', '*')).toBe(
			'allow',
		);

		const projectDenied = mergeProjectAndNodePermissions(
			{ background_task: 'deny' },
			{ background_task: 'allow' },
		);
		expect(resolvePermission(projectDenied, 'background_task', '*')).toBe(
			'deny',
		);

		expect(
			resolvePermission(
				mergeProjectAndNodePermissions(undefined, {}),
				'background_task',
				'*',
			),
		).toBe('deny');
	});
});

describe('formatPermissionDeniedText', () => {
	it('explains how to enable the tool', () => {
		expect(formatPermissionDeniedText('bash', 'ls')).toMatch(
			/toolPermissions|permission\.bash|langflower\.jsonc/i,
		);
	});
});

describe('DEFAULT_PERMISSION_CONFIG', () => {
	it('allows all builtins by default', () => {
		expect(DEFAULT_PERMISSION_CONFIG.bash).toEqual({ '*': 'allow' });
		expect(DEFAULT_PERMISSION_CONFIG.delete).toEqual({ '*': 'allow' });
	});
});

describe('resolvePermissionRule', () => {
	it('names the longest matching pattern', () => {
		expect(
			resolvePermissionRule(
				{ bash: { '*': 'ask', 'git status': 'deny' } },
				'bash',
				'git status',
			),
		).toEqual({ decision: 'deny', pattern: 'git status' });
	});
});

describe('bashPolicy', () => {
	it('treats allow plus a Foreman as ask LLM, and ask as the person', () => {
		expect(bashPolicy({ bash: 'allow' }, true)).toBe('ask-llm');
		expect(bashPolicy({ bash: 'allow' }, false)).toBe('allow');
		expect(bashPolicy({ bash: 'ask' }, true)).toBe('ask-human');
		expect(bashPolicy({ bash: 'deny' }, false)).toBe('deny');
		expect(everyBashRuleIsAllow({ bash: 'allow' })).toBe(true);
		expect(
			everyBashRuleIsAllow({ bash: { '*': 'deny', 'git *': 'allow' } }),
		).toBe(false);
	});
});

describe('decide', () => {
	const text = (
		caller: BashPolicy | 'none',
		callee: BashPolicy,
	): DecideResult =>
		decide({
			kind: 'text',
			permission:
				callee === 'deny'
					? { bash: 'deny' }
					: callee === 'ask-human'
						? { bash: 'ask' }
						: { bash: 'allow' },
			command: 'git status',
			...(callee === 'ask-llm'
				? { foremanNodeId: 'callee-foreman' }
				: {}),
			...(caller === 'none'
				? {}
				: {
						caller: {
							policy: caller,
							...(caller === 'ask-llm'
								? { foremanNodeId: 'caller-foreman' }
								: {}),
						},
					}),
		});

	const who = (result: DecideResult): string => {
		if (result.outcome === 'allow') {
			return 'allow';
		}
		if (result.outcome === 'refuse') {
			return 'deny';
		}
		return result.answerer.kind === 'person'
			? 'ask-human'
			: result.answerer.nodeId;
	};

	it.each([
		['deny', 'deny', 'deny'],
		['deny', 'ask-human', 'deny'],
		['deny', 'ask-llm', 'deny'],
		['deny', 'allow', 'deny'],
		['ask-human', 'deny', 'deny'],
		['ask-human', 'ask-human', 'ask-human'],
		['ask-human', 'ask-llm', 'callee-foreman'],
		['ask-human', 'allow', 'allow'],
		['ask-llm', 'deny', 'deny'],
		['ask-llm', 'ask-human', 'caller-foreman'],
		['ask-llm', 'ask-llm', 'caller-foreman'],
		['ask-llm', 'allow', 'caller-foreman'],
		['allow', 'deny', 'deny'],
		['allow', 'ask-human', 'ask-human'],
		['allow', 'ask-llm', 'callee-foreman'],
		['allow', 'allow', 'allow'],
		['none', 'deny', 'deny'],
		['none', 'ask-human', 'ask-human'],
		['none', 'ask-llm', 'callee-foreman'],
		['none', 'allow', 'allow'],
	] as const)('caller %s × callee %s → %s', (caller, callee, expected) => {
		expect(who(text(caller, callee))).toBe(expected);
	});

	it('allows a safe call and a workflow call that is not from deny', () => {
		expect(decide({ kind: 'safe' }).outcome).toBe('allow');
		expect(
			decide({
				kind: 'workflow-call',
				caller: { policy: 'ask-llm', foremanNodeId: 'f' },
			}).outcome,
		).toBe('allow');
		expect(
			decide({ kind: 'workflow-call', caller: { policy: 'deny' } })
				.outcome,
		).toBe('refuse');
	});

	it('refuses a no-text launch unless every bash rule is allow', () => {
		expect(
			decide({ kind: 'no-text', permission: { bash: 'allow' } }).outcome,
		).toBe('allow');
		expect(
			decide({ kind: 'no-text', permission: { bash: 'ask' } }).outcome,
		).toBe('refuse');
	});

	it('names the matched pattern on a refusal', () => {
		expect(
			decide({
				kind: 'text',
				permission: { bash: { '*': 'allow', 'rm *': 'deny' } },
				command: 'rm -rf x',
			}),
		).toEqual({ outcome: 'refuse', rule: 'bash', pattern: 'rm *' });
	});
});
