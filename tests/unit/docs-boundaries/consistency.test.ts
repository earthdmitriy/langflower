import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { expectNoFindings } from './assertions.js';
import { CONSISTENCY_RULES } from './rules/consistency.js';

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../..',
);

describe('docs consistency on the repo', () => {
	for (const [ruleId, rule] of Object.entries(CONSISTENCY_RULES)) {
		it(ruleId, () => {
			expectNoFindings(rule(ROOT));
		});
	}
});
