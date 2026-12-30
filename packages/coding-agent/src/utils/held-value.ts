/**
 * A process-wide value that top-level sessions publish for callers that name no session, such as the skill list
 * `skill://` completion reads and the rules `rule://` falls back to.
 *
 * Each session that publishes the value holds it until it releases its hold. A direct write, which names no session,
 * is held by the process until the next direct write replaces it. The newest hold's value is the one callers see: a
 * publish or a republish makes the session's hold the newest. Releasing the newest hold hands the value back to the
 * newest hold that remains, which is another live session's or the latest direct write; releasing any other hold
 * changes nothing callers see, so a session that ends never takes the value from one that published after it.
 */
export class HeldValue<T> {
	/** Holds, oldest first. Exactly one has no holder: the latest direct write, or the initial value. */
	#holds: { holder: object | undefined; value: T }[];
	/** Holders that released their hold; a later publish from one is ignored. */
	#released = new WeakSet<object>();

	constructor(initial: T) {
		this.#holds = [{ holder: undefined, value: initial }];
	}

	/** The value callers see: the newest hold's. */
	get value(): T {
		return this.#holds[this.#holds.length - 1].value;
	}

	/**
	 * Publishes `value` as `holder`'s hold, or as a direct write when `holder` is undefined, and makes that hold the
	 * newest. Returns false, and publishes nothing, for a holder that already released its hold.
	 */
	publish(value: T, holder?: object): boolean {
		if (holder !== undefined && this.#released.has(holder)) return false;
		this.#remove(holder);
		this.#holds.push({ holder, value });
		return true;
	}

	/**
	 * Replaces the value `holder` holds, where it stands: callers see it only while that hold is already the newest.
	 * Returns whether the value callers see changed.
	 */
	update(value: T, holder: object): boolean {
		const hold = this.#holds.find(entry => entry.holder === holder);
		if (!hold) return false;
		const before = this.value;
		hold.value = value;
		return this.value !== before;
	}

	/** Ends `holder`'s hold for good. Returns whether the value callers see changed. */
	release(holder: object): boolean {
		this.#released.add(holder);
		const before = this.value;
		this.#remove(holder);
		return this.value !== before;
	}

	/** Whether a hold that remains, a direct write's included, holds `value`. */
	holds(value: T): boolean {
		return this.#holds.some(entry => entry.value === value);
	}

	/** Drops every hold and makes `initial` the value. Test-only. */
	resetForTests(initial: T): void {
		this.#holds = [{ holder: undefined, value: initial }];
		this.#released = new WeakSet();
	}

	#remove(holder: object | undefined): void {
		const index = this.#holds.findIndex(entry => entry.holder === holder);
		if (index !== -1) this.#holds.splice(index, 1);
	}
}
