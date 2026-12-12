/**
 * Allowlist for which `langflowerWsConfig` keys become MCP tools.
 * Namespace is `workflow.*` / `workflowSession.*` / `runner.*` —
 * `editor.*` never matches (see {@link ACTION_INTENT_ALLOWLIST}). `workflow.*` does not match `workflowSession.*`
 * (`*` still requires the dot after `workflow`).
 */

export const ACTION_NAMESPACE_GLOBS = [
	'workflow.*',
	'workflowSession.*',
	'runner.*',
] as const;

/**
 * Individual intents outside the namespaces above that agents may call.
 * `editor.arrange.requested` is payload-free and only moves nodes (positions),
 * so it is safe to expose; other `editor.*` intents stay internal.
 */
export const ACTION_INTENT_ALLOWLIST = ['editor.arrange.requested'] as const;

/**
 * Server→client events agents may wait on / read via observe tools.
 * Curated: bootstrap + workflow + runner telemetry needed for observe/run.
 * `editor.updateNodes` is the confirmation for `editor.arrange.requested`
 * (moved nodes, or `[]` when nothing moved). It is not a canvas-edit tool.
 */
export const OBSERVE_EVENT_KEYS = [
	'session.ready',
	'session.state.snapshot',
	'runner.snapshot',
	'executionFeed.snapshot',
	'toolConfig.snapshot',
	'workflow.list.snapshot',
	'workflow.current.snapshot',
	'workflow.load.failed',
	'workflowSession.list.snapshot',
	'workflowSession.current.snapshot',
	'workflowSession.action.failed',
	'workflow.currentStatus.snapshot',
	'langflower.config.snapshot',
	'palette.snapshot',
	'customPalette.snapshot',
	'langflower.models.catalog.snapshot',
	'runner.started',
	'runner.startNode.started',
	'runner.resume.started',
	'runner.resume.failed',
	'runner.start.failed',
	'runner.interrupted',
	'runner.port',
	'runner.done',
	'runner.permission.ask',
	'runner.permission.accepted',
	'runner.askUser.ask',
	'runner.askUser.accepted',
	'editor.updateNodes',
] as const;

export type ObserveEventKey = (typeof OBSERVE_EVENT_KEYS)[number];
