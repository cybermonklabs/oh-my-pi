/**
 * The order in which the SQL session store's PostgreSQL transactions get a
 * connection of the client's pool.
 *
 * On PostgreSQL the store runs every transaction on a connection that the
 * client's `reserve()` gives it, and `Bun.SQL` hands those out first come,
 * first served. The CLI's pool has two connections, which every session of
 * the process shares, inline subagents included. So a read that a person or
 * an agent waits for (an `exists`, the read of a session that opens) waited
 * for every transcript write queued before it; with a busy event loop and a
 * remote server each of those holds its connection for seconds, and a new
 * subagent's session took 5 to 73 minutes to open.
 *
 * A {@link PgLaneGate} sits in front of the pool. It lets as many
 * transactions reserve as the pool has connections, and queues the others in
 * two lanes: `interactive` (reads, start-up, the lease's claim, heartbeat and
 * release, and the writes that create a session) and `bulk` (every other
 * write). A connection that comes free goes to the oldest interactive
 * transaction, so one waits for the transactions that hold a connection and
 * the interactive ones queued before it, not for the bulk queue. While bulk
 * transactions wait, it goes to the oldest bulk one after
 * {@link PG_INTERACTIVE_STREAK} interactive ones in a row, so a stream of
 * reads cannot stop the transcript writes. The gate opens no connection of
 * its own: a pool larger than the client's would spend the server's
 * connection limit, which every pod of a login shares.
 *
 * When the server cannot be reached, the gate fails as the pool does: a
 * reservation that fails while no reservation holds a connection fails every
 * waiting one with the same error, as `Bun.SQL` fails its queue once it has
 * no connection left, instead of letting them try one slot at a time.
 *
 * This module imports nothing from the store.
 */

/** The lane of a PostgreSQL transaction of the store (see {@link PgLaneGate}). */
export type PgLane = "interactive" | "bulk";

/**
 * How many waiting interactive transactions in a row get a connection before
 * a waiting bulk one does. An interactive transaction then waits for at most
 * one bulk transaction to commit after this many of its lane, and a bulk one
 * is never stopped by reads alone.
 */
export const PG_INTERACTIVE_STREAK = 4;

/** A reserved server connection, as `Bun.SQL`'s `reserve()` gives it. */
export interface PgLaneConnection<Result> {
	unsafe(query: string, values?: unknown[]): Promise<Result>;
	release(): void | Promise<void>;
	close(): Promise<void>;
}

/** A client whose `options.max` says how many connections its pool holds, as `Bun.SQL`'s and `PostgresStoreClient`'s do. */
export interface PgLaneClient {
	options: { [key: string]: unknown };
}

/**
 * Hands out at most {@link slots} reservations at a time, the waiting ones in
 * lane order (see the module's comment).
 */
export class PgLaneGate {
	readonly slots: number;
	#held = 0;
	/** Reservations that hold a connection: `reserving` gave one, and it is not given back yet. */
	#live = 0;
	#streak = 0;
	readonly #waiting: Record<PgLane, Array<PromiseWithResolvers<void>>> = { interactive: [], bulk: [] };

	constructor(slots: number) {
		if (!Number.isSafeInteger(slots) || slots < 1) throw new RangeError(`PgLaneGate: ${slots} slots`);
		this.slots = slots;
	}

	/** Reservations handed out and not given back. */
	get held(): number {
		return this.#held;
	}

	/** Reservations of `lane` that wait for a slot. */
	waiting(lane: PgLane): number {
		return this.#waiting[lane].length;
	}

	/**
	 * A connection from `reserving`, once a slot is free for `lane`. The slot
	 * goes back once the connection's `release()` or `close()` settles,
	 * whichever is first, or when `reserving` fails; a failure while no
	 * reservation holds a connection also fails every waiting reservation
	 * with its error.
	 */
	async reserve<Result>(
		lane: PgLane,
		reserving: () => Promise<PgLaneConnection<Result>>,
	): Promise<PgLaneConnection<Result>> {
		await this.#enter(lane);
		let connection: PgLaneConnection<Result>;
		try {
			connection = await reserving();
		} catch (err) {
			if (this.#live === 0) this.#failWaiting(err);
			this.#leave();
			throw err;
		}
		this.#live++;
		let given = false;
		const giveBack = () => {
			if (given) return;
			given = true;
			this.#live--;
			this.#leave();
		};
		return {
			unsafe: (query, values) => connection.unsafe(query, values),
			async release() {
				try {
					await connection.release();
				} finally {
					giveBack();
				}
			},
			async close() {
				try {
					await connection.close();
				} finally {
					giveBack();
				}
			},
		};
	}

	#enter(lane: PgLane): Promise<void> {
		if (this.#held < this.slots) {
			this.#held++;
			return Promise.resolve();
		}
		const waiter = Promise.withResolvers<void>();
		this.#waiting[lane].push(waiter);
		return waiter.promise;
	}

	/** Hand the slot to the next waiting reservation (see the module's comment), or free it. */
	#leave(): void {
		const { interactive, bulk } = this.#waiting;
		if (interactive.length > 0 && (bulk.length === 0 || this.#streak < PG_INTERACTIVE_STREAK)) {
			// Only grants made while a bulk transaction waits count toward the streak.
			this.#streak = bulk.length === 0 ? 0 : this.#streak + 1;
			interactive.shift()?.resolve();
			return;
		}
		const next = bulk.shift();
		if (next === undefined) {
			this.#held--;
			return;
		}
		this.#streak = 0;
		next.resolve();
	}

	/** Fail every waiting reservation with `err`; none of them holds a slot. */
	#failWaiting(err: unknown): void {
		for (const lane of ["interactive", "bulk"] as const) {
			for (const waiter of this.#waiting[lane].splice(0)) waiter.reject(err);
		}
		this.#streak = 0;
	}
}

const gates = new WeakMap<PgLaneClient, PgLaneGate | null>();

/**
 * The gate of `client`'s pool, which every store on `client` shares; none
 * when `client` does not say how many connections its pool holds.
 */
export function pgLaneGate(client: PgLaneClient): PgLaneGate | undefined {
	let gate = gates.get(client);
	if (gate === undefined) {
		const max = client.options.max;
		gate = typeof max === "number" && Number.isSafeInteger(max) && max >= 1 ? new PgLaneGate(max) : null;
		gates.set(client, gate);
	}
	return gate ?? undefined;
}
