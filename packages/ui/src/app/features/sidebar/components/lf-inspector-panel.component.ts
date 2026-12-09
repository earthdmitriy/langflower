import { AsyncPipe, NgTemplateOutlet } from '@angular/common';
import {
	ChangeDetectionStrategy,
	Component,
	computed,
	inject,
} from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import type { InlineConfig } from '@langflower/node-sdk';
import type {
	UISchemaConstItem,
	UISchemaGroup,
} from '@langflower/node-sdk/create-typed-ui-schema';
import { MUTE_STREAMING_PARAM } from '@langflower/node-sdk/llm';
import { formatWireType, type NodeId } from '@langflower/runtime';
import type {
	LangflowerConfig,
	LangflowerProviderModelsCatalog,
	ProviderModelEntry,
} from '@langflower/shared/types/langflower-config';
import type { PaletteNodeDefinition } from '@langflower/shared/types/langflower-palette';
import type { WorkflowPersistedGraph } from '@langflower/shared/types/langflower-workflow';
import {
	buildToolPermissionTableRows,
	clampToolPermissionForUi,
	paramsAfterRolePresetApply,
	parseLlmRolePreset,
	resolveEffectiveToolPermissions,
	toolFloorDecisionForUi,
	type ToolPermissionDecision,
	type ToolPermissionTableRow,
} from '@langflower/common-nodes/ai/llm-role-preset';
import { defaultModelEmptyTitle } from '@langflower/shared/langflower-config/parse-default-chat-model';
import { mergeProviderModelOptions } from '@langflower/shared/langflower-config/merge-provider-model-options';
import { resolveEnabledToolOptions } from '@langflower/shared/langflower-config/resolve-wired-tool-options';
import { resolveUiSchemaOptions } from '@langflower/shared/langflower-config/resolve-ui-schema-options';
import { combineLatest, map } from 'rxjs';
import { LangflowerBridgeService } from '../../../services/langflower-bridge.service';
import { LangflowerConfigProjectionService } from '../../../services/langflower-config-projection.service';
import { ModelsCatalogProjectionService } from '../../../services/models-catalog-projection.service';
import { SelectedNodeProjectionService } from '../../../services/selected-node-projection.service';
import { LiveEditService } from '../../../services/live-edit.service';
import { WorkflowExecutionService } from '../../../services/workflow-execution.service';
import { LfInlineFieldComponent } from '../../../components/lf-inline-field.component';
import { renderNodeDescriptionMarkdown } from '../../../utils/render-markdown.js';
import { formatPortValue } from '../../../utils/format-port-value';
import {
	resolveModelsFieldPresentation,
	type ModelsRefreshState,
} from '../models-field-presentation';
import { groupPanelRows } from '../group-panel-rows';
import { withSelectEmptyOption } from '../select-empty-option';
import { numberInlineConfigFromUiSchema } from '../number-inline-config-from-ui-schema';
import { LfToolPermissionTableComponent } from './lf-tool-permission-table.component';

type InspectorPanelRow = {
	readonly field: string;
	readonly label: string;
	readonly config: InlineConfig;
	readonly value: unknown;
	readonly disabled?: boolean;
	readonly emptyHint?: string;
	readonly fieldError?: string;
	readonly group?: UISchemaGroup;
	readonly kind?: 'inline' | 'tool-permission-table';
	readonly permissionRows?: readonly ToolPermissionTableRow[];
};

type ModelsCatalogMap = Readonly<
	Record<string, LangflowerProviderModelsCatalog>
>;

type SelectedInspectorNode = NonNullable<
	ReturnType<SelectedNodeProjectionService['selectedNode']>
>;

const WIRED_TOOLS_EMPTY_HINT = 'Wire tool-registration nodes to enable toggles';
const SKILLS_EMPTY_HINT =
	'Add skills under .langflower/skills/<id>/SKILL.md or .agents/skills/<id>/SKILL.md';
const PROVIDERS_EMPTY_HINT =
	'Configure providers in .langflower/langflower.jsonc';
const MCP_SERVERS_EMPTY_HINT =
	'Declare MCP servers under mcp.servers in .langflower/langflower.jsonc';
const SELECT_PROVIDER_HINT = 'Select a provider';

