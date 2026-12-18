/**
 * A controlled clock for `answerCdp` (`setProbeClockForTest`), so a test can pass its answer window and doubling
 * waits without waiting them out. Time moves only when `driveProbeClock` moves it: to the next timer, and only
 * once every probe sent so far has reached the server that counts it, and every answer the server sent has been
 * read, so no probe is given up on before its request arrived or its answer was taken in.
 */
import type { ProbeClock } from "../../src/tools/browser/attach";

/** Counts the requests a test server received and the answers still in flight, and wakes a waiter on each change. */
export class RequestCounter {
	count = 0;
	/** Answers sent and not yet read by the prober (it closes the connection once it has read one). */
	inflight = 0;
	#changed = Promise.withResolvers<void>();

	hit(): void {
		this.count++;
		this.#wake();
	}

	/** An answer went out; the returned function marks it read. */
	answering(): () => void {
		this.inflight++;
		let read = false;
		return () => {
			if (read) return;
			read = true;
			this.inflight--;
			this.#wake();
		};
	}

	changed(): Promise<void> {
		return this.#changed.promise;
	}

	#wake(): void {
		this.#changed.resolve();
		this.#changed = Promise.withResolvers<void>();
	}
}

/**
 * A loopback HTTP server on raw TCP that answers each request `lateMs` after it arrived, on `clock`, with `body` as
 * JSON (see {@link plannedLoopbackServer}).
 */
export function lateLoopbackServer(
	clock: ManualProbeClock,
	requests: RequestCounter,
	lateMs: number,
	body: unknown,
): { port: number; stop(): void } {
	return plannedLoopbackServer(clock, requests, () => ({ lateMs, status: 200, body }));
}

/**
 * A loopback HTTP server on raw TCP that answers its `n`th request (from 1) as `plan(n)` says: `lateMs` after it
 * arrived, on `clock`, with `status` and `body` as JSON; `null` never answers it. A request whose prober ended the
 * connection first gets no answer. Raw TCP so the server sees the prober end the connection (its half-close, or a
 * full close), which is when an answer counts as read.
 */
export function plannedLoopbackServer(
	clock: ManualProbeClock,
	requests: RequestCounter,
	plan: (n: number) => { lateMs: number; status: number; body?: unknown } | null,
): { port: number; stop(): void } {
	const responseOf = (status: number, body: unknown) => {
		const json = JSON.stringify(body ?? {});
		return `HTTP/1.1 ${status} X\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`;
	};
	let arrivals = 0;
	const listener = Bun.listen<{ closed: boolean; asked: boolean; read?: () => void }>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open: socket => {
				socket.data = { closed: false, asked: false };
			},
			data: socket => {
				if (socket.data.asked || socket.data.closed) return;
				socket.data.asked = true;
				const answer = plan(++arrivals);
				requests.hit();
				if (!answer) return;
				clock.at(clock.now() + answer.lateMs, () => {
					if (socket.data.closed) return;
					socket.data.read = requests.answering();
					socket.write(responseOf(answer.status, answer.body));
				});
			},
			// The prober half-closes once it has read an answer, or when it gives the probe up.
			end: socket => {
				socket.data.closed = true;
				socket.data.read?.();
				socket.end();
			},
			close: socket => {
				socket.data.closed = true;
				socket.data.read?.();
			},
			error() {},
		},
	});
	return { port: listener.port, stop: () => listener.stop(true) };
}

/**
 * A Unix socket listener at `socketPath` that counts each connection into `requests`: a stand-in in another process
 * reports a request so. A Unix socket, not a loopback port, so it can never take the port a test relay is to bind.
 */
export function countConnections(requests: RequestCounter, socketPath: string): { stop(): void } {
	const listener = Bun.listen({
		unix: socketPath,
		socket: {
			open: () => requests.hit(),
			data() {},
			error() {},
			close() {},
		},
	});
	return { stop: () => listener.stop(true) };
}

export class ManualProbeClock implements ProbeClock {
	#now = 0;
	#nextId = 1;
	readonly #timers = new Map<number, { at: number; callback: () => void }>();
	#changed = Promise.withResolvers<void>();
	/** Timers ever set: `answerCdp` sets one per probe it sends. */
	scheduled = 0;

	now(): number {
		return this.#now;
	}

	setTimeout(callback: () => void, ms: number): unknown {
		const id = this.#nextId++;
		this.#timers.set(id, { at: this.#now + Math.max(0, ms), callback });
		this.scheduled++;
		this.#wake();
		return id;
	}

	clearTimeout(handle: unknown): void {
		if (typeof handle === "number" && this.#timers.delete(handle)) this.#wake();
	}

	/**
	 * Runs `callback` when the clock reaches `ms`, for a test server that answers late on this clock. Not counted in
	 * {@link scheduled}, which counts only the probes sent.
	 */
	at(ms: number, callback: () => void): void {
		this.#timers.set(this.#nextId++, { at: ms, callback });
		this.#wake();
	}

	get pending(): number {
		return this.#timers.size;
	}

	changed(): Promise<void> {
		return this.#changed.promise;
	}

	/** Moves time to the earliest timer and runs every timer due then. */
	advanceToNextTimer(): void {
		this.#advanceTo(Math.min(...[...this.#timers.values()].map(timer => timer.at)));
	}

	/** Moves time `ms` forward at once, as a process that was not running for that long, and runs every timer due. */
	stall(ms: number): void {
		this.#advanceTo(this.#now + ms);
	}

	#advanceTo(at: number): void {
		this.#now = at;
		for (const [id, timer] of this.#timers) {
			if (timer.at > at) continue;
			this.#timers.delete(id);
			timer.callback();
		}
		this.#wake();
	}

	#wake(): void {
		this.#changed.resolve();
		this.#changed = Promise.withResolvers<void>();
	}
}

/**
 * Settles `work` while moving `clock` from timer to timer. Time moves only when a timer is pending, `requests` has
 * seen at least one request per probe sent, and no answer is in flight; otherwise this waits for a request, an
 * answer read, a timer change, or `work`. A probe to a closed port never reaches `requests`, so time stays put
 * while it is refused, as on wall time.
 */
export async function driveProbeClock<T>(
	clock: ManualProbeClock,
	requests: RequestCounter,
	work: Promise<T>,
): Promise<T> {
	let done = false;
	const finished = work.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	while (!done) {
		if (clock.pending > 0 && requests.count >= clock.scheduled && requests.inflight === 0) {
			clock.advanceToNextTimer();
			// Let the timers' callbacks and any I/O they start run, then look again: an advance can leave the driver
			// free to move on with no later event to wake it.
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			continue;
		}
		await Promise.race([finished, requests.changed(), clock.changed()]);
	}
	return work;
}
