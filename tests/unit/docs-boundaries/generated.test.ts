import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { expectNoFindings } from './assertions.js';
import { checkGenerated, checkSync } from './rules/generated.js';

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../..',
);

describe('generated docs on the repo', () => {
	it('generated', () => {
		expectNoFindings(checkGenerated(ROOT));
	});

	it('sync', () => {
		expectNoFindings(checkSync(ROOT));
	});
});