/** Non-empty provider id from node params (`""` from skeleton seeds is unset). */
const nonEmptyProviderId = (value: unknown): string | undefined =>
	typeof value === 'string' && value.trim().length > 0 ? value : undefined;

const fetchedModelsFromCatalogs = (
	catalogs: ModelsCatalogMap,
): Readonly<Record<string, readonly ProviderModelEntry[]>> =>
	Object.fromEntries(
		Object.entries(catalogs).map(([providerId, entry]) => [
			providerId,
			entry.models,
		]),
	);

const modelsFieldState = (
	providerId: string,
	catalogs: ModelsCatalogMap,
): ModelsRefreshState | undefined => {
	const entry = catalogs[providerId];

	if (entry === undefined) {
		return undefined;
	}

	return {
		loading: false,
		...(entry.error !== undefined ? { error: entry.error } : {}),
	};
};

/** Resolve panel select/multiselect options for one uiSchema item. */
const resolveInspectorPanelOptions = (
	item: UISchemaConstItem,
	langflowerConfig: LangflowerConfig,
	currentParams: Readonly<Record<string, unknown>>,
	graph: WorkflowPersistedGraph | null,
	nodeId: string | null,
	fetchedModelsByProvider: Readonly<
		Record<string, readonly ProviderModelEntry[]>
	>,
) => {
	if (item.optionsSource === 'node.wiredTools') {
		return graph !== null && nodeId !== null
			? resolveEnabledToolOptions(graph, nodeId)
			: [];
	}

	if (item.optionsSource === 'langflower.models') {
		const providerId = nonEmptyProviderId(
			item.dependsOn !== undefined
				? currentParams[item.dependsOn]
				: undefined,
		);
		const staticIds =
			providerId !== undefined
				? langflowerConfig.provider?.[providerId]?.models
				: undefined;
		const fetched =
			providerId !== undefined
				? fetchedModelsByProvider[providerId]
				: undefined;

		return mergeProviderModelOptions(staticIds, fetched);
	}

	return resolveUiSchemaOptions(langflowerConfig, item, currentParams);
};

type InputPortConfig = PaletteNodeDefinition['inputsConfigs'][number];
type OutputPortConfig = PaletteNodeDefinition['outputsConfigs'][number];

type InputPortRow = {
	readonly portId: string;
	readonly label: string;
	readonly wireType: string;
	readonly hidden: boolean;
	/** `null` when the port has no editable on-node control or is a multi/dynamic slot. */
	readonly inline: InlineConfig | null;
	readonly value: unknown;
	/** A wire targets this input. The authored control is not the value in use. */
	readonly connected: boolean;
};

type OutputPortRow = {
	readonly portId: string;
	readonly label: string;
	readonly wireType: string;
	readonly hidden: boolean;
	readonly cachedValue: unknown;
};

/** Maps a uiSchema field's data `type` to an on-panel `InlineConfig` kind. */
const toInlineConfig = (
	item: UISchemaConstItem,
	langflowerConfig: LangflowerConfig,
	currentParams: Readonly<Record<string, unknown>>,
	graph: WorkflowPersistedGraph | null,
	nodeId: string | null,
	fetchedModelsByProvider: Readonly<
		Record<string, readonly ProviderModelEntry[]>
	>,
	defaultEmptyTitle: string | null,
): InlineConfig => {
	const options = resolveInspectorPanelOptions(
		item,
		langflowerConfig,
		currentParams,
		graph,
		nodeId,
		fetchedModelsByProvider,
	);

	switch (item.type) {
		case 'string':
		case 'url':
		case 'file-path':
		case 'phase':
		case 'llm-message':
			return 'text';
		case 'number':
			return numberInlineConfigFromUiSchema(item);
		case 'boolean':
			return 'boolean';
		case 'select':
			return {
				type: 'select',
				options: withSelectEmptyOption(
					item,
					options,
					defaultEmptyTitle,
				),
			};
		case 'tool-id-list':
			return {
				type: 'multiselect',
				options,
			};
		default:
			return 'text-multiline';
	}
};

