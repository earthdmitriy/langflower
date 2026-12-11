import type { CustomPaletteSnapshotPayload } from '@langflower/shared/types/langflower-custom-palette.js';
import type {
	RunnerPermissionAskPayload,
	RunnerPermissionReplyPayload,
} from '@langflower/shared/types/langflower-config.js';
import type { WorkflowPersistedGraph } from '@langflower/shared/types/langflower-workflow.js';
import type { WorkflowNodePersisted } from '@langflower/shared/types/langflower-workflow.js';

/**
 * What the Langflower Tools intents need from their host. The editor bridge
 * answers with bus round trips and `editor.*` broadcasts; a workflow call's
 * inner run answers with the called workflow only (no bridge, no canvas).
 */
export type WorkflowToolsSurface = {
	/** Compile `.langflower/nodes/` packs now and swap this session's instances. */
	readonly compilePacks: (
		force: boolean,
	) => Promise<CustomPaletteSnapshotPayload>;
	/** Arrange the session's canvas; resolves with the nodes that moved. */
	readonly arrangeCanvas: () => Promise<readonly WorkflowNodePersisted[]>;
	/**
	 * Where `workflow: "current"` edits land. `canvas`: the open document,
	 * left unsaved for the user (the editor bridge broadcasts every change).
	 * `file`: saved to the workflow file at once, because nobody is there to
	 * save it (a called workflow).
	 */
	readonly openTarget: 'canvas' | 'file';
	/** The open document changed: every open tab follows. */
	readonly openChanged: (before: WorkflowPersistedGraph) => void;
	/** The workflow catalog changed (a file was written or created). */
	readonly catalogChanged: () => Promise<void>;
	/** A CLI node's `bash` ask, reaching the person who can answer it. */
	readonly emitPermissionAsk: (payload: RunnerPermissionAskPayload) => void;
	readonly emitPermissionAccepted: (
		payload: RunnerPermissionReplyPayload,
	) => void;
	/**
	 * Open another workflow with a fresh session, which stops this run. The
	 * editor bridge has it; a headless run (CLI, workflow call) has no editor
	 * to switch, so a call refuses `activate_workflow`.
	 */
	readonly activate?: (workflowId: string) => void;
};

/** Empty document used when a session has no open workflow yet. */
export const emptyWorkflowGraph = (): WorkflowPersistedGraph => ({
	viewport: { x: 0, y: 0, scale: 1 },
	nodes: [],
	edges: [],
});
