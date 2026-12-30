import type { ToolSession } from "../tools";
import type { AsyncJobManagerApi } from "./job-manager";

/** Foreground window shared by bash commands and eval cells. */
export const FOREGROUND_WINDOW_MS = 60_000;

/**
 * How long a tool foreground-waits before backgrounding. Bounded by the call's
 * own timeout minus a small buffer so a promoted command retains time to run. `0` means background immediately.
 */
export function resolveAutoBackgroundWaitMs(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined) return FOREGROUND_WINDOW_MS;
	const timeoutBufferMs = 1_000;
	return Math.max(0, Math.min(FOREGROUND_WINDOW_MS, timeoutMs - timeoutBufferMs));
}

/** Keep promotion requests separate for sessions that share a job manager. */
export class ToolCallBackgrounder {
	static readonly #sessions = new WeakMap<ToolSession, ToolCallBackgrounder>();
	readonly #calls = new Map<string, { sessionId: string; request: () => string | undefined }>();

	static get(session: ToolSession): ToolCallBackgrounder | undefined {
		return this.#sessions.get(session);
	}

	constructor(private readonly session: ToolSession) {
		ToolCallBackgrounder.#sessions.set(session, this);
	}

	register(
		sessionId: string | undefined,
		toolCallId: string,
		request: () => string | undefined,
	): (() => void) | undefined {
		if (sessionId === undefined || this.session.getSessionId?.() !== sessionId) return;
		if (this.#calls.get(toolCallId)?.sessionId === sessionId) return;
		const call = { sessionId, request };
		this.#calls.set(toolCallId, call);
		return () => {
			if (this.#calls.get(toolCallId) === call) this.#calls.delete(toolCallId);
		};
	}

	backgroundToolCall(sessionId: string, toolCallId: string): string | undefined {
		const call = this.#calls.get(toolCallId);
		if (call?.sessionId !== sessionId || this.session.getSessionId?.() !== sessionId) return;
		return call.request();
	}
}

export interface JobCompletion<C> {
	readonly settled: boolean;
	readonly promise: Promise<C>;
	resolve(result: C): void;
}

export function createJobCompletion<C>(): JobCompletion<C> {
	const { promise, resolve } = Promise.withResolvers<C>();
	let settled = false;
	return {
		promise,
		get settled() {
			return settled;
		},
		resolve(result) {
			settled = true;
			resolve(result);
		},
	};
}

interface ToolCallPromotion {
	backgrounder: ToolCallBackgrounder;
	sessionId: string | undefined;
	toolCallId: string;
	manager: AsyncJobManagerApi;
	jobId: string;
	canPromote(): boolean;
	onBackground(): void;
}

/** Non-settled outcomes of {@link raceJobSettlement}. */
export type JobWaitInterrupt =
	| { kind: "elapsed" }
	| { kind: "immediate" }
	| { kind: "steer" }
	| { kind: "aborted" }
	| { kind: "promoted" };

/**
 * Wait for the job's result, cancellation, steering, the native threshold, or an explicit promotion.
 * "elapsed" = nonzero window spent, "immediate" = zero window. `thresholdMs` undefined: no threshold.
 */
export async function raceJobSettlement<C>(
	completion: Promise<C>,
	thresholdMs: number | undefined,
	signal?: AbortSignal,
	steeringSignal?: AbortSignal,
	promotion?: ToolCallPromotion,
): Promise<C | JobWaitInterrupt> {
	if (signal?.aborted) {
		return { kind: "aborted" };
	}
	if (steeringSignal?.aborted) {
		return { kind: "steer" };
	}

	if (thresholdMs === 0) return { kind: "immediate" };

	const { promise, resolve, reject } = Promise.withResolvers<C | JobWaitInterrupt>();
	let waiting = true;
	const settle = (result: C | JobWaitInterrupt): void => {
		if (!waiting) return;
		waiting = false;
		resolve(result);
	};
	void completion.then(settle, error => {
		if (!waiting) return;
		waiting = false;
		reject(error);
	});
	// Preserve the order in which native completion and interrupts reached the promise race.
	const queueInterrupt = (result: JobWaitInterrupt): void => {
		queueMicrotask(() => settle(result));
	};
	const thresholdTimer =
		thresholdMs === undefined ? undefined : setTimeout(() => queueInterrupt({ kind: "elapsed" }), thresholdMs);
	const onAbort = () => queueInterrupt({ kind: "aborted" });
	const onSteer = () => queueInterrupt({ kind: "steer" });
	signal?.addEventListener("abort", onAbort, { once: true });
	steeringSignal?.addEventListener("abort", onSteer, { once: true });
	const unregister = promotion?.backgrounder.register(promotion.sessionId, promotion.toolCallId, () => {
		if (!waiting || signal?.aborted || steeringSignal?.aborted || !promotion.canPromote()) return;
		const { manager, jobId } = promotion;
		// Publishing a job can call observers synchronously. Reserve the result before notifying them.
		waiting = false;
		let accepted = false;
		try {
			accepted = manager.backgroundJob(jobId, { onlyIfRunningInForeground: true });
			if (!accepted) return;
			promotion.onBackground();
			resolve({ kind: "promoted" });
			return jobId;
		} finally {
			if (!accepted) waiting = true;
		}
	});
	try {
		return await promise;
	} finally {
		unregister?.();
		clearTimeout(thresholdTimer);
		signal?.removeEventListener("abort", onAbort);
		steeringSignal?.removeEventListener("abort", onSteer);
	}
}
