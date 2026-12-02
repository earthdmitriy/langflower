import { EMPTY } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { makeInput } from '../define-reactive-node/io-helpers.js';
import { defaultLlmInventoryInputs } from './default-llm-ports.js';
import {
	controlIssuer,
	FOREMAN_HANDLE_WIRE_TYPE,
	isForemanControl,
	isForemanHandle,
	type ForemanHandle,
} from './foreman.js';

const handle: ForemanHandle = {
	foremanNodeId: 'boss',
	title: 'Boss',
	attach: () => EMPTY,
};

describe('foreman guards', () => {
	it('recognises a handle and rejects the unwired default', () => {
		expect(isForemanHandle(handle)).toBe(true);
		expect(isForemanHandle(false)).toBe(false);
		expect(isForemanHandle({ foremanNodeId: 'boss', title: 'Boss' })).toBe(
			false,
		);
	});

	it('recognises Foreman commands, which always name their issuer', () => {
		expect(isForemanControl({ kind: 'accept', by: 'boss' })).toBe(true);
		expect(isForemanControl({ kind: 'steer', text: 'x', by: 'boss' })).toBe(
			true,
		);
		expect(isForemanControl({ kind: 'pause' })).toBe(false);
		expect(isForemanControl({ kind: 'accept' })).toBe(false);
	});

	it('names the issuer of a control payload', () => {
		expect(controlIssuer({ kind: 'pause', by: 'boss' })).toBe('boss');
		expect(controlIssuer({ kind: 'pause' })).toBeUndefined();
	});
});

describe('agent foreman input', () => {
	it('is a single, wired input that defaults to false', () => {
		const { foreman } = defaultLlmInventoryInputs(makeInput);
		expect(foreman.meta).toMatchObject({
			portId: 'foreman',
			mode: 'single',
			wireType: FOREMAN_HANDLE_WIRE_TYPE,
			defaultValue: false,
		});
		expect(foreman.meta.hidden).toBeUndefined();
	});
});
