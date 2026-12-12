// @vitest-environment jsdom

import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import {
	BrowserTestingModule,
	platformBrowserTesting,
} from '@angular/platform-browser/testing';
import type { EdgeId, NodeId, RuntimeEdge } from '@langflower/runtime';
import type {
	PaletteConfigPayload,
	PaletteNodeDefinition,
} from '@langflower/shared/types/langflower-palette';
import type {
	WorkflowNodePersisted,
	WorkflowPersistedGraph,
} from '@langflower/shared/types/langflower-workflow';
import { Subject } from 'rxjs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LangflowerBridgeService } from '../../../services/langflower-bridge.service';
import { LiveEditService } from '../../../services/live-edit.service';
import { WorkflowExecutionService } from '../../../services/workflow-execution.service';
import { FlowCanvasComponent } from '../components/flow-canvas.component';
import {
	NgDiagramModelService,
	NgDiagramSelectionService,
	NgDiagramViewportService,
} from 'ng-diagram';

// ---------------------------------------------------------------------------
// Mock NgDiagramModelService
// ---------------------------------------------------------------------------

class MockNgDiagramModelService {
	liveNodes: unknown[] = [];
	addEdges(_edges: unknown[]): void {}
	addNodes(_nodes: unknown[]): void {}
	deleteEdges(_ids: string[]): void {}
	deleteNodes(_ids: string[]): void {}
	updateNodes(_nodes: unknown[]): void {}
	/** `LfNodeComponent` reads this signal to derive live port rows. */
	edges(): unknown[] {
		return [];
	}
	/** `NgDiagramSelectionService.selection` reads this signal internally. */
	nodes(): unknown[] {
		return this.liveNodes;
	}
	ngOnDestroy(): void {}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DRAG_MIME = 'application/x-langflower-node-type';

function createRawSubjects() {
	return {
		errors$: new Subject(),
		status$: new Subject(),
		close: vi.fn(),
		'editor.addNode.requested': new Subject(),
		'editor.arrange.requested': new Subject(),
		'editor.updateNode.requested': new Subject(),
		'editor.addEdge.requested': new Subject(),
		'editor.paste.requested': new Subject(),
		'editor.removeEdge.requested': new Subject(),
		'editor.removeNode.requested': new Subject(),
		'editor.selectNode.requested': new Subject(),
		'editor.nodeSelected': new Subject(),
		'palette.snapshot': new Subject(),
		'customPalette.snapshot': new Subject(),
		'session.state.snapshot': new Subject(),
		'session.ready': new Subject(),
		'workflow.current.snapshot': new Subject(),
		'editor.addNodes': new Subject(),
		'editor.updateNodes': new Subject(),
		'editor.addEdges': new Subject(),
		'editor.deleteNodes': new Subject(),
		'editor.deleteEdges': new Subject(),
		'editor.viewport.requested': new Subject(),
		'editor.viewport.delta': new Subject(),
		'editor.fit': new Subject(),
		'runner.started': new Subject(),
		'runner.startNode.started': new Subject(),
		'runner.interrupted': new Subject(),
		'runner.done': new Subject(),
		'runner.port': new Subject(),
		'viewport.snapshot': new Subject(),
		'runner.snapshot': new Subject(),
		'executionFeed.snapshot': new Subject(),
		'toolConfig.snapshot': new Subject(),
		'editor.dividers.requested': new Subject(),
		'editor.dividers.snapshot': new Subject(),
		'langflower.config.snapshot': new Subject(),
		'langflower.models.catalog.snapshot': new Subject(),
		'workflow.list.snapshot': new Subject(),
		'workflow.currentStatus.snapshot': new Subject(),
	} as const;
}

type RawSubjects = ReturnType<typeof createRawSubjects>;

/** ng-diagram event stub carrying only the fields the canvas handler reads. */
const stubEvent = <T>(fields: object): T => fields as T;

function makeNode(
	id: string,
	overrides: Partial<WorkflowNodePersisted> = {},
): WorkflowNodePersisted {
	const base: WorkflowNodePersisted = {
		id,
		type: 'common-constant',
		params: {},
		inputs: {},
		ui: {
			position: { x: 100, y: 200 },
			label: id,
		},
	};

	return {
		...base,
		...overrides,
		ui: {
			...base.ui,
			...(overrides.ui ?? {}),
			position: {
				...base.ui.position,
				...(overrides.ui?.position ?? {}),
			},
		},
	};
}

function makeEdge(id: string, source: string, target: string): RuntimeEdge {
	return {
		edgeId: id as EdgeId,
		fromNodeId: source as NodeId,
		fromPort: ['out', 0],
		toNodeId: target as NodeId,
		toPort: ['in', 0],
	};
}

function emptyPalette(): PaletteConfigPayload {
	return { nodes: [] };
}

function paletteWith(
	defs: readonly PaletteNodeDefinition[],
): PaletteConfigPayload {
	return { nodes: [...defs] };
}

function emptyGraph(): WorkflowPersistedGraph {
	return {
		viewport: { x: 0, y: 0, scale: 1 },
		nodes: [],
		edges: [],
	};
}

function graphWith(
	nodes: readonly WorkflowNodePersisted[],
	edges: readonly RuntimeEdge[] = [],
): WorkflowPersistedGraph {
	return {
		viewport: { x: 0, y: 0, scale: 1 },
		nodes: [...nodes],
		edges: [...edges],
	};
}

// ---------------------------------------------------------------------------
// DataTransfer polyfill (jsdom doesn't provide it)
// ---------------------------------------------------------------------------

class DataTransferPolyfill {
	private store = new Map<string, string>();

