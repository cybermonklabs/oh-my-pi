/**
 * A per-call execution deadline: the limit `BeforeToolCallResult.deadlineMs` sets on one tool
 * call. It counts only the call's own execution: the time before the call starts (its place in
 * the batch, the hook) and any wait the tool holds it over (a person deciding an approval) do not
 * count. When it passes, the call's signal aborts and its executor stops waiting, whether or not
 * the tool honors the signal.
 */

/** Largest setTimeout delay before 32-bit overflow (Node/Bun fire in ~1 ms past this). */
const MAX_TIMER_MS = 2_147_483_647;

/** Whether `value` is a usable deadline: a positive, finite number of milliseconds. */
export function isToolDeadlineMs(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The abort reason of a call whose deadline passed, and the error its one result reports. */
export class ToolDeadlineExceededError extends Error {
	readonly deadlineMs: number;

	constructor(deadlineMs: number) {
		super(
			`Tool call did not finish within its deadline of ${deadlineMs} ms. It was aborted, and any output it ` +
				"produces later is discarded. It may have done part of its work: check its effects before you run it again.",
		);
		this.name = "ToolDeadlineExceededError";
		this.deadlineMs = deadlineMs;
	}
}

export class ToolCallDeadline {
	readonly #ms: number;
	readonly #controller = new AbortController();
	#timer: Timer | undefined;
	/** Execution time left when the clock is stopped; undefined before `start`. */
	#remaining: number | undefined;
	/** When the running clock reaches zero. */
	#endsAt = 0;
	#holds = 0;

	constructor(ms: number) {
		this.#ms = ms;
	}

	/** Aborted, with a {@link ToolDeadlineExceededError} as its reason, when the deadline passes. */
	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	get expired(): boolean {
		return this.#controller.signal.aborted;
	}

	/** Start the clock: the call's execution begins now. */
	start(): void {
		if (this.#remaining !== undefined || this.expired) return;
		this.#remaining = this.#ms;
		if (this.#holds === 0) this.#run();
	}

	/**
	 * Stop the clock while the tool waits on something that is no part of its execution, such as a
	 * person deciding an approval. The returned function starts it again with the time that was
	 * left; calling it twice does nothing. Holds nest: the clock runs again when the last ends.
	 */
	hold(): () => void {
		if (this.expired) return () => {};
		if (this.#holds++ === 0 && this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
			this.#remaining = Math.max(0, this.#endsAt - Date.now());
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--this.#holds === 0 && this.#remaining !== undefined && !this.expired) this.#run();
		};
	}

	/**
	 * Settle with `work`, or reject with the {@link ToolDeadlineExceededError} when the deadline
	 * passes first. What `work` does after that is ignored, a rejection included. When `work`
	 * settles first the clock stops, so {@link expired} stays false for a call that finished.
	 */
	race<T>(work: Promise<T>): Promise<T> {
		const signal = this.signal;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const onExpired = (): void => reject(signal.reason);
		if (signal.aborted) onExpired();
		else signal.addEventListener("abort", onExpired, { once: true });
		const settle = (): void => {
			// A timer fires between microtasks, never inside one: once this runs, the deadline
			// either passed already or cannot pass any more.
			this.dispose();
			signal.removeEventListener("abort", onExpired);
		};
		work.then(
			value => {
				settle();
				resolve(value);
			},
			error => {
				settle();
				reject(error);
			},
		);
		return promise;
	}

	/** Stop the clock for good: the call is over. */
	dispose(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#remaining = undefined;
	}

	#run(): void {
		const remaining = this.#remaining ?? this.#ms;
		this.#endsAt = Date.now() + remaining;
		const tick = (): void => {
			const left = this.#endsAt - Date.now();
			if (left > 0) {
				this.#timer = setTimeout(tick, Math.min(left, MAX_TIMER_MS));
				return;
			}
			this.#timer = undefined;
			this.#controller.abort(new ToolDeadlineExceededError(this.#ms));
		};
		this.#timer = setTimeout(tick, Math.min(remaining, MAX_TIMER_MS));
	}
}