/** True when any edge lands on this node's input port (any slot). */
const inputPortConnected = (
	graph: WorkflowPersistedGraph | null,
	nodeId: string,
	portId: string,
): boolean =>
	graph?.edges.some(
		(edge) => edge.toNodeId === nodeId && edge.toPort[0] === portId,
	) === true;

const inputWireType = (config: InputPortConfig): string => {
	if (config.dynamic === true) {
		return 'dynamic';
	}

	return formatWireType(config.wireType ?? 'any');
};

const outputWireType = (config: OutputPortConfig): string => {
	if (config.fromInput !== undefined) {
		return `from(${config.fromInput})`;
	}

	return formatWireType(config.wireType);
};

const panelUiSchema = (
	definition: PaletteNodeDefinition,
): readonly UISchemaConstItem[] => definition.uiSchema;

/**
 * Empty-option title for providers/models selects — the default this node
 * actually falls back to at run time.
 *
 * The hint belongs to the **capability** that injects the default
 * (`CAPABILITY_PROVIDERS` in `build-execution-context.ts`): `embed` →
 * `defaultEmbedding` (`config.embedding`), otherwise `defaultChat`
 * (`config.model`). uiSchema cannot discriminate — embed and LLM nodes carry
 * identical `providerId` / `model` items — so this reads `requires`.
 *
 * `requires` may be absent on hand-built fixtures, and `defineLlmNode` merges
 * author extras into `LLM_REQUIRED_CAPABILITIES`, so an LLM node can legally
 * list `embed`: test `chat` **before** `embed`.
 */
const panelDefaultEmptyTitle = (
	definition: PaletteNodeDefinition,
	config: LangflowerConfig,
): string | null => {
	const requires = definition.requires ?? [];

	if (requires.includes('chat')) {
		return defaultModelEmptyTitle(config.model);
	}

	if (requires.includes('embed')) {
		return defaultModelEmptyTitle(config.embedding);
	}

	return defaultModelEmptyTitle(config.model);
};

const buildPanelRows = (
	node: SelectedInspectorNode,
	config: LangflowerConfig,
	graph: WorkflowPersistedGraph | null,
	catalogs: ModelsCatalogMap,
): readonly InspectorPanelRow[] => {
	const fetchedModels = fetchedModelsFromCatalogs(catalogs);
	const defaultEmptyTitle = panelDefaultEmptyTitle(node.definition, config);

	return panelUiSchema(node.definition).map((item) => {
		const options = resolveInspectorPanelOptions(
			item,
			config,
			node.params,
			graph,
			node.id,
			fetchedModels,
		);

		if (item.type === 'tool-permission-table') {
			const rolePreset = parseLlmRolePreset(node.params['rolePreset']);
			const toolPermissions = resolveEffectiveToolPermissions(
				rolePreset,
				node.params['toolPermissions'],
			);
			const permissionRows = buildToolPermissionTableRows(
				options,
				toolPermissions,
				config.permission,
			);

			return {
				field: item.field,
				label: item.label ?? item.field,
				...(item.group !== undefined ? { group: item.group } : {}),
				config: 'text' as const,
				value: toolPermissions,
				kind: 'tool-permission-table' as const,
				permissionRows,
				...(permissionRows.length === 0
					? {
							emptyHint:
								options.length === 0
									? WIRED_TOOLS_EMPTY_HINT
									: 'All tools are denied by project floor',
						}
					: {}),
			};
		}

		const storedValue = node.params[item.field] ?? item.default;
		const value =
			item.optionsSource === 'langflower.mcpServers'
				? Array.isArray(storedValue)
					? storedValue.map(String)
					: []
				: storedValue;
		const providerId =
			item.optionsSource === 'langflower.models'
				? nonEmptyProviderId(node.params['providerId'])
				: undefined;
		const modelsPresentation =
			item.optionsSource === 'langflower.models'
				? providerId === undefined
					? {
							disabled: false,
							emptyHint: SELECT_PROVIDER_HINT,
						}
					: resolveModelsFieldPresentation(
							options.length,
							modelsFieldState(providerId, catalogs),
						)
				: undefined;

		const catalogEmptyHint =
			options.length === 0
				? item.optionsSource === 'node.wiredTools'
					? WIRED_TOOLS_EMPTY_HINT
					: item.optionsSource === 'langflower.mcpServers'
						? MCP_SERVERS_EMPTY_HINT
						: item.optionsSource === 'langflower.skills'
							? SKILLS_EMPTY_HINT
							: item.optionsSource === 'langflower.providers'
								? PROVIDERS_EMPTY_HINT
								: undefined
				: undefined;

		return {
			field: item.field,
			label: item.label ?? item.field,
			...(item.group !== undefined ? { group: item.group } : {}),
			config: toInlineConfig(
				item,
				config,
				node.params,
				graph,
				node.id,
				fetchedModels,
				defaultEmptyTitle,
			),
			value,
			...(modelsPresentation !== undefined
				? {
						disabled: modelsPresentation.disabled,
						...(modelsPresentation.fieldError !== undefined
							? {
									fieldError: modelsPresentation.fieldError,
								}
							: {}),
						...(modelsPresentation.emptyHint !== undefined
							? {
									emptyHint: modelsPresentation.emptyHint,
								}
							: {}),
					}
				: catalogEmptyHint !== undefined
					? { emptyHint: catalogEmptyHint }
					: {}),
		};
	});
};

