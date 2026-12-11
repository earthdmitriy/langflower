import {
	toHarnessDisplayPath,
	type PathFenceOptions,
	type WriteFenceOptions,
} from '../path-sandbox.js';
import type { HandlerContext } from './types.js';

export const fenceOptions = (ctx: HandlerContext): PathFenceOptions => ({
	denyPaths: ctx.denyPaths,
	allowedRoots: ctx.allowedRoots,
});

/** {@link fenceOptions} plus what a tool that changes files needs. */
export const writeFenceOptions = (ctx: HandlerContext): WriteFenceOptions => ({
	...fenceOptions(ctx),
	hasLangflowerTools: ctx.hasLangflowerTools?.() === true,
});

export const displayPath = (ctx: HandlerContext, absolute: string): string =>
	toHarnessDisplayPath(ctx.projectRoot, absolute, ctx.allowedRoots);
