import { expect, vi } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/** When the cache warmer refreshes an entry that lives 11 seconds: ten seconds before it expires. */
export const WARMER_REFRESH_DELAY_MS = 1_000;

/** The refresh timer of one session's cache warmer, held until the test fires it. Dispose restores the platform's timers. */
export interface HeldWarmerTimer extends Disposable {
	/** Runs the one refresh timer left armed. */
	fire(): void;
}

/**
 * Keeps the refresh timer of an 11-second cache entry off the platform clock until the test fires it. The session arms
 * that timer as it starts warming a request and arms it again when the request is sent; a whole session runs on other
 * platform timers, which fake timers would stop, so only the timers armed inside those two calls are held.
 */
export function holdWarmerTimer(session: AgentSession): HeldWarmerTimer {
	const platformSetTimeout = globalThis.setTimeout;
	const platformClearTimeout = globalThis.clearTimeout;
	const armed = new Map<object, () => void>();
	let arming = false;
	// Typed as the platform's overloads; a held timer only needs the `unref` the warmer calls.
	const setTimeoutHeld = ((handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		if (!arming) return platformSetTimeout(handler, delay, ...args);
		expect(delay).toBe(WARMER_REFRESH_DELAY_MS);
		const handle = { unref: () => handle };
		armed.set(handle, () => handler(...args));
		return handle;
	}) as typeof setTimeout;
	const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(setTimeoutHeld);
	const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(handle => {
		if (typeof handle === "object" && armed.delete(handle)) return;
		platformClearTimeout(handle as number | Timer | undefined);
	});
	const arm = (call: () => void): void => {
		arming = true;
		try {
			call();
		} finally {
			arming = false;
		}
	};
	const startCacheWarming = session.startCacheWarming.bind(session);
	const startSpy = vi
		.spyOn(session, "startCacheWarming")
		.mockImplementation((model, context, options) => arm(() => startCacheWarming(model, context, options)));
	const markPromptCacheDispatched = session.markPromptCacheDispatched.bind(session);
	const dispatchedSpy = vi
		.spyOn(session, "markPromptCacheDispatched")
		.mockImplementation((context, sentAt) => arm(() => markPromptCacheDispatched(context, sentAt)));
	return {
		fire() {
			expect(armed.size).toBe(1);
			for (const [handle, run] of armed) {
				armed.delete(handle);
				run();
			}
		},
		[Symbol.dispose]() {
			for (const spy of [setTimeoutSpy, clearTimeoutSpy, startSpy, dispatchedSpy]) spy.mockRestore();
		},
	};
}