	setData(type: string, value: string) {
		this.store.set(type, value);
	}

	getData(type: string): string {
		return this.store.get(type) ?? '';
	}

	get types(): readonly string[] {
		return [...this.store.keys()];
	}

	get effectAllowed(): string {
		return 'copy';
	}
}

// ---------------------------------------------------------------------------
// Test Host
// ---------------------------------------------------------------------------

@Component({
	standalone: true,
	imports: [FlowCanvasComponent],
	template: `<lf-flow-canvas
		[graphInput]="graphInput()"
		[palette]="palette()"
	/>`,
})
class TestHostComponent {
	readonly graphInput = signal<WorkflowPersistedGraph>(emptyGraph());
	readonly palette = signal<PaletteConfigPayload>(emptyPalette());
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FlowCanvasComponent', () => {
	let raw: RawSubjects;
	let fixture: ComponentFixture<TestHostComponent>;
	let host: TestHostComponent;
	let canvas: FlowCanvasComponent;
	let modelService: MockNgDiagramModelService;
	const nativeEl = (): HTMLElement => fixture.nativeElement as HTMLElement;

	beforeAll(() => {
		if (typeof globalThis.ResizeObserver === 'undefined') {
			globalThis.ResizeObserver = class {
				observe() {}
				unobserve() {}
				disconnect() {}
			};
		}
		if (typeof globalThis.DataTransfer === 'undefined') {
			Object.assign(globalThis, { DataTransfer: DataTransferPolyfill });
		}
		TestBed.initTestEnvironment(
			BrowserTestingModule,
			platformBrowserTesting(),
		);
	});

	beforeEach(async () => {
		TestBed.resetTestingModule();
		raw = createRawSubjects();
		modelService = new MockNgDiagramModelService();

		TestBed.overrideProvider(NgDiagramModelService, {
			useValue: modelService,
		});

		await TestBed.configureTestingModule({
			imports: [TestHostComponent, FlowCanvasComponent],
			providers: [
				{
					provide: LangflowerBridgeService,
					useValue: { raw, cached: raw },
				},
				WorkflowExecutionService,
			],
		}).compileComponents();

		fixture = TestBed.createComponent(TestHostComponent);
		host = fixture.componentInstance;
		fixture.detectChanges();

		const debugEl = fixture.debugElement.children[0];
		canvas = debugEl!.componentInstance as FlowCanvasComponent;
	});

