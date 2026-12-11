import { SHELL_COMMAND_NODE_TYPES } from '@langflower/common-nodes/cli/shell-command-nodes';
import type { ReactiveNodeDefinition } from '@langflower/node-sdk';
import {
	catchError,
	debounceTime,
	filter,
	firstValueFrom,
	map,
	merge,
	of,
	race,
	scan,
	shareReplay,
	startWith,
	switchMap,
	take,
	timer,
	type Observable,
} from 'rxjs';
import { buildExecutionContext } from '../../bridge/build-execution-context.js';
import type { ServerContext } from '../../server-context.js';
import { buildPersistedNode } from '../apply-editor-mutation.js';
import type { WorkflowToolResult } from './edit-workflow.js';
import { checkSettings } from './node-fields.js';
import { commandOf, type ShellGate } from './shell-command-gate.js';

export type TryNodeDeps = Pick<
	ServerContext,
	| 'projectDir'
	| 'resolveDefinition'
	| 'langflowerConfigService'
	| 'customNodeRegistry'
> & {
	/** Quiet time after the first result before the try ends. */
	readonly settleMs?: number;
	/** Holds a CLI command to the calling agent's `bash` permission. */
	readonly gateShell: ShellGate;
	/** Custom `try_node`: no command text. */
	readonly gateNoText?: ShellGate;
	/** `try_node` of a workflow call. A deny caller cannot start it. */
	readonly gateWorkflowCall?: ShellGate;
};

type PortEvent = {
	readonly port: string;
	readonly kind: 'value' | 'error';
	readonly value: unknown;
	/** A value of a streaming port (progress) does not end the try. */
	readonly result: boolean;
};

const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 600;
const DEFAULT_SETTLE_MS = 500;
const MAX_VALUE_CHARS = 2000;

const failed = (text: string): WorkflowToolResult => ({ ok: false, text });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const list = (items: readonly string[]): string =>
	items.length > 0 ? items.join(', ') : 'none';

const isToolHandleList = (
	value: unknown,
): value is readonly { readonly toolId: string }[] =>
	Array.isArray(value) &&
	value.length > 0 &&
	value.every((item) => isRecord(item) && typeof item['toolId'] === 'string');

/** Text an agent can read; long values are cut. */
const show = (value: unknown): string => {
	const text =
		value instanceof Error
			? value.message
			: isToolHandleList(value)
				? `tools: ${value.map((tool) => tool.toolId).join(', ')}`
				: typeof value === 'string'
					? value
					: (JSON.stringify(value) ?? String(value));

	return text.length > MAX_VALUE_CHARS
		? `${text.slice(0, MAX_VALUE_CHARS)}… (${text.length - MAX_VALUE_CHARS} more characters)`
		: text;
};

const portIds = (
	ports: readonly { readonly portId: string | symbol }[],
): string[] =>
	ports.flatMap((port) =>
		typeof port.portId === 'string' ? [port.portId] : [],
	);

/** Inputs to send: the agent's, else the inline default of the port. */
const seedsFor = (
	definition: ReactiveNodeDefinition,
	given: Readonly<Record<string, unknown>>,
): readonly (readonly [string, unknown])[] =>
	definition.inputsConfigs.flatMap((port) => {
		if (typeof port.portId !== 'string') {
			return [];
		}

		const value =
			port.portId in given
				? given[port.portId]
				: port.inline !== undefined
					? port.defaultValue
					: undefined;

		return value === undefined ? [] : [[port.portId, value] as const];
	});

/** Every value and error of every output, as they come. */
const portEvents = (
	definition: ReactiveNodeDefinition,
	outputs: Readonly<
		Record<
			string | symbol,
			{
				readonly value$: Observable<unknown>;
				readonly error$: Observable<unknown>;
			}
		>
	>,
): Observable<PortEvent> =>
	merge(
		...definition.outputsConfigs.flatMap((config) => {
			const output =
				typeof config.portId === 'string'
					? outputs[config.portId]
					: undefined;

			if (typeof config.portId !== 'string' || output === undefined) {
				return [];
			}

			const port = config.portId;
			const streaming = config.feed?.streaming === true;

			return [
				output.value$.pipe(
					map((value): PortEvent => ({
						port,
						kind: 'value',
						value,
						result: !streaming,
					})),
				),
				output.error$.pipe(
					filter(
						(error) =>
							error !== false &&
							error !== null &&
							error !== undefined,
					),
					map((value): PortEvent => ({
						port,
						kind: 'error',
						value,
						result: true,
					})),
				),
			];
		}),
	).pipe(
		// A node that throws ends its streams; report it once, as the node's error.
		catchError((value: unknown) =>
			of<PortEvent>({ port: 'node', kind: 'error', value, result: true }),
		),
	);

