import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { expectNoFindings } from './assertions.js';
import {
	checkFrontmatter,
	checkPlacement,
	checkReachable,
	checkSize,
} from './rules/layout.js';

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../..',
);

describe('docs layout on the repo', () => {
	it('placement', () => {
		expectNoFindings(checkPlacement(ROOT));
	});

	it('frontmatter', () => {
		expectNoFindings(checkFrontmatter(ROOT));
	});

	it('reachable', () => {
		expectNoFindings(checkReachable(ROOT));
	});

	it('size', () => {
		expectNoFindings(checkSize(ROOT));
	});
});