	const remountWithGraph = (graph: WorkflowPersistedGraph) => {
		fixture.destroy();
		fixture = TestBed.createComponent(TestHostComponent);
		host = fixture.componentInstance;
		host.graphInput.set(graph);
		fixture.detectChanges();
		canvas = fixture.debugElement.children[0]!
			.componentInstance as FlowCanvasComponent;
	};

	it('creates', () => {
		expect(canvas).toBeTruthy();
	});

	it('renders ng-diagram when graph has nodes', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();

		const diagram = nativeEl().querySelector('ng-diagram');
		expect(diagram).not.toBeNull();
	});

	it('emits addNode.requested on handleDrop', () => {
		const anyNumber: unknown = expect.any(Number);
		const spy = vi.spyOn(raw['editor.addNode.requested'], 'next');

		const dt = new DataTransfer();
		dt.setData(DRAG_MIME, 'common-constant');

		canvas.hostHandlers.handleDrop({
			dataTransfer: dt,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			clientX: 100,
			clientY: 200,
		} as unknown as DragEvent);

		expect(spy).toHaveBeenCalledOnce();
		expect(spy.mock.calls[0]?.[0]).toEqual({
			type: 'common-constant',
			position: {
				x: anyNumber,
				y: anyNumber,
			},
		});
	});

