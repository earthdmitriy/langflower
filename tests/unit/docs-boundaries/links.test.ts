import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { expectNoFindings } from './assertions.js';
import {
	checkCodeRefs,
	checkLinkDirection,
	checkLinks,
} from './rules/links.js';

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../..',
);

describe('docs links on the repo', () => {
	it('links', () => {
		expectNoFindings(checkLinks(ROOT));
	});

	it('code-refs', () => {
		expectNoFindings(checkCodeRefs(ROOT));
	});

	it('link-direction', () => {
		expectNoFindings(checkLinkDirection(ROOT));
	});
});
