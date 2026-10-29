import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const workflowsDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../skeleton/workflows',
);

type PatternWorkflow = {
	readonly metadata: { readonly name: string };
	readonly graph: {
		readonly nodes: readonly {
			readonly id: string;
			readonly type: string;
			readonly inputs: Readonly<Record<string, unknown>>;
		}[];
		readonly edges: readonly {
			readonly fromNodeId: string;
			readonly toNodeId: string;
		}[];
	};
};

const loadPatterns = async (): Promise<
	readonly { readonly file: string; readonly document: PatternWorkflow }[]
> => {
	const names = (await fs.readdir(workflowsDir)).filter(
		(name) => name.startsWith('pattern-') && name.endsWith('.json'),
	);

	return Promise.all(
		names.map(async (file) => ({
			file,
			document: JSON.parse(
				await fs.readFile(path.join(workflowsDir, file), 'utf8'),
			) as PatternWorkflow,
		})),
	);
};

describe('skeleton pattern workflows', () => {
	it('ships at least one pattern', async () => {
		expect((await loadPatterns()).length).toBeGreaterThan(0);
	});

	it('names every pattern workflow "Pattern - …"', async () => {
		for (const { file, document } of await loadPatterns()) {
			expect(document.metadata.name, file).toMatch(/^Pattern - \S/);
		}
	});

	it('carries a manual: a non-empty common-hint note', async () => {
		for (const { file, document } of await loadPatterns()) {
			const notes = document.graph.nodes
				.filter((node) => node.type === 'common-hint')
				.map((node) => node.inputs['note']);

			expect(
				notes.some(
					(note) =>
						typeof note === 'string' && note.trim().length > 0,
				),
				file,
			).toBe(true);
		}
	});

	it('only wires nodes that exist', async () => {
		for (const { file, document } of await loadPatterns()) {
			const ids = new Set(document.graph.nodes.map((node) => node.id));

			for (const edge of document.graph.edges) {
				expect(ids.has(edge.fromNodeId), file).toBe(true);
				expect(ids.has(edge.toNodeId), file).toBe(true);
			}
		}
	});
});
