import type { LlmLoopAction, LlmLoopState } from './llm-loop-types.js';
import { autokickKickUserTurn } from './autokick-recovery.js';

const assertNever = (value: never): never => {
	throw new Error(`Unhandled LLM loop action: ${JSON.stringify(value)}`);
};

export const reduceLlmLoop = (
	state: LlmLoopState,
	action: LlmLoopAction,
): LlmLoopState => {
	switch (action.type) {
		case 'round.prepared':
			return {
				...state,
				phase: 'streaming',
				committedMessages: [...action.messages],
				roundCheckpoint: [...action.messages],
				partial: { reasoning: '', draft: '' },
				suspendedBy: undefined,
				failure: undefined,
			};
		case 'stream.reasoning':
			return {
				...state,
				partial: {
					...state.partial,
					reasoning: `${state.partial.reasoning}${action.text}`,
				},
			};
		case 'stream.draft':
			return {
				...state,
				partial: {
					...state.partial,
					draft: `${state.partial.draft}${action.text}`,
				},
			};
		case 'stream.done':
			if (action.toolCalls !== undefined && action.toolCalls.length > 0) {
				return {
					...state,
					phase: 'tools',
					committedMessages: [
						...state.committedMessages,
						{
							role: 'assistant',
							content:
								action.text.length > 0
									? action.text
									: state.partial.draft,
							tool_calls: action.toolCalls,
						},
					],
					partial: {
						...state.partial,
						draft:
							action.text.length > 0
								? action.text
								: state.partial.draft,
						toolCalls: action.toolCalls,
					},
					pendingToolCalls: action.toolCalls,
					stagedToolFiles: [],
				};
			}

			return {
				...state,
				phase: 'complete',
				partial: {
					...state.partial,
					draft:
						action.text.length > 0
							? action.text
							: state.partial.draft,
				},
				stagedToolFiles: [],
			};
		case 'stream.paused':
			return {
				...state,
				phase: 'suspended',
				committedMessages: [...state.roundCheckpoint],
				suspendedBy:
					action.by === undefined
						? { kind: 'user-pause' }
						: { kind: 'foreman-pause', foremanNodeId: action.by },
				controlSeq: Math.max(state.controlSeq, action.seq ?? 0),
			};
		case 'stream.idle':
			return {
				...state,
				phase: 'suspended',
				committedMessages: [...state.roundCheckpoint],
				suspendedBy: {
					kind: 'stream-idle',
					idleMs: action.idleMs,
				},
			};
		case 'stream.dead-loop':
			return {
				...state,
				phase: 'suspended',
				committedMessages: [...state.roundCheckpoint],
				suspendedBy: {
					kind: 'dead-loop',
					channel: action.channel,
					reason: action.reason,
				},
			};
		case 'provider.failed':
			return {
				...state,
				phase: action.failure.recoverable ? 'suspended' : 'failed',
				committedMessages: [...state.roundCheckpoint],
				suspendedBy: action.failure.recoverable
					? {
							kind: 'provider-failure',
							failure: action.failure,
						}
					: undefined,
				failure: action.failure,
			};
		case 'tool.completed': {
			const pendingToolCalls = state.pendingToolCalls.slice(1);
			const staged =
				action.files === undefined
					? state.stagedToolFiles
					: [...state.stagedToolFiles, ...action.files];
			const toolMessages = [
				...state.committedMessages,
				{
					role: 'tool' as const,
					content: action.result,
					tool_call_id: action.call.id,
				},
			];
			const roundDone = pendingToolCalls.length === 0;
			const messages =
				roundDone && staged.length > 0
					? [
							...toolMessages,
							{
								role: 'user' as const,
								content: { text: '', files: staged },
							},
						]
					: toolMessages;

			return {
				...state,
				phase: roundDone ? 'prepare' : 'tools',
				committedMessages: messages,
				roundCheckpoint: roundDone ? messages : state.roundCheckpoint,
				iteration: roundDone ? state.iteration + 1 : state.iteration,
				transientAttempts: roundDone ? 0 : state.transientAttempts,
				partial: roundDone
					? { reasoning: '', draft: '' }
					: state.partial,
				pendingToolCalls,
				stagedToolFiles: roundDone ? [] : staged,
			};
		}
		case 'handover.applied':
			return {
				...state,
				phase: 'prepare',
				committedMessages: [...action.messages],
				roundCheckpoint: [...action.messages],
				iteration: state.iteration + 1,
				handovers: state.handovers + 1,
				transientAttempts: 0,
				partial: { reasoning: '', draft: '' },
				pendingToolCalls: [],
				stagedToolFiles: [],
			};
		case 'retry.scheduled':
			return {
				...state,
				phase: 'prepare',
				committedMessages: [...state.roundCheckpoint],
				transientAttempts: state.transientAttempts + 1,
				partial: { reasoning: '', draft: '' },
				pendingToolCalls: [],
				suspendedBy: undefined,
				failure: undefined,
			};
		case 'autokick.scheduled':
			return {
				...state,
				phase: 'prepare',
				committedMessages:
					action.kickUserMessage === undefined
						? [...state.roundCheckpoint]
						: [
								...state.roundCheckpoint,
								autokickKickUserTurn(action.kickUserMessage),
							],
				autokickAttempts: state.autokickAttempts + 1,
				autokickKickAttempts:
					action.kickUserMessage === undefined
						? state.autokickKickAttempts
						: state.autokickKickAttempts + 1,
				lastAutokickAt: action.atMs,
				transientAttempts: 0,
				partial: { reasoning: '', draft: '' },
				pendingToolCalls: [],
				suspendedBy: undefined,
				failure: undefined,
			};
		case 'steer.received': {
			const text = action.text?.trim() ?? '';
			const files = action.files ?? [];
			const content = files.length === 0 ? text : { text, files };
			const messages =
				text.length === 0
					? [...state.roundCheckpoint]
					: [
							...state.roundCheckpoint,
							{ role: 'user' as const, content },
						];

			return {
				...state,
				phase: 'prepare',
				committedMessages: messages,
				roundCheckpoint: messages,
				transientAttempts: 0,
				autokickAttempts: 0,
				autokickKickAttempts: 0,
				lastAutokickAt: undefined,
				partial: { reasoning: '', draft: '' },
				pendingToolCalls: [],
				suspendedBy: undefined,
				failure: undefined,
				controlSeq: Math.max(state.controlSeq, action.seq ?? 0),
			};
		}
		case 'answer.rejected': {
			const files = action.files ?? [];
			const content =
				files.length === 0 ? action.text : { text: action.text, files };
			const messages = [
				...state.roundCheckpoint,
				{ role: 'assistant' as const, content: action.answer },
				{ role: 'user' as const, content },
			];

			return {
				...state,
				phase: 'prepare',
				committedMessages: messages,
				roundCheckpoint: messages,
				iteration: state.iteration + 1,
				transientAttempts: 0,
				partial: { reasoning: '', draft: '' },
				pendingToolCalls: [],
				suspendedBy: undefined,
				failure: undefined,
				controlSeq: Math.max(state.controlSeq, action.seq),
			};
		}
		case 'round.completed':
			return { ...state, phase: 'complete' };
		case 'failure.fatal':
			return {
				...state,
				phase: 'failed',
				failure: action.failure,
			};
		case 'cancel.requested':
			return { ...state, phase: 'cancelled' };
		default:
			return assertNever(action);
	}
};
