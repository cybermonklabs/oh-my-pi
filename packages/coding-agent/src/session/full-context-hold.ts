/**
 * The hold on automatic turns after a session's context is too long for its model and every compaction method
 * failed as well. One such turn changes nothing: the next automatic turn starts as before. From the second one in a
 * row, automatic turns (goal continuations, loop iterations, queued messages and wakes) wait: 5 s, doubled at each
 * further one, up to 10 minutes. A person's message, a new compaction, another model or window, a move in the tree
 * or a smaller context ends the wait at once; the timer ends it otherwise. A turn that ends in any other way clears
 * the count.
 */

/** The first wait, at the second dead end in a row. */
export const FULL_CONTEXT_HOLD_FIRST_MS = 5_000;
/** No wait is longer. */
export const FULL_CONTEXT_HOLD_MAX_MS = 10 * 60_000;

/** What the session looked like at the dead end; a change in any of it can help. A move in the tree is its own event. */
export interface FullContextState {
	/** Provider and id of the model the turn failed on. */
	model: string;
	contextWindow: number;
	/** Id of the latest compaction entry on the branch, if any. */
	compactionId: string | undefined;
	/**
	 * Messages in the live context. Fewer means something left it (a drop, a shake); more only means messages came,
	 * which makes a full context fuller. A token estimate is not used: its anchor can move without any change.
	 */
	messages: number;
}

/** Why a hold ended. After "person", "session" (the conversation was cleared or replaced) and "dispose" nothing waits. */
export type FullContextHoldEnd =
	| "timer"
	| "person"
	| "compaction"
	| "model"
	| "tree"
	| "context"
	| "session"
	| "dispose";

export interface FullContextDeadEnd {
	/** Dead ends in a row, this one included. */
	count: number;
	/** The wait this dead end starts; undefined for the first, which keeps today's behaviour. */
	waitMs: number | undefined;
	/** True when this dead end starts a hold where none stood since the last change. */
	firstHold: boolean;
}

/** Why the state now differs from the one at the dead end, or undefined. */
export function fullContextChange(before: FullContextState, now: FullContextState): FullContextHoldEnd | undefined {
	if (now.model !== before.model || now.contextWindow !== before.contextWindow) return "model";
	if (now.compactionId !== before.compactionId) return "compaction";
	if (now.messages < before.messages) return "context";
	return undefined;
}

/** "5 seconds", "2 minutes 40 seconds", "10 minutes". */
export function formatHoldWait(ms: number): string {
	const seconds = Math.max(1, Math.round(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	const rest = seconds % 60;
	const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
	if (minutes === 0) return part(rest, "second");
	return rest === 0 ? part(minutes, "minute") : `${part(minutes, "minute")} ${part(rest, "second")}`;
}

export class FullContextHold {
	#count = 0;
	#state: FullContextState | undefined;
	#timer: NodeJS.Timeout | undefined;
	#until: number | undefined;
	/** A notice was shown for this streak; later holds of the streak show none. */
	#noticed = false;
	readonly #onEnd: (reason: FullContextHoldEnd) => void;
	readonly #now: () => number;

	constructor(options: { onEnd: (reason: FullContextHoldEnd) => void; now?: () => number }) {
		this.#onEnd = options.onEnd;
		this.#now = options.now ?? Date.now;
	}

	/** Whether automatic turns wait now. */
	get active(): boolean {
		return this.#timer !== undefined;
	}

	/** Milliseconds left of the wait; 0 when none stands. */
	get remainingMs(): number {
		return this.#until === undefined ? 0 : Math.max(0, this.#until - this.#now());
	}

	/** Dead ends in a row. */
	get count(): number {
		return this.#count;
	}

	/** The wait the next dead end would start. */
	static waitFor(count: number): number | undefined {
		if (count < 2) return undefined;
		return Math.min(FULL_CONTEXT_HOLD_MAX_MS, FULL_CONTEXT_HOLD_FIRST_MS * 2 ** (count - 2));
	}

	/** A turn failed for a full context with every compaction method failed. */
	recordDeadEnd(state: FullContextState): FullContextDeadEnd {
		this.#count++;
		this.#state = state;
		const waitMs = FullContextHold.waitFor(this.#count);
		if (waitMs === undefined) return { count: this.#count, waitMs, firstHold: false };
		this.#clearTimer();
		this.#until = this.#now() + waitMs;
		this.#timer = setTimeout(() => this.#end("timer"), waitMs);
		const firstHold = !this.#noticed;
		this.#noticed = true;
		return { count: this.#count, waitMs, firstHold };
	}

	/** A turn ended in another way: the streak is over. A standing wait ends too. */
	recordOtherEnd(): void {
		this.#count = 0;
		this.#noticed = false;
		this.#state = undefined;
		if (this.active) this.#end("context");
	}

	/** Something happened that can help: the streak starts again, and a standing wait ends at once. */
	release(reason: FullContextHoldEnd): void {
		this.#count = 0;
		this.#noticed = false;
		this.#state = undefined;
		if (this.active) this.#end(reason);
	}

	/** Ends a standing wait when `now` differs from the state at the dead end in a way that can help. */
	check(now: FullContextState): FullContextHoldEnd | undefined {
		if (!this.#state) return undefined;
		const change = fullContextChange(this.#state, now);
		if (change) this.release(change);
		return change;
	}

	#clearTimer(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#until = undefined;
	}

	#end(reason: FullContextHoldEnd): void {
		this.#clearTimer();
		this.#onEnd(reason);
	}
}
