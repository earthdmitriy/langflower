import {
	AfterViewInit,
	afterNextRender,
	ChangeDetectionStrategy,
	Component,
	computed,
	DestroyRef,
	ElementRef,
	inject,
	Injector,
	input,
	untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import type { EditorPasteRequestedPayload } from '@langflower/shared/types/langflower-editor';
import type { PaletteConfigPayload } from '@langflower/shared/types/langflower-palette';
import type { WorkflowPersistedGraph } from '@langflower/shared/types/langflower-workflow';
import {
	isLiveToolWire,
	isSelfContainedToolPack,
} from '@langflower/shared/workflow/live-tool-edit';
import type { NodeId } from '@langflower/runtime';
import {
	ClipboardPastedEvent,
	EdgeDrawEndedEvent,
	initializeModel,
	NgDiagramBackgroundComponent,
	NgDiagramComponent,
	NgDiagramConfig,
	NgDiagramEdgeTemplateMap,
	NgDiagramMinimapComponent,
	NgDiagramModelService,
	NgDiagramNodeService,
	NgDiagramNodeTemplateMap,
	NgDiagramSelectionService,
	NgDiagramService,
	NgDiagramViewportService,
	NodeDragEndedEvent,
	NodeResizeEndedEvent,
	provideNgDiagram,
	SelectionChangedEvent,
	SelectionRemovedEvent,
	type Edge,
	type Node,
} from 'ng-diagram';
import { Observable, ObservedValueOf } from 'rxjs';
import {
	debounceTime,
	distinctUntilChanged,
	filter,
	skip,
} from 'rxjs/operators';
import { LfHoverTipComponent } from '../../../components/lf-hover-tip.component';
import {
	gateCanvasViewportPublish,
	sameCanvasViewport,
} from '../utils/canvas-viewport-sync.js';
import {
	fromInputPortId,
	fromOutputPortId,
	splitSlotHandle,
} from '../../../diagram/diagram-port-id.js';
import {
	persistedEdgeToDiagram,
	persistedNodeToDiagram,
	portsConfigForType,
	type LfNodeData,
} from '../../../services/bridge-diagram.js';
import { paletteByType } from '../../../services/execution-catalog.js';
import { LangflowerBridgeService } from '../../../services/langflower-bridge.service';
import { LiveEditService } from '../../../services/live-edit.service';
import { WorkflowExecutionService } from '../../../services/workflow-execution.service';
import {
	PALETTE_DRAG_ANCHOR_OFFSET_PX,
	PALETTE_DRAG_MIME,
} from '../../../diagram/palette-drag.js';
import { NodeContentMinSizeService } from '../services/node-content-min-size.service.js';
import { createBackEdgeAwareOrthogonalRouting } from '../utils/back-edge-aware-orthogonal-routing.js';
import { getBuiltinOrthogonalRouting } from '../utils/get-builtin-orthogonal-routing.js';
import { withDefaultDropSize } from '../utils/default-canvas-size.js';
import { LfEdgeChromeComponent } from './lf-edge-chrome.component.js';
import { LfNodeComponent } from './lf-node.component.js';

type AddEdgeRequestedPayload = {
	readonly fromNodeId: NodeId;
	readonly fromPort: readonly [string, number];
	readonly toNodeId: NodeId;
	readonly toPort: readonly [string, number];
};

/**
 * Composer step: parse draw-ended ports into a server addEdge intent.
 * Returns null when ports are incomplete.
 */
const buildAddEdgeIntentFromDrawEnded = (
	event: EdgeDrawEndedEvent,
): AddEdgeRequestedPayload | null => {
	if (event.edge === undefined) {
		return null;
	}

	const sourcePort = event.sourcePort ?? event.edge.sourcePort;
	const targetPort = event.targetPort ?? event.edge.targetPort;

	if (sourcePort === undefined || targetPort === undefined) {
		return null;
	}

	const fromHandle = splitSlotHandle(fromOutputPortId(sourcePort));
	const toHandle = splitSlotHandle(fromInputPortId(targetPort));

	return {
		fromNodeId: event.edge.source as NodeId,
		fromPort: [fromHandle.basePortId, fromHandle.slotIndex],
		toNodeId: event.edge.target as NodeId,
		toPort: [toHandle.basePortId, toHandle.slotIndex],
	};
};

/** Composer: strip-ready paste batch from ng-diagram optimistic clones. */
const buildPasteRequestedFromClipboard = (
	event: ClipboardPastedEvent,
): EditorPasteRequestedPayload => {
	const nodes = event.nodes.map((node) => {
		const data = node.data as LfNodeData;
		const width = node.size?.width ?? data.ui.position.width;
		const height = node.size?.height ?? data.ui.position.height;

		return {
			clientId: node.id,
			type: data.type,
			position: {
				x: node.position.x,
				y: node.position.y,
				...(width !== undefined ? { width } : {}),
				...(height !== undefined ? { height } : {}),
			},
			params: data.params,
			inputs: data.inputs,
			...(data.ui.label !== undefined ? { label: data.ui.label } : {}),
		};
	});

	const pastedNodeIds = new Set(nodes.map((node) => node.clientId));

	const edges = event.edges.flatMap((edge) => {
		if (
			!pastedNodeIds.has(edge.source) ||
			!pastedNodeIds.has(edge.target) ||
			edge.sourcePort === undefined ||
			edge.targetPort === undefined
		) {
			return [];
		}

		const fromHandle = splitSlotHandle(fromOutputPortId(edge.sourcePort));
		const toHandle = splitSlotHandle(fromInputPortId(edge.targetPort));

		return [
			{
				fromClientId: edge.source,
				fromPort: [
					fromHandle.basePortId,
					fromHandle.slotIndex,
				] as const,
				toClientId: edge.target,
				toPort: [toHandle.basePortId, toHandle.slotIndex] as const,
			},
		];
	});

	return { nodes, edges };
};

/** Margin kept around the nodes by the "Fit to nodes" control. */
const FIT_TO_NODES_PADDING_PX = 24;

@Component({
	selector: 'lf-flow-canvas',
	standalone: true,
	imports: [
		NgDiagramComponent,
		NgDiagramBackgroundComponent,
		NgDiagramMinimapComponent,
		LfHoverTipComponent,
	],
	providers: [provideNgDiagram()],
	template: `
		<div
			class="relative h-full w-full"
			(dragover)="hostHandlers.handleDragOver($event)"
			(drop)="hostHandlers.handleDrop($event)"
		>
			@if (modelAdapter(); as modelAdapter) {
				<ng-diagram
					class="block h-full w-full "
					style="background: transparent"
					[model]="modelAdapter"
					[config]="config"
					[nodeTemplateMap]="nodeTemplateMap"
					[edgeTemplateMap]="edgeTemplateMap"
					(diagramInit)="handlers.handleDiagramInit()"
					(nodeDragEnded)="handlers.handleNodeDragEnded($event)"
					(nodeResizeEnded)="handlers.handleNodeResizeEnded($event)"
					(edgeDrawEnded)="handlers.handleEdgeDrawEnded($event)"
					(clipboardPasted)="handlers.handleClipboardPasted($event)"
					(selectionRemoved)="handlers.handleSelectionRemoved($event)"
					(selectionChanged)="handlers.handleSelectionChanged($event)"
				>
					<ng-diagram-background type="dots" />
					<ng-diagram-minimap position="bottom-left" />
				</ng-diagram>
				<div
					class="pointer-events-auto absolute bottom-2 right-2 z-10 flex items-center gap-1"
				>
					@if (isRunning()) {
						<lf-hover-tip
							[tip]="
								liveEdit.unlocked()
									? 'Lock live edit'
									: 'Unlock live edit: add and connect agent tools, rename nodes and change input values while running'
							"
							side="top"
							align="center"
						>
							<button
								type="button"
								class="rounded p-1 text-zinc-500 transition hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
								#liveEditButton
								aria-label="Unlock live edit"
								[attr.aria-pressed]="liveEdit.unlocked()"
								(click)="
									liveEdit.toggle(); liveEditButton.blur()
								"
							>
								<svg
									viewBox="0 0 20 20"
									class="h-4 w-4"
									fill="none"
									stroke="currentColor"
									stroke-width="1.5"
									stroke-linecap="round"
									stroke-linejoin="round"
									aria-hidden="true"
								>
									<rect
										x="4"
										y="9"
										width="12"
										height="8"
										rx="1"
									/>
									<path
										[attr.d]="
											liveEdit.unlocked()
												? 'M7 9V6a3 3 0 0 1 5.8-1'
												: 'M7 9V6a3 3 0 0 1 6 0v3'
										"
									/>
								</svg>
							</button>
						</lf-hover-tip>
					}
					<lf-hover-tip
						[tip]="
							isRunning()
								? 'Arrange nodes (unavailable while running)'
								: 'Arrange nodes'
						"
						side="top"
						align="center"
					>
						<button
							type="button"
							class="rounded p-1 text-zinc-500 transition hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-zinc-500 dark:text-zinc-400 dark:hover:text-zinc-100"
							#arrangeButton
							aria-label="Arrange nodes"
							[disabled]="isRunning()"
							(click)="
								hostHandlers.handleArrange();
								arrangeButton.blur()
							"
						>
							<svg
								viewBox="0 0 20 20"
								class="h-4 w-4"
								fill="none"
								stroke="currentColor"
								stroke-width="1.5"
								stroke-linecap="round"
								stroke-linejoin="round"
								aria-hidden="true"
							>
								<rect
									x="2.5"
									y="3"
									width="5"
									height="4"
									rx="1"
								/>
								<rect
									x="12.5"
									y="3"
									width="5"
									height="4"
									rx="1"
								/>
								<rect
									x="7.5"
									y="13"
									width="5"
									height="4"
									rx="1"
								/>
								<path d="M5 7v2.5h10V7M10 9.5V13" />
							</svg>
						</button>
					</lf-hover-tip>
					<lf-hover-tip tip="Fit to nodes" side="left" align="center">
						<button
							type="button"
							class="rounded p-1 text-zinc-500 transition hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
							#fitButton
							aria-label="Fit to nodes"
							(click)="
								hostHandlers.handleFitToNodes();
								fitButton.blur()
							"
						>
							<svg
								viewBox="0 0 20 20"
								class="h-4 w-4"
								fill="none"
								stroke="currentColor"
								stroke-width="1.5"
								stroke-linecap="round"
								stroke-linejoin="round"
								aria-hidden="true"
							>
								<path
									d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4"
								/>
								<rect x="7" y="7" width="6" height="6" rx="1" />
							</svg>
						</button>
					</lf-hover-tip>
				</div>
			} @else {
				<div
					class="flex h-full items-center justify-center text-sm text-zinc-500 dark:text-zinc-400"
				>
					Waiting for workflow…
				</div>
			}
		</div>
	`,
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FlowCanvasComponent implements AfterViewInit {
	/**
	 * Seed graph for `initializeModel` (and hydrate viewport compare).
	 *
	 * Bound from `workflow.current.snapshot` — not from incremental
	 * `editor.*` deltas — so it does not track live topology after init.
	 * Parent remounts this component when the active workflow id changes.
	 * Same-id Save snapshots must not re-run `initializeModel` (persisted
	 * edges have no path points — a reseed drops orthogonal routing).
	 * Do NOT read `graphInput()` for live edges/nodes — those live in
	 * `NgDiagramModelService`.
	 *
	 * Palette is **not** a model-seed dependency: catalog refresh patches
	 * live `portsConfig` only (see constructor).
	 */
	readonly graphInput = input.required<WorkflowPersistedGraph>();
	readonly palette = input.required<PaletteConfigPayload>();

	private readonly destroyRef = inject(DestroyRef);
	private readonly elementRef = inject<ElementRef<HTMLElement>>(ElementRef);
	private readonly injector = inject(Injector);
	private readonly bridge = inject(LangflowerBridgeService);
	private readonly execution = inject(WorkflowExecutionService);
	protected readonly isRunning = this.execution.isRunning;
	protected readonly liveEdit = inject(LiveEditService);
	private readonly viewportService = inject(NgDiagramViewportService);
	private readonly viewport$ = toObservable(this.viewportService.viewport);

	private readonly diagramModel = inject(NgDiagramModelService);
	private readonly diagramService = inject(NgDiagramService);
	private readonly nodeService = inject(NgDiagramNodeService);
	private readonly selectionService = inject(NgDiagramSelectionService);
	private readonly contentMinSize = inject(NodeContentMinSizeService);
	/**
	 * Server-confirmed selection — loop guard for `(selectionChanged)` vs.
	 * `editor.nodeSelected`: updated (before reconciling the diagram) on every
	 * incoming snapshot/broadcast, and read to skip re-sending a request for
	 * a selection change caused by our own reconciliation. `undefined` (never
	 * confirmed yet) is distinct from `null` (server-confirmed "nothing
	 * selected") so the very first deselect is never mistakenly swallowed.
	 */
	private lastConfirmedSelectedNodeId: string | null | undefined = undefined;
	/** First `initializeModel` for this canvas instance. Save snapshots reuse it. */
	private seedModel: ReturnType<typeof initializeModel> | undefined;

	config = {
		watermarkPosition: 'top-right' as const,
		zoom: {
			max: 2,
			zoomToFit: {
				padding: 100,
			},
		},
		snapping: {
			shouldSnapDragForNode: () => true,
			computeSnapForNodeDrag: () => ({ width: 20, height: 20 }),
			defaultDragSnap: { width: 20, height: 20 },
		},
		resize: {
			getMinNodeSize: (node: Node) => this.contentMinSize.minFor(node.id),
		},
	} satisfies NgDiagramConfig;

	readonly nodeTemplateMap = new NgDiagramNodeTemplateMap([
		['lf-node', LfNodeComponent],
	]);

	readonly edgeTemplateMap = new NgDiagramEdgeTemplateMap([
		['lf-edge', LfEdgeChromeComponent],
	]);

	readonly modelAdapter = computed(() => {
		const graph = this.graphInput();
		// Palette must not reseed the ng-diagram model — catalog refresh
		// patches `portsConfig` on live nodes (constructor subscription).
		const palette = untracked(() => this.palette());
		if (this.seedModel !== undefined) {
			return this.seedModel;
		}

		this.seedModel = initializeModel(
			{
				nodes: graph.nodes.map((node) =>
					persistedNodeToDiagram(node, paletteByType(palette.nodes)),
				),
				edges: graph.edges.map(persistedEdgeToDiagram),
				metadata: {
					viewport: graph.viewport,
				},
			},
			this.injector,
		);
		return this.seedModel;
	});

	constructor() {
		// Seed graph identity for hydrate gating. Live pan lives in
		// NgDiagramViewportService. Only the first `graphInput` on this
		// instance is the seed — same-id Save snapshots must not reset
		// the gate (BUG-2026-07-20 / 06-26i). Palette-only refreshes
		// must not reset it either. Do not read required inputs() in the
		// constructor (NG8118) — seed on the first viewport tick.
		let hydrateConsumed = false;
		let seedGraph: ReturnType<typeof this.graphInput> | undefined;

		this.viewport$
			.pipe(
				takeUntilDestroyed(this.destroyRef),
				debounceTime(300),
				distinctUntilChanged(sameCanvasViewport),
				filter((viewport) => {
					const graph = this.graphInput();
					if (seedGraph === undefined) {
						seedGraph = graph;
					}
					const gate = gateCanvasViewportPublish(
						viewport,
						seedGraph.viewport,
						hydrateConsumed,
					);
					hydrateConsumed = gate.hydrateConsumed;
					return gate.publish;
				}),
			)
			.subscribe((viewport) => {
				this.bridge.raw['editor.viewport.requested'].next(viewport);
			});

		// Subsequent palette snapshots update static port metadata only —
		// never `initializeModel` (BUG-2026-07-22a).
		toObservable(this.palette)
			.pipe(skip(1), takeUntilDestroyed(this.destroyRef))
			.subscribe((palette) => {
				this.applyPalettePortsToLiveNodes(palette);
			});

		const subscribe = <T extends keyof (typeof this.bridge)['raw']>(
			key: T,
			callback: (
				arg: ObservedValueOf<(typeof this.bridge)['raw'][T]>,
			) => void,
		) =>
			(
				this.bridge.raw[key] as Observable<
					ObservedValueOf<(typeof this.bridge)['raw'][T]>
				>
			)
				.pipe(takeUntilDestroyed())
				.subscribe(callback);

		subscribe('editor.addEdges', (edges) => {
			this.diagramModel.addEdges(edges.map(persistedEdgeToDiagram));
		});

		subscribe('editor.viewport.delta', (viewport) => {
			if (!viewport) return;

			const { x, y, scale } = viewport;
			const current = this.viewportService.viewport();

			if (x === current.x && y === current.y && scale === current.scale)
				return;

			this.viewportService.setViewport(x, y, scale);
		});

		subscribe('editor.fit', () => {
			this.hostHandlers.handleFitToNodes();
		});

		subscribe('editor.deleteEdges', (edges) => {
			this.diagramModel.deleteEdges(edges.map((edge) => edge.edgeId));
		});

		subscribe('editor.deleteNodes', (nodes) => {
			this.diagramModel.deleteNodes(nodes.map((e) => e.id));
		});

		subscribe('editor.addNodes', (nodes) => {
			const diagramNodes = nodes.map((node) =>
				persistedNodeToDiagram(
					node,
					paletteByType(this.palette().nodes),
				),
			);
			this.diagramModel.addNodes(diagramNodes);
		});

		subscribe('editor.updateNodes', (nodes) => {
			const diagramNodes = nodes.map((node) =>
				persistedNodeToDiagram(
					node,
					paletteByType(this.palette().nodes),
				),
			);
			this.diagramModel.updateNodes(diagramNodes);
		});

		this.bridge.cached['session.state.snapshot']
			.pipe(takeUntilDestroyed())
			.subscribe((snapshot) => {
				this.applyConfirmedSelection(snapshot.selectedNode?.id ?? null);
			});

		subscribe('editor.nodeSelected', (payload) => {
			this.applyConfirmedSelection(payload.node?.id ?? null);
		});
	}

	ngAfterViewInit(): void {
		const host = this.elementRef.nativeElement;
		const options = { capture: true };

		const handleDragOver = (event: DragEvent) => {
			if (!this.isPaletteDrag(event)) {
				return;
			}

			event.stopImmediatePropagation();
			this.hostHandlers.handleDragOver(event);
		};

		const handleDrop = (event: DragEvent) => {
			if (!this.isPaletteDrag(event)) {
				return;
			}

			event.stopImmediatePropagation();
			this.hostHandlers.handleDrop(event);
		};

		host.addEventListener('dragover', handleDragOver, options);
		host.addEventListener('drop', handleDrop, options);

		this.destroyRef.onDestroy(() => {
			host.removeEventListener('dragover', handleDragOver, options);
			host.removeEventListener('drop', handleDrop, options);
		});

		// Same-id Save / current snapshot reseeds `initializeModel` and
		// wipes ngDiagram selection without `selectionChanged`. Inspector
		// still follows server `selectedNode`. Re-apply after the new model
		// commits so a later empty-canvas click can deselect. Watch
		// `graphInput` (not `modelAdapter`) so required inputs are bound
		// first — constructor `toObservable` would throw NG0950.
		toObservable(this.graphInput, { injector: this.injector })
			.pipe(skip(1), takeUntilDestroyed(this.destroyRef))
			.subscribe(() => {
				const confirmed = this.lastConfirmedSelectedNodeId;
				if (confirmed === undefined) {
					return;
				}
				afterNextRender(
					() => {
						this.applyConfirmedSelection(confirmed);
					},
					{ injector: this.injector },
				);
			});
	}

	readonly hostHandlers = {
		/**
		 * Ask the server to arrange every node. Positions come back through the
		 * normal `editor.updateNodes` broadcast; nothing is computed here.
		 */
		handleArrange: () => {
			if (
				this.execution.isRunning() ||
				this.diagramModel.nodes().length === 0
			) {
				return;
			}

			this.bridge.raw['editor.arrange.requested'].next({});
		},

		/**
		 * Fit all nodes in view with a small margin. The resulting viewport
		 * change is published (and synced to other tabs) by the debounced
		 * viewport stream, so no extra emit is needed.
		 */
		handleFitToNodes: () => {
			if (this.diagramModel.nodes().length === 0) {
				return;
			}

			this.viewportService.zoomToFit({
				padding: FIT_TO_NODES_PADDING_PX,
				edgeIds: [],
			});
		},

		handleDragOver: (event: DragEvent) => {
			if (!this.isPaletteDrag(event)) {
				return;
			}

			const dataTransfer = event.dataTransfer;

			if (dataTransfer === null) {
				return;
			}

			event.preventDefault();
			dataTransfer.dropEffect = this.liveEdit.canEdit() ? 'copy' : 'none';
		},

		handleDrop: (event: DragEvent) => {
			const nodeType = event.dataTransfer?.getData(PALETTE_DRAG_MIME);

			if (this.execution.isRunning()) {
				const definition = paletteByType(this.palette().nodes).get(
					nodeType ?? '',
				);

				if (
					!this.liveEdit.canEdit() ||
					definition === undefined ||
					!isSelfContainedToolPack(definition)
				) {
					event.preventDefault();
					return;
				}
			}

			if (nodeType === undefined || nodeType.length === 0) {
				return;
			}

			event.preventDefault();
			event.stopPropagation();

			const position = this.viewportService.clientToFlowPosition({
				x: event.clientX - PALETTE_DRAG_ANCHOR_OFFSET_PX,
				y: event.clientY - PALETTE_DRAG_ANCHOR_OFFSET_PX,
			});

			this.bridge.raw['editor.addNode.requested'].next({
				type: nodeType,
				position: withDefaultDropSize(
					nodeType,
					position,
					paletteByType(this.palette().nodes),
				),
			});
		},
	} as const;

	readonly handlers = {
		handleDiagramInit: () => {
			// Replace built-in orthogonal so back-edges re-route on every drag
			// (auto mode). Never bake below-routes via routingMode:'manual' —
			// base-edge syncs that into the model and freezes the path.
			// Capture the live built-in first (EdgeRoutingManager is not a
			// runtime export from ng-diagram).
			const builtinOrthogonal = getBuiltinOrthogonalRouting(
				this.diagramService,
			);
			this.diagramService.registerRouting(
				createBackEdgeAwareOrthogonalRouting(
					builtinOrthogonal,
					(sourceId, targetId) =>
						this.diagramModel
							.edges()
							.some(
								(edge) =>
									edge.source === targetId &&
									edge.target === sourceId,
							),
				),
			);

			const stuckManual = this.diagramModel
				.edges()
				.filter((edge) => edge.routingMode === 'manual')
				.map((edge) => ({
					id: edge.id,
					routingMode: 'auto' as const,
				}));
			if (stuckManual.length > 0) {
				this.diagramModel.updateEdges(stuckManual);
			}
		},

		handleNodeDragEnded: (event: NodeDragEndedEvent) => {
			for (const node of event.nodes) {
				this.bridge.raw['editor.updateNode.requested'].next({
					nodeId: node.id as NodeId,
					position: {
						x: node.position.x,
						y: node.position.y,
					},
				});
			}
		},

		handleNodeResizeEnded: (event: NodeResizeEndedEvent) => {
			const size = event.node.size;

			if (size === undefined) {
				return;
			}

			const min = this.contentMinSize.minFor(event.node.id);
			const width = Math.max(size.width, min.width);
			const height = Math.max(size.height, min.height);

			if (width !== size.width || height !== size.height) {
				this.nodeService.resizeNode(
					event.node.id,
					{ width, height },
					undefined,
					true,
				);
			}

			this.bridge.raw['editor.updateNode.requested'].next({
				nodeId: event.node.id as NodeId,
				ui: {
					width,
					height,
				},
			});
		},

		handleEdgeDrawEnded: (event: EdgeDrawEndedEvent) => {
			if (!event.success || event.edge === undefined) {
				return;
			}

			// 1. Strip optimistic preview edge from the local diagram
			this.diagramModel.deleteEdges([event.edge.id]);

			if (!this.liveEdit.canEdit()) {
				return;
			}

			// 2. Build authoritative addEdge intent
			const intent = buildAddEdgeIntentFromDrawEnded(event);

			if (intent === null) {
				return;
			}

			// 3. Request server add (broadcast delta comes back via bridge)
			this.bridge.raw['editor.addEdge.requested'].next(intent);
		},

		handleClipboardPasted: (event: ClipboardPastedEvent) => {
			if (event.nodes.length === 0) {
				return;
			}

			// 1. Strip optimistic local clones (same pattern as edge draw)
			const edgeIds = event.edges.map((edge) => edge.id);
			const nodeIds = event.nodes.map((node) => node.id);

			if (edgeIds.length > 0) {
				this.diagramModel.deleteEdges(edgeIds);
			}

			this.diagramModel.deleteNodes(nodeIds);

			// 2. Server-authoritative paste (all tabs apply addNodes/addEdges)
			this.bridge.raw['editor.paste.requested'].next(
				buildPasteRequestedFromClipboard(event),
			);
		},

		handleSelectionRemoved: (event: SelectionRemovedEvent) => {
			if (this.execution.isRunning()) {
				this.removeDuringRun(event);
				return;
			}

			const deletedNodeIds = new Set(
				event.deletedNodes.map((node) => node.id),
			);

			for (const edge of event.deletedEdges) {
				// Incident edges stay on the server until removeNode splices them.
				if (
					deletedNodeIds.has(edge.source) ||
					deletedNodeIds.has(edge.target)
				) {
					continue;
				}

				this.bridge.raw['editor.removeEdge.requested'].next(edge.id);
			}

			for (const node of event.deletedNodes) {
				this.bridge.raw['editor.removeNode.requested'].next(node.id);
			}
		},

		handleSelectionChanged: (event: SelectionChangedEvent) => {
			const nodeId = (event.selectedNodes[0]?.id ??
				null) as NodeId | null;

			if (nodeId === this.lastConfirmedSelectedNodeId) {
				return;
			}

			this.bridge.raw['editor.selectNode.requested'].next({ nodeId });
		},
	} as const;

	/**
	 * ngDiagram has already deleted the selection. A run can only lose agent tool
	 * wires, so everything else goes back on the canvas.
	 */
	private removeDuringRun(event: SelectionRemovedEvent): void {
		const isRemovable = (edge: Edge): boolean =>
			event.deletedNodes.length === 0 &&
			this.liveEdit.canEdit() &&
			this.isLiveToolEdge(edge);
		const kept = event.deletedEdges.filter((edge) => !isRemovable(edge));

		if (event.deletedNodes.length > 0) {
			this.diagramModel.addNodes(event.deletedNodes);
		}

		if (kept.length > 0) {
			this.diagramModel.addEdges(kept);
		}

		event.deletedEdges.filter(isRemovable).forEach((edge) => {
			this.bridge.raw['editor.removeEdge.requested'].next(edge.id);
		});
	}

	private isLiveToolEdge(edge: Edge): boolean {
		const catalog = paletteByType(this.palette().nodes);
		const definitionOf = (nodeId: string) => {
			const node = this.diagramModel
				.nodes()
				.find((item) => item.id === nodeId);
			return node === undefined
				? undefined
				: catalog.get((node as Node<LfNodeData>).data.type);
		};

		return isLiveToolWire({
			from: definitionOf(edge.source),
			fromPortId: splitSlotHandle(fromOutputPortId(edge.sourcePort ?? ''))
				.basePortId,
			to: definitionOf(edge.target),
			toPortId: splitSlotHandle(fromInputPortId(edge.targetPort ?? ''))
				.basePortId,
		});
	}

	/**
	 * Apply a refreshed palette catalog to live diagram nodes without
	 * reseeding `modelAdapter` / `initializeModel`.
	 */
	private applyPalettePortsToLiveNodes(palette: PaletteConfigPayload): void {
		const catalog = paletteByType(palette.nodes);
		const updates = this.diagramModel
			.nodes()
			.map((node) => {
				const typed = node as Node<LfNodeData>;
				const portsConfig = portsConfigForType(
					typed.data.type,
					catalog,
				);
				if (typed.data.portsConfig === portsConfig) {
					return null;
				}
				return {
					...typed,
					data: {
						...typed.data,
						portsConfig,
					},
				};
			})
			.filter((node): node is Node<LfNodeData> => node !== null);

		if (updates.length > 0) {
			this.diagramModel.updateNodes(updates);
		}
	}

	/**
	 * Applies a server-confirmed selection id — sets the loop guard first,
	 * then reconciles ng-diagram's own selection only when it actually
	 * differs (avoids `selectionChanged` → request → broadcast → apply →
	 * `selectionChanged` ping-pong; also makes this tab's canvas highlight
	 * a node selected from another tab).
	 */
	private applyConfirmedSelection(nodeId: string | null): void {
		this.lastConfirmedSelectedNodeId = nodeId;

		const currentlySelectedId =
			this.selectionService.selection().nodes[0]?.id ?? null;

		if (currentlySelectedId === nodeId) {
			return;
		}

		if (nodeId === null) {
			this.selectionService.deselectAll();
			return;
		}

		this.selectionService.select([nodeId]);
	}

	private isPaletteDrag(event: DragEvent): boolean {
		return event.dataTransfer?.types.includes(PALETTE_DRAG_MIME) === true;
	}
}