const report = (
	type: string,
	events: readonly PortEvent[],
	timedOut: boolean,
	timeoutSeconds: number,
): WorkflowToolResult => {
	const errors = events.filter((event) => event.kind === 'error');
	const lines = events.map(
		(event) =>
			`- ${event.port}${event.kind === 'error' ? ' (error)' : ''}: ${show(event.value)}`,
	);
	const outcome =
		events.length === 0
			? timedOut
				? `${type} gave no output in ${timeoutSeconds} s. Check that every input it waits for got a value.`
				: `${type} gave no output.`
			: timedOut && !events.some((event) => event.result)
				? `${type} was still working after ${timeoutSeconds} s. Output so far:`
				: `${type} gave:`;

	return {
		ok: errors.length === 0 && events.some((event) => event.result),
		text: [outcome, ...lines].join('\n'),
	};
};

/**
 * Composer: check the request → hold a shell command to the caller's `bash`
 * permission → build the node's run context → run a private
 * instance beside any active run → collect what its outputs give until they
 * go quiet or time runs out. Nothing on the canvas changes.
 */
export const tryNode = async (
	deps: TryNodeDeps,
	request: Readonly<Record<string, unknown>>,
): Promise<WorkflowToolResult> => {
	// 1. Which node, with which settings and inputs
	const type = request['nodeType'];
	const settings = isRecord(request['settings']) ? request['settings'] : {};
	const definition =
		typeof type === 'string'
			? deps.resolveDefinition({ type, params: settings })
			: undefined;

	if (typeof type !== 'string' || definition === undefined) {
		return failed(
			`try_node: unknown node type ${JSON.stringify(type)}. It runs any palette node; describe_node_types lists them. Custom node types: ${list(deps.customNodeRegistry.list().map((item) => item.type))}.`,
		);
	}

	const inputs = isRecord(request['inputs']) ? request['inputs'] : {};
	const inputNames = portIds(definition.inputsConfigs);
	const problems = [
		...checkSettings('settings', definition, settings),
		...Object.keys(inputs)
			.filter((port) => !inputNames.includes(port))
			.map(
				(port) =>
					`inputs: ${type} has no input "${port}". Inputs: ${list(inputNames)}.`,
			),
	];

	if (problems.length > 0) {
		return failed(problems.join('\n'));
	}

	const custom = deps.customNodeRegistry
		.list()
		.some((item) => item.type === type);
	const refusal = SHELL_COMMAND_NODE_TYPES.includes(type)
		? await deps.gateShell(type, commandOf(inputs))
		: type === 'common-workflow-call'
			? await deps.gateWorkflowCall?.(type, undefined)
			: custom
				? await deps.gateNoText?.(type, undefined)
				: undefined;

	if (refusal !== undefined) {
		return refusal;
	}

	const timeoutSeconds =
		typeof request['timeoutSeconds'] === 'number' &&
		request['timeoutSeconds'] > 0
			? Math.min(request['timeoutSeconds'], MAX_TIMEOUT_SECONDS)
			: DEFAULT_TIMEOUT_SECONDS;

	// 2. The run context a workflow would give it
	const persisted = buildPersistedNode(definition, {
		type,
		position: { x: 0, y: 0 },
		params: settings,
	});
	const runId = `try-${crypto.randomUUID()}`;
	const built = await buildExecutionContext(deps, runId, {
		id: `try-${type}`,
		type,
		params: persisted.params,
	}).then(
		(ctx) => ({ ok: true as const, ctx }),
		(error: unknown) => ({
			ok: false as const,
			message: error instanceof Error ? error.message : String(error),
		}),
	);

	if (!built.ok) {
		return failed(`${type} cannot run here: ${built.message}`);
	}

	// 3. Listen first, then feed the context and the inputs
	const instance = definition.getInstance();
	const log$ = portEvents(definition, instance.outputs).pipe(
		scan((log: readonly PortEvent[], event) => [...log, event], []),
		startWith([] as readonly PortEvent[]),
		shareReplay({ bufferSize: 1, refCount: true }),
	);
	const settled$ = log$.pipe(
		debounceTime(deps.settleMs ?? DEFAULT_SETTLE_MS),
		filter((log) => log.some((event) => event.result)),
		map((log) => ({ log, timedOut: false })),
	);
	const timedOut$ = timer(timeoutSeconds * 1000).pipe(
		switchMap(() => log$.pipe(take(1))),
		map((log) => ({ log, timedOut: true })),
	);
	const done = firstValueFrom(race(settled$, timedOut$));

	instance.ctxConnection.connect(of(built.ctx));
	seedsFor(definition, inputs).forEach(([port, value]) => {
		instance.inputs[port]?.connect(of(value));
	});

	// 4. What came out
	const { log, timedOut } = await done;
	return report(type, log, timedOut, timeoutSeconds);
};
