import { isToolLogEntry, type ToolLogEntry } from '@langflower/node-sdk/llm';
import { formatPortValue } from '../../../utils/format-port-value';
import type { PortStreamItem, SequencedFrame } from '../types';
import {
	isToolCallFoldValue,
	isUnmatchedToolCall,
	parseGeneratingLine,
	parseToolRequestLine,
	readToolResponseFrame,
	type ToolCallFoldValue,
} from './tool-log-line';

type PortStreamFrame = Pick<
	SequencedFrame,
	'source' | 'runId' | 'state' | 'value' | 'meta' | 'seq'
>;

export const toolInteractionId = (
	meta: PortStreamFrame['meta'],
): string | undefined => {
	if (
		'interactionId' in meta &&
		(meta.presentation === 'tool-request' ||
			meta.presentation === 'tool-response')
	) {
		return meta.interactionId;
	}
	return undefined;
};

export const isGrowingPresentation = (
	presentation: PortStreamFrame['meta']['presentation'],
): boolean =>
	presentation === 'reasoning' ||
	presentation === 'progress' ||
	presentation === 'draft' ||
	presentation === 'shell';

const toItem = (frame: PortStreamFrame): PortStreamItem => ({
	source: frame.source,
	runId: frame.runId,
	state: frame.state,
	value: frame.value,
	meta: frame.meta,
	seq: frame.seq,
});

/** Append a streaming chunk onto an open growing item's value. */
const appendGrowingValue = (prev: unknown, next: unknown): unknown => {
	if (typeof next === 'string') {
		if (typeof prev === 'string') {
			return prev + next;
		}
		const prevText = formatPortValue(prev);
		return prevText.length > 0 ? prevText + next : next;
	}
	const nextText = formatPortValue(next);
	if (nextText.length === 0) {
		return prev;
	}
	const prevText = typeof prev === 'string' ? prev : formatPortValue(prev);
	return prevText.length > 0 ? `${prevText}\n${nextText}` : nextText;
};

/** Tool request/response bodies are whole messages. */
const mergeToolBodies = (prev: unknown, next: unknown): string => {
	const left = formatPortValue(prev);
	const right = formatPortValue(next);
	if (left.length === 0) {
		return right;
	}
	if (right.length === 0) {
		return left;
	}
	return `${left}\n${right}`;
};

const findLastToolIndex = (
	items: readonly PortStreamItem[],
	interactionId: string,
): number => {
	for (let index = items.length - 1; index >= 0; index -= 1) {
		if (toolInteractionId(items[index]!.meta) === interactionId) {
			return index;
		}
	}
	return -1;
};

/**
 * Last open row (no result yet) for this call. A `running` line whose id
 * differs from its `generating` line (provider sent the id late) falls
 * back to the last open generating row with the same tool name.
 */
const findOpenCallIndex = (
	items: readonly PortStreamItem[],
	callId: string,
	name: string | undefined,
): number => {
	const open = (item: PortStreamItem): ToolCallFoldValue | undefined =>
		isUnmatchedToolCall(item.value) ? item.value : undefined;
	const lastIndexWhere = (
		matches: (value: ToolCallFoldValue | undefined) => boolean,
	): number => {
		for (let index = items.length - 1; index >= 0; index -= 1) {
			if (matches(open(items[index]!))) {
				return index;
			}
		}
		return -1;
	};
	const byId = lastIndexWhere((value) => value?.callId === callId);
	if (byId !== -1 || name === undefined) {
		return byId;
	}

	return lastIndexWhere(
		(value) => value?.generating !== undefined && value.name === name,
	);
};

const entryName = (entry: ToolLogEntry): string | undefined => {
	switch (entry.status) {
		case 'generating':
			return parseGeneratingLine(entry.text)?.name;
		case 'running':
			return parseToolRequestLine(entry.text)?.name;
		case 'done':
			return undefined;
	}
};