@Component({
	selector: 'lf-inspector-panel',
	standalone: true,
	imports: [
		AsyncPipe,
		NgTemplateOutlet,
		LfInlineFieldComponent,
		LfToolPermissionTableComponent,
	],
	template: `
		@if (selectedNode(); as node) {
			<div class="flex flex-col gap-4">
				@if (editsLiveRun()) {
					<p
						role="status"
						class="rounded-md border border-amber-400 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800 dark:border-amber-500 dark:bg-amber-950/40 dark:text-amber-300"
					>
						Live edit: an agent applies changed settings on its next
						turn. How a custom node takes them depends on its
						implementation.
					</p>
				}
				<div>
					<div class="flex items-start justify-between gap-2">
						<h2
							class="text-sm font-semibold text-zinc-900 dark:text-zinc-100"
						>
							{{ node.ui.label ?? node.definition.displayName }}
						</h2>
						<button
							type="button"
							class="rounded-md border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-600 transition hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
							aria-label="Close inspector"
							(click)="onClose()"
						>
							Close
						</button>
					</div>
					<p
						class="mt-0.5 text-[10px] text-zinc-500 dark:text-zinc-400"
					>
						{{ node.type }} · {{ node.id }}
					</p>
					@if (descriptionHtml() !== null) {
						<div
							class="prose prose-xs mt-2 max-w-none text-zinc-600 dark:prose-invert dark:text-zinc-300"
							[innerHTML]="descriptionHtml()"
						></div>
					}
				</div>

				<ng-template #panelRow let-row>
					<div class="flex flex-col gap-1">
						<span
							class="text-[10px] font-medium text-zinc-600 dark:text-zinc-300"
						>
							{{ row.label }}
						</span>
						@if (
							row.kind === 'tool-permission-table' &&
							row.permissionRows !== undefined
						) {
							<lf-tool-permission-table
								[rows]="row.permissionRows"
								[disabled]="row.disabled === true || !canEdit()"
								(decisionChange)="
									onToolPermissionChange(
										$event.toolId,
										$event.decision
									)
								"
							/>
						} @else {
							<lf-inline-field
								[config]="row.config"
								[value]="row.value"
								[disabled]="
									row.disabled === true ||
									isFieldLocked(row.field)
								"
								[expandLabel]="row.label"
								(valueChange)="onFieldChange(row.field, $event)"
							/>
						}
						@if (row.fieldError !== undefined) {
							<p
								class="text-[10px] text-rose-600 dark:text-rose-400"
							>
								{{ row.fieldError }}
							</p>
						} @else if (row.emptyHint !== undefined) {
							<p
								class="text-[10px] text-zinc-500 dark:text-zinc-400"
							>
								{{ row.emptyHint }}
							</p>
						}
					</div>
				</ng-template>

				@if (panelGroups$ | async; as groups) {
					@if (groups.length === 1) {
						<div class="flex flex-col gap-2">
							@for (
								row of groups[0]?.rows ?? [];
								track row.field
							) {
								<ng-container
									*ngTemplateOutlet="
										panelRow;
										context: { $implicit: row }
									"
								/>
							}
						</div>
					} @else if (groups.length > 1) {
						<div class="flex flex-col gap-1.5">
							@for (group of groups; track group.key) {
								<details
									class="rounded-md border border-zinc-200 dark:border-zinc-800"
									[open]="!group.collapsed"
								>
									<summary
										class="cursor-pointer select-none px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400"
									>
										{{ group.label }}
									</summary>
									<div
										class="flex flex-col gap-2 px-2 pb-2 pt-1"
									>
										@for (
											row of group.rows;
											track row.field
										) {
											<ng-container
												*ngTemplateOutlet="
													panelRow;
													context: { $implicit: row }
												"
											/>
										}
									</div>
								</details>
							}
						</div>
					}
				}

				<div class="flex flex-col gap-1.5">
					<span
						class="text-[10px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400"
					>
						Inputs
					</span>
					@for (row of inputRows(); track row.portId) {
						<div class="flex flex-col gap-1">
							<span
								class="text-[10px] text-zinc-600 dark:text-zinc-300"
							>
								{{ row.label }}
								<span class="text-zinc-400 dark:text-zinc-500"
									>· {{ row.wireType }}</span
								>
								@if (row.hidden) {
									<span
										class="text-zinc-400 dark:text-zinc-500"
										>· hidden</span
									>
								}
							</span>
							@if (row.inline !== null) {
								<lf-inline-field
									[config]="row.inline"
									[value]="row.value"
									[disabled]="!canEdit() || row.connected"
									[expandable]="!row.connected"
									[expandLabel]="row.label"
									(valueChange)="
										onInputChange(row.portId, $event)
									"
								/>
							} @else {
								<pre
									class="lf-scroll max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-zinc-50 p-1.5 text-[11px] leading-4 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400"
									>{{ formatValue(row.value) }}</pre>
							}
						</div>
					} @empty {
						<p class="text-[11px] text-zinc-500 dark:text-zinc-400">
							This node has no input ports.
						</p>
					}
				</div>

				<div class="flex flex-col gap-1.5">
					<span
						class="text-[10px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400"
					>
						Outputs (cached)
					</span>
					@for (row of outputRows(); track row.portId) {
						<div class="flex flex-col gap-1">
							<span
								class="text-[10px] text-zinc-600 dark:text-zinc-300"
							>
								{{ row.label }}
								<span class="text-zinc-400 dark:text-zinc-500"
									>· {{ row.wireType }}</span
								>
								@if (row.hidden) {
									<span
										class="text-zinc-400 dark:text-zinc-500"
										>· hidden</span
									>
								}
							</span>
							<pre
								class="lf-scroll max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-zinc-50 p-1.5 text-[11px] leading-4 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400"
								>{{
									row.cachedValue === undefined
										? '—'
										: formatValue(row.cachedValue)
								}}</pre>
						</div>
					} @empty {
						<p class="text-[11px] text-zinc-500 dark:text-zinc-400">
							This node has no output ports.
						</p>
					}
				</div>
			</div>
		} @else {
			<p class="mt-2 text-xs leading-5 text-zinc-500 dark:text-zinc-400">
				Select a node on the canvas to inspect its details.
			</p>
		}
	`,
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LfInspectorPanelComponent {
	private readonly bridge = inject(LangflowerBridgeService);
	private readonly execution = inject(WorkflowExecutionService);
	private readonly configProjection = inject(
		LangflowerConfigProjectionService,
	);
	private readonly modelsCatalogProjection = inject(
		ModelsCatalogProjectionService,
	);
	private readonly selection = inject(SelectedNodeProjectionService);

	readonly selectedNode = this.selection.selectedNode;
	readonly descriptionHtml = computed(() => {
		const node = this.selectedNode();

		if (node === null) {
			return null;
		}

		return renderNodeDescriptionMarkdown(node.definition.description);
	});
	readonly langflowerConfig = this.configProjection.config;
	readonly activeGraph = this.execution.activeGraph;
	/**
	 * Settings and input values: locked during a run unless live edit is on.
	 * The running node takes them from its next step.
	 */
	readonly canEdit = inject(LiveEditService).canEdit;
	/** Edits now reach a running workflow (shows the live edit warning). */
	readonly editsLiveRun = computed(
		() => this.execution.isRunning() && this.canEdit(),
	);

	/**
	 * Panel param rows from catalogs$ (+ selection / config / graph).
	 * Async pipe waits until the first catalog snapshot; no null handling.
	 */
	readonly panelGroups$ = combineLatest({
		catalogs: this.modelsCatalogProjection.catalogs$,
		node: this.selection.selectedNode$,
		config: this.configProjection.config$,
		graph: toObservable(this.activeGraph),
	}).pipe(
		map(({ catalogs, node, config, graph }) =>
			node === null
				? []
				: groupPanelRows(
						node.id,
						buildPanelRows(node, config, graph, catalogs),
					),
		),
	);

	readonly inputRows = computed<readonly InputPortRow[]>(() => {
		const node = this.selectedNode();
		const graph = this.activeGraph();

		if (node === null) {
			return [];
		}

		return node.definition.inputsConfigs
			.filter(
				(entry): entry is InputPortConfig & { portId: string } =>
					typeof entry.portId === 'string',
			)
			.map((entry) => {
				const portId = entry.portId;
				const value =
					node.inputs[portId] !== undefined
						? node.inputs[portId]
						: entry.defaultValue;

				return {
					portId,
					label: entry.name ?? portId,
					wireType: inputWireType(entry),
					hidden: entry.hidden === true,
					inline:
						entry.multi === undefined
							? (entry.inline ?? null)
							: null,
					value,
					connected: inputPortConnected(graph, node.id, portId),
				};
			});
	});

	readonly outputRows = computed<readonly OutputPortRow[]>(() => {
		const node = this.selectedNode();

		if (node === null) {
			return [];
		}

		return node.definition.outputsConfigs
			.filter(
				(entry): entry is OutputPortConfig & { portId: string } =>
					entry !== undefined && typeof entry.portId === 'string',
			)
			.map((entry) => {
				const portId = entry.portId;

				return {
					portId,
					label: entry.name ?? portId,
					wireType: outputWireType(entry),
					hidden: entry.hidden === true,
					cachedValue: this.execution.latestOutputValue(
						node.id,
						portId,
					),
				};
			});
	});

	readonly formatValue = formatPortValue;

	onToolPermissionChange(
		toolId: string,
		decision: ToolPermissionDecision,
	): void {
		const node = this.selectedNode();

		if (node === null || !this.canEdit()) {
			return;
		}

		const rolePreset = parseLlmRolePreset(node.params['rolePreset']);
		const current = resolveEffectiveToolPermissions(
			rolePreset,
			node.params['toolPermissions'],
		);
		const floor = toolFloorDecisionForUi(
			this.langflowerConfig().permission,
			toolId,
		);
		const nextDecision = clampToolPermissionForUi(floor, decision);

		this.bridge.raw['editor.updateNode.requested'].next({
			nodeId: node.id as NodeId,
			params: {
				...node.params,
				toolPermissions: { ...current, [toolId]: nextDecision },
			},
		});
	}

	onClose(): void {
		this.bridge.raw['editor.selectNode.requested'].next({
			nodeId: null,
		});
	}

	/** A locked run locks the settings, except the one that only mutes the log. */
	isFieldLocked(field: string): boolean {
		return field !== MUTE_STREAMING_PARAM && !this.canEdit();
	}

	onFieldChange(field: string, value: unknown): void {
		const node = this.selectedNode();

		if (node === null || this.isFieldLocked(field)) {
			return;
		}

		const params =
			field === 'rolePreset'
				? paramsAfterRolePresetApply(
						node.params,
						parseLlmRolePreset(value),
					)
				: { ...node.params, [field]: value };

		this.bridge.raw['editor.updateNode.requested'].next({
			nodeId: node.id as NodeId,
			params,
		});
	}

	onInputChange(portId: string, value: unknown): void {
		const node = this.selectedNode();

		if (
			node === null ||
			!this.canEdit() ||
			inputPortConnected(this.activeGraph(), node.id, portId)
		) {
			return;
		}

		this.bridge.raw['editor.updateNode.requested'].next({
			nodeId: node.id as NodeId,
			inputs: { ...node.inputs, [portId]: value },
		});
	}
}
