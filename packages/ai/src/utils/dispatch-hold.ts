import { raceWithSignal } from "./abort";

/**
 * How often a hold is asked before its answer counts as open. A hook that only ever answers with a pending promise
 * looks closed each time it is asked, and must not hold a request for good.
 */
const MAX_HOLD_ASKS = 8;

/**
 * Waits until `hold` (a `StreamOptions.beforeDispatch`) lets a request through, then runs `send` in the same step. The
 * hold is asked again after each wait, so a gate that closes once more while the request is on its way out holds it
 * once more. `send` must put the request on the wire before it awaits anything.
 *
 * `signal` ends the wait with its reason. The hold itself keeps running, because other requests may share it.
 */
export async function dispatchWhenOpen<T>(
	hold: (() => void | Promise<void>) | undefined,
	signal: AbortSignal | null | undefined,
	send: () => T | PromiseLike<T>,
): Promise<T> {
	for (let asks = 0; asks < MAX_HOLD_ASKS; asks++) {
		signal?.throwIfAborted();
		const held = hold?.();
		if (!held || Bun.peek.status(held) === "fulfilled") break;
		await raceWithSignal(held, signal ?? undefined);
	}
	signal?.throwIfAborted();
	return send();
}

/**
 * Runs `prepare` until `hold` lets a request go right after it, and returns what the last run made. For something a
 * request carries that goes stale, an attestation or a token: a wait at the hold makes it anew.
 */
export async function preparedWhenOpen<T>(
	hold: (() => void | Promise<void>) | undefined,
	signal: AbortSignal | null | undefined,
	prepare: () => Promise<T>,
): Promise<T> {
	for (let asks = 1; ; asks++) {
		const prepared = await prepare();
		signal?.throwIfAborted();
		const held = asks < MAX_HOLD_ASKS ? hold?.() : undefined;
		if (!held || Bun.peek.status(held) === "fulfilled") return prepared;
		await raceWithSignal(held, signal ?? undefined);
	}
}
