import { isLlmRecoveryNotice } from '@langflower/node-sdk/llm';
import { formatPortValue } from '../../utils/format-port-value.js';
import type { PortStreamItem } from '../feed-folding/types.js';
import {
	formatAutokickRetryBanner,
	formatAutokickRetryHeadline,
} from './format-autokick-retry-banner.js';
import { formatFeedCollapsedPreview } from './format-feed-collapsed-preview.js';

export const collapsedSummary = (label: string, value: unknown): string =>
	`${label} — ${formatFeedCollapsedPreview(value)}`;

export const itemText = (item: PortStreamItem): string =>
	formatPortValue(item.value);

const record = (
	value: unknown,
): Readonly<Record<string, unknown>> | undefined =>
	typeof value === 'object' && value !== null
		? (value as Readonly<Record<string, unknown>>)
		: undefined;

const textField = (
	row: Readonly<Record<string, unknown>> | undefined,
	key: string,
): string | undefined => {
	const value = row?.[key];
	return typeof value === 'string' && value.length > 0 ? value : undefined;
};

const answererText = (value: unknown): string | undefined => {
	const answerer = record(value);
	if (
		answerer?.['kind'] === 'foreman' &&
		typeof answerer['nodeId'] === 'string'
	) {
		return `Foreman ${answerer['nodeId']}`;
	}
	return answerer?.['kind'] === 'person' ? 'person' : undefined;
};

/** One verdict: rule, pattern, summary, and who answered. */
export const permissionFactText = (value: unknown): string => {
	const ask = record(value);
	const summary = textField(ask, 'summary') ?? '';
	const rule = textField(ask, 'rule');
	const pattern = textField(ask, 'pattern');
	const who = answererText(ask?.['answerer']);

	if (rule === undefined && who === undefined) {
		return summary.length > 0 ? summary : formatPortValue(value);
	}

	const matched = pattern !== undefined ? ` matched «${pattern}»` : '';
	const by = who !== undefined ? ` · ${who}` : '';

	return `${rule ?? 'permission'}${matched}. ${summary}${by}`;
};

/**
 * Grant or denial line. Names the rule and who answered. A reply object
 * with only ids is blank, so the row label stands without a JSON dump.
 */
const permissionVerdictText = (value: unknown): string => {
	const row = record(value);
	const rule = textField(row, 'rule') ?? textField(row, 'toolId');
	const pattern = textField(row, 'pattern');
	const who = answererText(row?.['answerer']);
	const matched =
		rule === undefined
			? undefined
			: pattern !== undefined
				? `${rule} «${pattern}»`
				: rule;

	if (matched !== undefined && who !== undefined) {
		return `${matched} · ${who}`;
	}

	return matched ?? who ?? '';
};

/** `': bash «*» · Foreman …'`, or empty when the reply has nothing to name. */
export const permissionVerdictSuffix = (value: unknown): string => {
	const text = permissionVerdictText(value);
	return text.length > 0 ? `: ${text}` : '';
};

export const recoveryBanner = (
	item: PortStreamItem,
	nowMs: number,
	includeTimer: boolean,
): string => {
	if (
		isLlmRecoveryNotice(item.value) &&
		item.value.code === 'retry' &&
		item.value.nextAttemptAt !== undefined
	) {
		return includeTimer
			? formatAutokickRetryBanner(item.value, nowMs)
			: formatAutokickRetryHeadline(item.value);
	}

	return itemText(item);
};

export const presentationLabel = (item: PortStreamItem): string => {
	switch (item.meta.presentation) {
		case 'reasoning':
			return 'Reasoning';
		case 'progress':
			return 'PROGRESS';
		case 'draft':
			return 'Draft';
		case 'tool':
		case 'tool-request':
		case 'tool-response':
			return 'Tool';
		case 'shell':
			return 'Shell';
		case 'result':
			return 'Response';
		case 'recovery':
			return 'Recovery';
		case 'error':
			return 'Error';
		case 'permission-ask':
			return 'Permission';
		case 'permission-grant':
			return 'Permission allowed';
		case 'permission-deny':
			return 'Permission denied';
		case 'ask-user-ask':
			return 'Ask';
		case 'ask-user-reply':
			return 'User';
		case 'hitl-user':
			return 'User';
		case 'steering-pause':
			return 'Paused';
		case 'steering-resume':
			return 'Resumed';
		default:
			return 'Data';
	}
};
