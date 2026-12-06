import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../../../..',
);

const workflowDirs = [
	path.join(repoRoot, 'packages/server/skeleton/workflows'),
	path.join(repoRoot, 'demo-project/.langflower/workflows'),
] as const;

type WorkflowNode = {
	readonly id: string;
	readonly type: string;
};

type WorkflowEdge = {
	readonly edgeId: string;
	readonly fromNodeId: string;
	readonly fromPort: readonly [string, number];
	readonly toPort: readonly [string, number];
};

type WorkflowFile = {
	readonly filePath: string;
	readonly nodes: readonly WorkflowNode[];
	readonly edges: readonly WorkflowEdge[];
};

const loadWorkflows = async (): Promise<readonly WorkflowFile[]> => {
	const files: WorkflowFile[] = [];

	for (const dir of workflowDirs) {
		const names = (await fs.readdir(dir)).filter((name) =>
			name.endsWith('.json'),
		);

		for (const name of names) {
			const filePath = path.join(dir, name);
			const document = JSON.parse(
				await fs.readFile(filePath, 'utf8'),
			) as {
				graph: {
					nodes: readonly WorkflowNode[];
					edges: readonly WorkflowEdge[];
				};
			};
			files.push({
				filePath,
				nodes: document.graph.nodes,
				edges: document.graph.edges,
			});
		}
	}

	return files;
};

const nodeType = (workflow: WorkflowFile, nodeId: string): string | undefined =>
	workflow.nodes.find((node) => node.id === nodeId)?.type;

const sourceLabel = (filePath: string): string => {
	const rootName = filePath.includes(`${path.sep}skeleton${path.sep}`)
		? 'skeleton'
		: 'demo';
	return `${rootName}/${path.basename(filePath)}`;
};

describe('skeleton and demo user-turn edges', async () => {
	it.each(
		(await loadWorkflows()).map((workflow) => ({
			label: sourceLabel(workflow.filePath),
			workflow,
		})),
	)(
		'$label wires Chat Input message to userPrompt and string fan-out from text',
		({ workflow }) => {
			for (const edge of workflow.edges) {
				const type = nodeType(workflow, edge.fromNodeId);

				if (type !== 'common-chat-input') {
					if (
						type === 'common-chat-loop' &&
						edge.fromPort[0] === 'feedback'
					) {
						expect(edge.toPort[0]).toBe('feedback');
					}
					continue;
				}

				if (edge.fromPort[0] === 'message') {
					const isValidConnection =
						edge.toPort[0] == 'userPrompt' ||
						edge.toPort[0] == 'task' ||
						edge.toPort[0] == 'assignment';
					expect(isValidConnection).toBe(true);
					continue;
				}

				expect(edge.fromPort[0]).toBe('text');
				expect(edge.toPort[0]).not.toBe('userPrompt');
			}
		},
	);
});