/** The row value after one entry, given the row it updates (if any). */
const entryCallValue = (
	entry: ToolLogEntry,
	previous: ToolCallFoldValue | undefined,
): ToolCallFoldValue | undefined => {
	switch (entry.status) {
		case 'generating': {
			const line = parseGeneratingLine(entry.text);
			return {
				name: line?.name ?? previous?.name ?? '',
				args: previous?.args ?? '',
				callId: entry.callId,
				generating: line?.label ?? entry.text,
			};
		}
		case 'running': {
			const request = parseToolRequestLine(entry.text);
			return request === undefined
				? undefined
				: {
						name: request.name,
						args: request.args,
						callId: entry.callId,
					};
		}
		case 'done': {
			const response = readToolResponseFrame(entry);
			return {
				name: response?.name ?? previous?.name ?? '',
				args: previous?.args ?? '',
				callId: entry.callId,
				result: response?.result ?? entry.text,
				...(response?.files !== undefined
					? { files: response.files }
					: {}),
			};
		}
	}
};

/** One row per `callId`: generating → running → done update it in place. */
const foldToolEntry = (
	items: readonly PortStreamItem[],
	frame: PortStreamFrame,
	entry: ToolLogEntry,
): readonly PortStreamItem[] => {
	const index = findOpenCallIndex(items, entry.callId, entryName(entry));
	const existing = index === -1 ? undefined : items[index];
	const previous =
		existing !== undefined && isToolCallFoldValue(existing.value)
			? existing.value
			: undefined;
	const value = entryCallValue(entry, previous);

	if (value === undefined) {
		return [...items, toItem(frame)];
	}

	if (existing === undefined) {
		return [...items, { ...toItem(frame), value }];
	}

	return items.map((item, itemIndex) =>
		itemIndex === index
			? { ...item, state: frame.state, meta: frame.meta, value }
			: item,
	);
};

/**
 * Event-sourced port-stream fold: one frame in → updated item list.
 * Snapshots replay by reducing the frame sequence through this same function.
 */
export const foldPortStream = (
	items: readonly PortStreamItem[],
	frame: PortStreamFrame,
): readonly PortStreamItem[] => {
	const interactionId = toolInteractionId(frame.meta);
	if (interactionId !== undefined) {
		const index = findLastToolIndex(items, interactionId);
		if (index === -1) {
			return [...items, toItem(frame)];
		}
		const existing = items[index]!;
		const merged: PortStreamItem = {
			...existing,
			state: frame.state,
			meta: frame.meta,
			value: mergeToolBodies(existing.value, frame.value),
		};
		return items.map((item, itemIndex) =>
			itemIndex === index ? merged : item,
		);
	}

	const presentation = frame.meta.presentation;
	if (presentation === 'tool') {
		if (isToolLogEntry(frame.value)) {
			return foldToolEntry(items, frame, frame.value);
		}

		const request = parseToolRequestLine(frame.value);
		if (request !== undefined) {
			return [
				...items,
				{
					...toItem(frame),
					value: { name: request.name, args: request.args },
				},
			];
		}

		const response = readToolResponseFrame(frame.value);
		if (response !== undefined) {
			const last = items[items.length - 1];
			if (last !== undefined && isUnmatchedToolCall(last.value)) {
				return [
					...items.slice(0, -1),
					{
						...last,
						state: frame.state,
						value: {
							name: last.value.name,
							args: last.value.args,
							result: response.result,
							...(response.files !== undefined
								? { files: response.files }
								: {}),
						},
					},
				];
			}
		}

		return [...items, toItem(frame)];
	}

	if (isGrowingPresentation(presentation)) {
		const last = items[items.length - 1];
		if (
			last !== undefined &&
			last.meta.presentation === presentation &&
			toolInteractionId(last.meta) === undefined
		) {
			return [
				...items.slice(0, -1),
				{
					...last,
					state: frame.state,
					meta: frame.meta,
					value: appendGrowingValue(last.value, frame.value),
				},
			];
		}
		return [...items, toItem(frame)];
	}

	return [...items, toItem(frame)];
};

/** Replay an ordered frame sequence through {@link foldPortStream}. */
export const replayPortStream = (
	frames: readonly PortStreamFrame[],
): readonly PortStreamItem[] => frames.reduce(foldPortStream, []);