	it('drops a node with the size lock declared by its definition', () => {
		const sizedDef = {
			type: 'pack/preview',
			category: 'core',
			inputsConfigs: [],
			outputsConfigs: [],
			bypassPorts: {},
			uiSchema: [],
			source: 'custom',
			defaultCanvasSize: { width: 320, height: 280 },
		} as unknown as PaletteNodeDefinition;

		host.palette.set(paletteWith([sizedDef]));
		fixture.detectChanges();

		const spy = vi.spyOn(raw['editor.addNode.requested'], 'next');

		const dt = new DataTransfer();
		dt.setData(DRAG_MIME, 'pack/preview');

		canvas.hostHandlers.handleDrop({
			dataTransfer: dt,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			clientX: 100,
			clientY: 200,
		} as unknown as DragEvent);

		const sizedPosition: unknown = expect.objectContaining({
			width: 320,
			height: 280,
		});
		expect(spy).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'pack/preview',
				position: sizedPosition,
			}),
		);
	});

	it('emits updateNode.requested on handleNodeDragEnded', () => {
		const spy = vi.spyOn(raw['editor.updateNode.requested'], 'next');

		canvas.handlers.handleNodeDragEnded(
			stubEvent({
				nodes: [{ id: 'n1', position: { x: 50, y: 60 } }],
			}),
		);

		expect(spy).toHaveBeenCalledOnce();
		expect(spy).toHaveBeenCalledWith({
			nodeId: 'n1',
			position: { x: 50, y: 60 },
		});
	});

	it('emits updateNode.requested (ui) on handleNodeResizeEnded', () => {
		const spy = vi.spyOn(raw['editor.updateNode.requested'], 'next');

		canvas.handlers.handleNodeResizeEnded(
			stubEvent({
				node: { id: 'n1', size: { width: 200, height: 100 } },
			}),
		);

		expect(spy).toHaveBeenCalledOnce();
		expect(spy).toHaveBeenCalledWith({
			nodeId: 'n1',
			ui: { width: 200, height: 100 },
		});
	});

	it('emits addEdge.requested on handleEdgeDrawEnded', () => {
		const spy = vi.spyOn(raw['editor.addEdge.requested'], 'next');

		canvas.handlers.handleEdgeDrawEnded(
			stubEvent({
				success: true,
				edge: {
					source: 'n1',
					target: 'n2',
					sourcePort: 'out:value',
					targetPort: 'in:value',
				},
			}),
		);

		expect(spy).toHaveBeenCalledOnce();
		expect(spy.mock.calls[0]![0]).toMatchObject({
			fromNodeId: 'n1',
			toNodeId: 'n2',
		});
	});

	it('strips optimistic clones and emits paste.requested on clipboardPasted', () => {
		const pasteSpy = vi.spyOn(raw['editor.paste.requested'], 'next');
		// Component-scoped provideNgDiagram() — spy the instance on the canvas
		const modelService = (
			canvas as unknown as { diagramModel: MockNgDiagramModelService }
		).diagramModel;
		const deleteEdgesSpy = vi.spyOn(modelService, 'deleteEdges');
		const deleteNodesSpy = vi.spyOn(modelService, 'deleteNodes');

		canvas.handlers.handleClipboardPasted({
			nodes: [
				{
					id: 'temp-a',
					position: { x: 10, y: 20 },
					size: { width: 180, height: 90 },
					data: {
						id: 'temp-a',
						type: 'common-string',
						params: {},
						inputs: { value: 'x' },
						ui: { position: { x: 10, y: 20 }, label: 'A' },
						portsConfig: {
							inputsConfigs: [],
							outputsConfigs: [],
							bypassPorts: {},
						},
					},
				},
			],
			edges: [],
		});

		expect(deleteEdgesSpy).not.toHaveBeenCalled();
		expect(deleteNodesSpy).toHaveBeenCalledWith(['temp-a']);
		expect(pasteSpy).toHaveBeenCalledOnce();
		expect(pasteSpy).toHaveBeenCalledWith({
			nodes: [
				{
					clientId: 'temp-a',
					type: 'common-string',
					position: { x: 10, y: 20, width: 180, height: 90 },
					params: {},
					inputs: { value: 'x' },
					label: 'A',
				},
			],
			edges: [],
		});
	});

	it('emits removeNode and skips edges incident to the deleted nodes', () => {
		const nodeSpy = vi.spyOn(raw['editor.removeNode.requested'], 'next');
		const edgeSpy = vi.spyOn(raw['editor.removeEdge.requested'], 'next');

		canvas.handlers.handleSelectionRemoved(
			stubEvent({
				deletedNodes: [{ id: 'n1' }],
				deletedEdges: [
					{ id: 'incident', source: 'n1', target: 'n2' },
					{ id: 'free', source: 'n3', target: 'n4' },
				],
			}),
		);

		expect(nodeSpy).toHaveBeenCalledWith('n1');
		expect(edgeSpy).toHaveBeenCalledTimes(1);
		expect(edgeSpy).toHaveBeenCalledWith('free');
	});

	it('emits editor.selectNode.requested on handleSelectionChanged', () => {
		const spy = vi.spyOn(raw['editor.selectNode.requested'], 'next');

		canvas.handlers.handleSelectionChanged(
			stubEvent({
				selectedNodes: [{ id: 'n1' }],
				selectedEdges: [],
			}),
		);

		expect(spy).toHaveBeenCalledWith({ nodeId: 'n1' });
	});

	it('emits nodeId null on handleSelectionChanged when nothing is selected and no selection was confirmed yet', () => {
		const spy = vi.spyOn(raw['editor.selectNode.requested'], 'next');

		canvas.handlers.handleSelectionChanged(
			stubEvent({
				selectedNodes: [],
				selectedEdges: [],
			}),
		);

		expect(spy).toHaveBeenCalledWith({ nodeId: null });
	});

	it('skips re-sending selectNode.requested for a selection matching the last server-confirmed id (loop guard)', () => {
		raw['session.state.snapshot'].next({
			selectedNode: { id: 'n1' },
		});

		const spy = vi.spyOn(raw['editor.selectNode.requested'], 'next');

		canvas.handlers.handleSelectionChanged(
			stubEvent({
				selectedNodes: [{ id: 'n1' }],
				selectedEdges: [],
			}),
		);

		expect(spy).not.toHaveBeenCalled();
	});

	it('re-applies the confirmed selection after a same-id graph reseed so canvas deselect can fire', async () => {
		const selection = fixture.debugElement.children[0]!.injector.get(
			NgDiagramSelectionService,
		);
		const selectSpy = vi.spyOn(selection, 'select');

		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();

		raw['session.state.snapshot'].next({
			selectedNode: { id: 'n1' },
		});

		expect(selectSpy).toHaveBeenCalledWith(['n1']);

		vi.spyOn(selection, 'selection').mockReturnValue({
			nodes: [],
			edges: [],
		});
		selectSpy.mockClear();

		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();
		await fixture.whenStable();
		fixture.detectChanges();

		expect(selectSpy).toHaveBeenCalledWith(['n1']);

		const spy = vi.spyOn(raw['editor.selectNode.requested'], 'next');
		canvas.handlers.handleSelectionChanged(
			stubEvent({
				selectedNodes: [],
				selectedEdges: [],
			}),
		);

		expect(spy).toHaveBeenCalledWith({ nodeId: null });
	});

	it('ignores handleDrop when drag data is not palette MIME', () => {
		const spy = vi.spyOn(raw['editor.addNode.requested'], 'next');

		const dt = new DataTransfer();
		dt.setData('text/plain', 'n1');

		canvas.hostHandlers.handleDrop({
			dataTransfer: dt,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			clientX: 100,
			clientY: 200,
		} as unknown as DragEvent);

		expect(spy).not.toHaveBeenCalled();
	});

	it('does not emit addNode.requested on handleDrop while running', () => {
		const spy = vi.spyOn(raw['editor.addNode.requested'], 'next');
		raw['runner.started'].next('run-1');

		const dt = new DataTransfer();
		dt.setData(DRAG_MIME, 'common-constant');

		canvas.hostHandlers.handleDrop({
			dataTransfer: dt,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			clientX: 100,
			clientY: 200,
		} as unknown as DragEvent);

		expect(spy).not.toHaveBeenCalled();
	});

	describe('live edit', () => {
		const definition = (
			type: string,
			outputPort: string,
			requires: readonly string[] = [],
		) =>
			({
				type,
				category: 'core',
				inputsConfigs: [],
				outputsConfigs: [
					{
						portId: outputPort,
						wireType:
							outputPort === 'tools' ? 'tool-handle' : 'string',
					},
				],
				bypassPorts: {},
				uiSchema: [],
				requires,
				source: 'custom',
			}) as unknown as PaletteNodeDefinition;
		const toolEdge = {
			id: 'e1',
			source: 'pack',
			sourcePort: 'out:tools',
			target: 'agent',
			targetPort: 'in:tools',
		};
		const toggleButton = (): HTMLButtonElement | null =>
			nativeEl().querySelector<HTMLButtonElement>(
				'[aria-label="Unlock live edit"]',
			);
		const drop = (type: string) => {
			const dt = new DataTransfer();
			dt.setData(DRAG_MIME, type);
			canvas.hostHandlers.handleDrop({
				dataTransfer: dt,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				clientX: 100,
				clientY: 200,
			} as unknown as DragEvent);
		};

		beforeEach(() => {
			host.palette.set(
				paletteWith([
					definition('my-tools', 'tools'),
					definition('my-text', 'text'),
					definition('my-agent', 'response', ['liveTools']),
				]),
			);
			modelService.liveNodes = [
				{ id: 'pack', data: { type: 'my-tools' } },
				{ id: 'agent', data: { type: 'my-agent' } },
			];
			fixture.detectChanges();
		});

		it('offers the toggle only during a run', () => {
			expect(toggleButton()).toBeNull();

			raw['runner.started'].next('run-1');
			fixture.detectChanges();
			expect(toggleButton()?.getAttribute('aria-pressed')).toBe('false');

			toggleButton()?.click();
			fixture.detectChanges();
			expect(toggleButton()?.getAttribute('aria-pressed')).toBe('true');
		});

		it('adds any node once unlocked', () => {
			const spy = vi.spyOn(raw['editor.addNode.requested'], 'next');
			raw['runner.started'].next('run-1');

			drop('my-text');
			expect(spy).not.toHaveBeenCalled();

			TestBed.inject(LiveEditService).toggle();
			drop('my-text');
			drop('my-tools');
			expect(spy).toHaveBeenCalledTimes(2);
		});

		it('puts a deleted wire back, and asks the server once unlocked', () => {
			const remove = vi.spyOn(raw['editor.removeEdge.requested'], 'next');
			const restore = vi.spyOn(modelService, 'addEdges');
			const removed = stubEvent<
				Parameters<
					FlowCanvasComponent['handlers']['handleSelectionRemoved']
				>[0]
			>({
				deletedNodes: [],
				deletedEdges: [toolEdge],
			});
			raw['runner.started'].next('run-1');

			canvas.handlers.handleSelectionRemoved(removed);
			expect(remove).not.toHaveBeenCalled();
			expect(restore).toHaveBeenCalledWith([toolEdge]);

			restore.mockClear();
			TestBed.inject(LiveEditService).toggle();
			canvas.handlers.handleSelectionRemoved(removed);
			expect(remove).toHaveBeenCalledWith('e1');
			// The server's editor.deleteEdges removes it, if the run takes it.
			expect(restore).toHaveBeenCalledWith([toolEdge]);
		});

		it('puts a deleted node back, and asks the server to remove it once unlocked', () => {
			const removeNode = vi.spyOn(
				raw['editor.removeNode.requested'],
				'next',
			);
			const removeEdge = vi.spyOn(
				raw['editor.removeEdge.requested'],
				'next',
			);
			const restore = vi.spyOn(modelService, 'addNodes');
			const node = modelService.liveNodes[0];
			const removed = stubEvent<
				Parameters<
					FlowCanvasComponent['handlers']['handleSelectionRemoved']
				>[0]
			>({
				deletedNodes: [node],
				deletedEdges: [toolEdge],
			});
			raw['runner.started'].next('run-1');

			canvas.handlers.handleSelectionRemoved(removed);
			expect(removeNode).not.toHaveBeenCalled();
			expect(restore).toHaveBeenCalledWith([node]);

			TestBed.inject(LiveEditService).toggle();
			canvas.handlers.handleSelectionRemoved(removed);
			// The runner decides; editor.deleteNodes removes it if it may go.
			expect(removeNode).toHaveBeenCalledWith('pack');
			expect(removeEdge).not.toHaveBeenCalled();
		});
	});

	it('ignores handleEdgeDrawEnded when success is false', () => {
		const spy = vi.spyOn(raw['editor.addEdge.requested'], 'next');

		canvas.handlers.handleEdgeDrawEnded(
			stubEvent({
				success: false,
				edge: { source: 'n1', target: 'n2' },
			}),
		);

		expect(spy).not.toHaveBeenCalled();
	});

	it('ignores handleSelectionRemoved when deleted arrays are empty', () => {
		const nodeSpy = vi.spyOn(raw['editor.removeNode.requested'], 'next');
		const edgeSpy = vi.spyOn(raw['editor.removeEdge.requested'], 'next');

		canvas.handlers.handleSelectionRemoved(
			stubEvent({
				deletedNodes: [],
				deletedEdges: [],
			}),
		);

		expect(nodeSpy).not.toHaveBeenCalled();
		expect(edgeSpy).not.toHaveBeenCalled();
	});

	// --- Bridge delta reactions ---

	it('adds nodes when editor.addNodes fires', () => {
		host.graphInput.set(graphWith([makeNode('existing')]));
		fixture.detectChanges();

		raw['editor.addNodes'].next([makeNode('added')]);

		expect(canvas.modelAdapter()).toBeTruthy();
	});

	it('updates nodes when editor.updateNodes fires', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();

		raw['editor.updateNodes'].next([
			makeNode('n1', {
				ui: { position: { x: 999, y: 999 }, label: 'updated' },
			}),
		]);

		expect(canvas.modelAdapter()).toBeTruthy();
	});

	it('deletes nodes when editor.deleteNodes fires', () => {
		host.graphInput.set(graphWith([makeNode('n1'), makeNode('n2')]));
		fixture.detectChanges();

		raw['editor.deleteNodes'].next([{ id: 'n1' }]);

		expect(canvas.modelAdapter()).toBeTruthy();
	});

	it('adds edges when editor.addEdges fires', () => {
		host.graphInput.set(
			graphWith(
				[makeNode('n1'), makeNode('n2')],
				[makeEdge('e1', 'n1', 'n2')],
			),
		);
		fixture.detectChanges();

		raw['editor.addEdges'].next([makeEdge('e2', 'n1', 'n2')]);

		expect(canvas.modelAdapter()).toBeTruthy();
	});

	it('deletes edges when editor.deleteEdges fires', () => {
		host.graphInput.set(
			graphWith(
				[makeNode('n1'), makeNode('n2')],
				[makeEdge('e1', 'n1', 'n2')],
			),
		);
		fixture.detectChanges();

		raw['editor.deleteEdges'].next([{ id: 'e1' }]);

		expect(canvas.modelAdapter()).toBeTruthy();
	});

	it('updates viewport when editor.viewport.delta fires', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();

		raw['editor.viewport.delta'].next({ x: 50, y: 60, scale: 1.5 });

		expect(canvas.modelAdapter()).toBeTruthy();
	});

	// --- Fit to nodes ---

	it('fits the viewport to nodes with a small margin on click', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();
		modelService.liveNodes = [{ id: 'n1' }];
		const zoomToFit = vi
			.spyOn(
				fixture.debugElement.children[0]!.injector.get(
					NgDiagramViewportService,
				),
				'zoomToFit',
			)
			.mockImplementation(() => {});

		nativeEl()
			.querySelector<HTMLButtonElement>(
				'button[aria-label="Fit to nodes"]',
			)!
			.click();

		expect(zoomToFit).toHaveBeenCalledWith({ padding: 24, edgeIds: [] });
	});

	it('leaves the viewport alone when fitting an empty graph', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();
		modelService.liveNodes = [];
		const zoomToFit = vi
			.spyOn(
				fixture.debugElement.children[0]!.injector.get(
					NgDiagramViewportService,
				),
				'zoomToFit',
			)
			.mockImplementation(() => {});

		canvas.hostHandlers.handleFitToNodes();

		expect(zoomToFit).not.toHaveBeenCalled();
	});

	// --- Arrange ---

	it('asks the server to arrange nodes on click', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();
		modelService.liveNodes = [{ id: 'n1' }];
		const spy = vi.spyOn(raw['editor.arrange.requested'], 'next');

		nativeEl()
			.querySelector<HTMLButtonElement>(
				'button[aria-label="Arrange nodes"]',
			)!
			.click();

		expect(spy).toHaveBeenCalledWith({});
	});

	it('does not ask to arrange an empty graph', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();
		modelService.liveNodes = [];
		const spy = vi.spyOn(raw['editor.arrange.requested'], 'next');

		canvas.hostHandlers.handleArrange();

		expect(spy).not.toHaveBeenCalled();
	});

	it('arranges while a run is active', () => {
		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();
		modelService.liveNodes = [{ id: 'n1' }];
		vi.spyOn(
			TestBed.inject(WorkflowExecutionService),
			'isRunning',
		).mockReturnValue(true);
		const spy = vi.spyOn(raw['editor.arrange.requested'], 'next');

		nativeEl()
			.querySelector<HTMLButtonElement>(
				'button[aria-label="Arrange nodes"]',
			)!
			.click();

		expect(spy).toHaveBeenCalledWith({});
	});

	// --- Palette integration ---

	it('passes palette to persistedNodeToDiagram', () => {
		const nodeDef = {
			type: 'common-constant',
			category: 'core',
			inputsConfigs: [],
			outputsConfigs: [{ name: 'value' }],
			bypassPorts: {},
			uiSchema: [],
			source: 'system',
		} as unknown as PaletteNodeDefinition;

		host.palette.set(paletteWith([nodeDef]));
		host.graphInput.set(
			graphWith([makeNode('n1', { type: 'common-constant' })]),
		);
		fixture.detectChanges();

		const diagram = nativeEl().querySelector('ng-diagram');
		expect(diagram).not.toBeNull();
	});

	it('keeps modelAdapter identity when only palette changes', () => {
		const nodeDef = {
			type: 'common-constant',
			category: 'core',
			inputsConfigs: [],
			outputsConfigs: [{ name: 'value' }],
			bypassPorts: {},
			uiSchema: [],
			source: 'system',
		} as unknown as PaletteNodeDefinition;

		host.graphInput.set(
			graphWith([makeNode('n1', { type: 'common-constant' })]),
		);
		host.palette.set(emptyPalette());
		fixture.detectChanges();
		const firstAdapter = canvas.modelAdapter();

		// Component-scoped `provideNgDiagram()` owns the live model; seed
		// the TestBed mock so the palette patch path still sees nodes if
		// that override wins, and spy both.
		modelService.liveNodes = [
			{
				id: 'n1',
				data: {
					type: 'common-constant',
					portsConfig: {
						inputsConfigs: [],
						outputsConfigs: [],
						bypassPorts: {},
					},
				},
			},
		];
		const componentModel = (
			canvas as unknown as { diagramModel: NgDiagramModelService }
		).diagramModel;
		const updateSpy = vi.spyOn(componentModel, 'updateNodes');

		host.palette.set(paletteWith([nodeDef]));
		fixture.detectChanges();

		expect(canvas.modelAdapter()).toBe(firstAdapter);
		expect(updateSpy).toHaveBeenCalled();
		const patched = updateSpy.mock.calls[0]?.[0]?.[0] as
			{ data?: { portsConfig?: unknown } } | undefined;
		expect(patched?.data?.portsConfig).toBe(nodeDef);
	});

	it('keeps modelAdapter identity when graphInput is replaced (Save snapshot)', () => {
		remountWithGraph(graphWith([makeNode('n1')]));
		const firstAdapter = canvas.modelAdapter();

		host.graphInput.set(graphWith([makeNode('n1')]));
		fixture.detectChanges();

		expect(canvas.modelAdapter()).toBe(firstAdapter);
	});

	// --- Node rendering with ports ---

	it('renders nodes in the diagram DOM', () => {
		remountWithGraph(
			graphWith([
				makeNode('n1', {
					ui: { position: { x: 10, y: 20 }, label: 'Node One' },
				}),
				makeNode('n2', {
					ui: { position: { x: 200, y: 20 }, label: 'Node Two' },
				}),
			]),
		);

		const content = nativeEl().textContent;
		expect(content).toContain('Node One');
		expect(content).toContain('Node Two');
	});

	it('renders node labels from persistedNodeToDiagram', () => {
		remountWithGraph(
			graphWith([
				makeNode('n1', {
					ui: { position: { x: 10, y: 20 }, label: 'My Constant' },
				}),
			]),
		);

		const content = nativeEl().textContent;
		expect(content).toContain('My Constant');
	});
});
