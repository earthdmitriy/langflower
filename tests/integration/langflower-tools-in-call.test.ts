import fs from 'node:fs/promises';
import path from 'node:path';
import {
	runWorkflowCall,
	type WorkflowCallRequest,
} from '@langflower/server/workflow-call';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	createTempProject,
	removeTempProject,
	writeWorkflowDocument,
	writeWorkflowDocument as writeDoc,
} from './helpers/temp-project.js';
import {
	chatInputNode,
	edge,
	fakeLlmNode,
	finishNode,
	savePayload,
	scenarioMetadata,
} from './helpers/workflow-scenario-builders.js';
import { toolLogText } from './helpers/tool-log-text.js';

/**
 * The called workflow's own Langflower Tools wire is the bus. A parent does
 * not copy its wire onto a child. The tools act on the called workflow.
 */

/** A `common-langflower-tools` pack, wired into an agent's `tools`. */
const langflowerToolsNode = (id: string, y: number) => ({
	id,
	type: 'common-langflower-tools',
	params: {},
	inputs: {},
	ui: { position: { x: 280, y }, label: 'Langflower Tools' },
});

/**
 * Chat Input → agent (scripted tool turns, Langflower Tools wired) → Finish.
 * `withTools` off leaves the agent without the pack, so the inventory has no
 * Langflower tools at all.
 */
const childWorkflow = (
	workflowId: string,
	turns: readonly unknown[],
	withTools = true,
): ReturnType<typeof savePayload> =>
	savePayload(
		workflowId,
		scenarioMetadata(workflowId),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			fakeLlmNode(
				'agent',
				{ x: 560, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					maxIterations: 6,
					scriptedToolTurns: turns,
				},
			),
			finishNode('done', { x: 840, y: 0 }),
			...(withTools ? [langflowerToolsNode('lf', 200)] : []),
		],
		[
			edge('e-goal', 'goal', 'text', 'agent', 'userPrompt'),
			edge('e-done', 'agent', 'response', 'done', 'value'),
			...(withTools
				? [edge('e-tools', 'lf', 'tools', 'agent', 'tools')]
				: []),
		],
	);

/**
 * Chat Input → agent (scripted, calling `target`) → Workflow call → Finish.
 * `consent` wires Langflower Tools into the parent agent, which is what lets
 * the call pass them on (ADR-048) — the node reads the agent's live wiring.
 */
const parentWorkflow = (
	workflowId: string,
	target: string,
	toolName: string,
	consent: boolean,
): ReturnType<typeof savePayload> =>
	savePayload(
		workflowId,
		scenarioMetadata(workflowId),
		[
			chatInputNode('goal', { x: 0, y: 0 }),
			fakeLlmNode(
				'agent',
				{ x: 280, y: 0 },
				{
					tokenDelayMs: 0,
					rolePreset: 'custom',
					maxIterations: 5,
					scriptedToolTurns: [
						{
							toolCalls: [
								{
									name: toolName,
									arguments: { task: 'inspect the workflow' },
								},
							],
						},
						{ text: 'parent done' },
					],
				},
			),
			{
				id: 'handle',
				type: 'common-workflow-call',
				params: {},
				inputs: { workflowId: target, name: toolName },
				ui: {
					position: { x: 280, y: 200 },
					label: 'Workflow call',
				},
			},
			finishNode('done', { x: 560, y: 0 }),
			...(consent ? [langflowerToolsNode('lf', 400)] : []),
		],
		[
			edge('e-goal', 'goal', 'text', 'agent', 'userPrompt'),
			edge('e-tool', 'handle', 'tool', 'agent', 'tools'),
			edge('e-done', 'agent', 'response', 'done', 'value'),
			...(consent
				? [edge('e-tools', 'lf', 'tools', 'agent', 'tools')]
				: []),
		],
	);

