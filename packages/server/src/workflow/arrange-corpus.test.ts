import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCommonReactiveNode } from '@langflower/common-nodes';
import type { WorkflowPersistedGraph } from '@langflower/shared/types/langflower-workflow';
import { arrangeWorkflow } from '@langflower/shared/workflow/arrange/arrange-workflow';
import type {
	ArrangeCatalog,
	ArrangeResult,
} from '@langflower/shared/workflow/arrange/arrange-types';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../../..',
);

const WORKFLOW_DIRS = [
	'.langflower/workflows',
	'demo-project/.langflower/workflows',
	'packages/server/skeleton/workflows',
];

type Sample = { readonly name: string; readonly graph: WorkflowPersistedGraph };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const trackedWorkflows = (): ReadonlySet<string> => {
	const listed = execFileSync('git', ['ls-files', '--', ...WORKFLOW_DIRS], {
		cwd: ROOT,
		encoding: 'utf8',
	});
	return new Set(
		listed
			.split(/\r?\n/)
			.map((line) => line.trim().replaceAll('\\', '/'))
			.filter((line) => line.endsWith('.json')),
	);
};

const loadSamples = (): readonly Sample[] => {
	const tracked = trackedWorkflows();
	return WORKFLOW_DIRS.flatMap((dir) => {
		const absolute = path.join(ROOT, dir);
		return readdirSync(absolute)
			.filter(
				(file) =>
					file.endsWith('.json') &&
					!file.startsWith('probe-') &&
					tracked.has(`${dir}/${file}`),
			)
			.flatMap((file): readonly Sample[] => {
				const parsed: unknown = JSON.parse(
					readFileSync(path.join(absolute, file), 'utf8'),
				);
				if (!isRecord(parsed) || !isRecord(parsed['graph'])) {
					return [];
				}
				return [
					{
						name: `${dir}/${file}`,
						// Fixture files are the persisted shape by definition.
						graph: parsed['graph'] as WorkflowPersistedGraph,
					},
				];
			});
	});
};

const catalogFor = (graph: WorkflowPersistedGraph): ArrangeCatalog =>
	new Map(
		graph.nodes.flatMap((node) => {
			const definition = getCommonReactiveNode(node.type);
			return definition === undefined
				? []
				: ([[node.type, definition]] as const);
		}),
	);

const arrangedGraph = (result: ArrangeResult): WorkflowPersistedGraph => {
	if (!result.ok) {
		throw new Error(result.message);
	}
	return result.graph;
};

describe('arrangeWorkflow on shipped workflows', () => {
	const samples = loadSamples();

	it('finds the shipped workflows', () => {
		expect(samples.length).toBeGreaterThan(10);
	});

	it.each(samples.map((sample) => [sample.name, sample] as const))(
		'%s: overlap-free and idempotent',
		(_name, sample) => {
			const catalog = catalogFor(sample.graph);
			const first = arrangeWorkflow(sample.graph, catalog);
			expect(first.ok).toBe(true);
			if (!first.ok) {
				return;
			}

			expect(first.report.after.overlaps).toBe(0);

			const second = arrangeWorkflow(arrangedGraph(first), catalog);
			expect(arrangedGraph(second)).toEqual(arrangedGraph(first));
		},
	);

	it('cuts modelled wire crossings across the corpus by at least a third', () => {
		const totals = samples.reduce(
			(sum, sample) => {
				const result = arrangeWorkflow(
					sample.graph,
					catalogFor(sample.graph),
				);
				return result.ok
					? {
							before: sum.before + result.report.before.crossings,
							after: sum.after + result.report.after.crossings,
						}
					: sum;
			},
			{ before: 0, after: 0 },
		);
		expect(totals.after).toBeLessThanOrEqual(totals.before * 0.67);
	});

	it('moves nodes on every workflow, even when the hand layout scores better', () => {
		for (const sample of samples) {
			const result = arrangeWorkflow(
				sample.graph,
				catalogFor(sample.graph),
			);
			expect(
				result.ok && result.report.movedNodeIds.length,
				sample.name,
			).toBeGreaterThan(0);
		}
	});
});
