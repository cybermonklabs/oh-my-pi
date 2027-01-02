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

/** A reservation that waited for a slot of {@link PgLaneGate} until its deadline, and left the queue holding none. */
export class PgLaneWaitTimeout extends Error {
	readonly lane: PgLane;

	constructor(lane: PgLane) {
		super(`No connection of the PostgreSQL pool came free for a ${lane} transaction before its deadline`);
		this.name = "PgLaneWaitTimeout";
		this.lane = lane;
	}
}

/** The longest delay a timer keeps (2^31 - 1 ms, about 24.8 days); a longer or infinite one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** A reservation waiting for a slot: its deadline, when it has one a timer can keep. */
interface Waiter {
	readonly lane: PgLane;
	readonly deadline: number | undefined;
	readonly ready: PromiseWithResolvers<void>;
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
	readonly #waiting: Record<PgLane, Waiter[]> = { interactive: [], bulk: [] };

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
	 * with its error. With `deadline` (a `performance.now()` time), a
	 * reservation still waiting for a slot then leaves the queue and fails
	 * with {@link PgLaneWaitTimeout}, also when a slot comes back after the
	 * deadline but before its timer ran; one that got its slot is not bounded
	 * further. Without `deadline`, or with one that is not finite or is more
	 * than {@link MAX_TIMER_MS} away, it waits as long as the queue does.
	 */
	async reserve<Result>(
		lane: PgLane,
		reserving: () => Promise<PgLaneConnection<Result>>,
		deadline?: number,
	): Promise<PgLaneConnection<Result>> {
		await this.#enter(lane, deadline);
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

	#enter(lane: PgLane, deadline: number | undefined): Promise<void> {
		if (this.#held < this.slots) {
			this.#held++;
			return Promise.resolve();
		}
		const ms = deadline === undefined ? Number.POSITIVE_INFINITY : deadline - performance.now();
		// A timer set past MAX_TIMER_MS, or to an infinite time, fires at once: such a deadline is no bound.
		const bounded = ms <= MAX_TIMER_MS;
		const waiter: Waiter = { lane, deadline: bounded ? deadline : undefined, ready: Promise.withResolvers<void>() };
		this.#waiting[lane].push(waiter);
		if (!bounded) return waiter.ready.promise;
		const timer = setTimeout(() => this.#expire(waiter), Math.max(0, ms));
		return waiter.ready.promise.finally(() => clearTimeout(timer));
	}

	/** Fail `waiter` with {@link PgLaneWaitTimeout} unless it has left the queue (handed its slot, or failed with it). */
	#expire(waiter: Waiter): void {
		const queue = this.#waiting[waiter.lane];
		const at = queue.indexOf(waiter);
		if (at < 0) return;
		queue.splice(at, 1);
		waiter.ready.reject(new PgLaneWaitTimeout(waiter.lane));
	}

	/**
	 * Hand the slot to the next waiting reservation (see the module's comment), or free it. A waiter whose deadline
	 * has passed (its timer has not run yet: the event loop was busy) fails instead, and the slot goes on to the next.
	 */
	#leave(): void {
		for (;;) {
			const { interactive, bulk } = this.#waiting;
			const fromInteractive = interactive.length > 0 && (bulk.length === 0 || this.#streak < PG_INTERACTIVE_STREAK);
			const next = fromInteractive ? interactive[0] : bulk[0];
			if (next === undefined) {
				this.#held--;
				return;
			}
			if (next.deadline !== undefined && performance.now() >= next.deadline) {
				this.#expire(next);
				continue;
			}
			if (fromInteractive) {
				// Only grants made while a bulk transaction waits count toward the streak.
				this.#streak = bulk.length === 0 ? 0 : this.#streak + 1;
				interactive.shift();
			} else {
				this.#streak = 0;
				bulk.shift();
			}
			next.ready.resolve();
			return;
		}
	}

	/** Fail every waiting reservation with `err`; none of them holds a slot. */
	#failWaiting(err: unknown): void {
		for (const lane of ["interactive", "bulk"] as const) {
			for (const waiter of this.#waiting[lane].splice(0)) waiter.ready.reject(err);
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