/** The tool results an agent read, from its session feed. */
const toolResults = async (
	projectDir: string,
	workflowId: string,
	sessionLabel: string,
	tool: string,
): Promise<string[]> => {
	const feed = await fs.readFile(
		path.join(
			projectDir,
			'.langflower',
			'sessions',
			workflowId,
			`${sessionLabel}.feed.jsonl`,
		),
		'utf8',
	);
	return feed
		.split('\n')
		.filter((line) => line.startsWith('['))
		.map((line): unknown => JSON.parse(line))
		.flatMap((frame) =>
			Array.isArray(frame) &&
			frame[2] === 'toolLog' &&
			typeof frame[3] === 'object' &&
			frame[3] !== null &&
			'value' in frame[3]
				? [toolLogText(frame[3].value)]
				: [],
		)
		.filter((text) => text.startsWith(`← ${tool}: `))
		.map((text) => text.slice(`← ${tool}: `.length));
};

describe('Langflower Tools inside a called workflow', () => {
	let projectDir: string;
	const call = (
		workflowId: string,
		overrides: Partial<WorkflowCallRequest> = {},
	) =>
		runWorkflowCall({
			projectDir,
			workflowId,
			input: { kind: 'task', text: 'Do the task' },
			keepSession: true,
			allowTools: [],
			timeoutMs: 20_000,
			quietMs: 300,
			...overrides,
		});

	beforeAll(async () => {
		projectDir = await createTempProject();
		// The called workflow: its agent holds Langflower Tools and lists the
		// workflows, then edits ITS OWN graph.
		await writeWorkflowDocument(
			projectDir,
			childWorkflow('inner', [
				{
					toolCalls: [
						{ name: 'list_workflows', arguments: {} },
						{
							name: 'edit_workflow',
							arguments: {
								workflow: 'current',
								edits: [
									{
										op: 'addNode',
										ref: 'extra',
										type: 'common-string',
										label: 'Added inside',
									},
								],
							},
						},
					],
				},
				{ text: 'child done' },
			]),
		);
		// A workflow call whose own call is nested, to prove the route holds.
		await writeDoc(
			projectDir,
			childWorkflow('nested-child', [{ text: 'nested answer' }]),
		);
		await writeDoc(
			projectDir,
			childWorkflow('nested-inner', [
				{
					toolCalls: [{ name: 'list_workflows', arguments: {} }],
				},
				{ text: 'nested done' },
			]),
		);
		await writeDoc(
			projectDir,
			parentWorkflow('parent', 'inner', 'child', true),
		);
	});

	afterAll(async () => {
		await removeTempProject(projectDir);
	});

	it('gives a called workflow the tools its own graph wires', async () => {
		const outcome = await call('inner');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('child done');
		const [list] = await toolResults(
			projectDir,
			'inner',
			String(outcome.sessionLabel),
			'list_workflows',
		);
		expect(list).toContain('inner');
		expect(list).not.toContain('headless workflow call');
	}, 40_000);

	it('gives an inner agent the tools when the calling agent holds them', async () => {
		const outcome = await call('parent');

		expect(outcome.status).toBe('finished');
		expect(outcome.result).toBe('parent done');

		const childSession = await fs
			.readdir(path.join(projectDir, '.langflower', 'sessions', 'inner'))
			.then((files) =>
				files.filter((file) => file.endsWith('.json')).sort(),
			)
			// The run this test just made is the newest session of `inner`.
			.then((files) => files.at(-1));
		const label = String(childSession).replace(/\.json$/, '');
		const [listed] = await toolResults(
			projectDir,
			'inner',
			label,
			'list_workflows',
		);

		// The tools answered for the called workflow, not with a refusal.
		expect(listed).toContain('inner');
		expect(listed).not.toContain('headless workflow call');
	}, 40_000);

	it('writes an inner edit to the called workflow’s own file', async () => {
		const saved = await fs.readFile(
			path.join(projectDir, '.langflower', 'workflows', 'inner.json'),
			'utf8',
		);

		expect(saved).toContain('Added inside');
	}, 30_000);

	it('leaves the open workflow of a call untouched when it edits another', async () => {
		const saved = await fs.readFile(
			path.join(projectDir, '.langflower', 'workflows', 'parent.json'),
			'utf8',
		);

		expect(saved).not.toContain('Added inside');
	}, 30_000);
});
