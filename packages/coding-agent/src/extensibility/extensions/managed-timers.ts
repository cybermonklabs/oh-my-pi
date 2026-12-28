/**
 * Managed timers for extensions.
 *
 * Extensions scheduling their own background work through raw `setInterval` /
 * `setTimeout` used to be able to take down the whole session: a throw inside
 * the callback runs on a fresh stack outside the handler-dispatch try/catch,
 * surfaces as a process-level `uncaughtException`, and the global postmortem
 * handler treats that as fatal (issue #5664).
 *
 * {@link ManagedTimers} backs the sanctioned `ctx.setInterval` /
 * `ctx.setTimeout` helpers. Each callback runs inside the same isolation the
 * runner already applies to handler dispatch — a synchronous throw or a
 * rejected promise is reported through `onError` and swallowed — and every
 * outstanding handle is `unref`'d (never keeps the process alive) and cleared
 * on session teardown via {@link clearAll}.
 *
 * While it holds a timer or a callback whose promise has not settled, the
 * registry is part of its thread's actor work (`session/actor-work`) on its
 * own, apart from the session it serves: a callback can outlive that
 * session's teardown.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { type ActorWorkReading, type ActorWorkSource, earlierWake, joinActorWork } from "../../session/actor-work";

/** Callback invoked when a managed timer's callback throws or rejects. */
export type ManagedTimerErrorHandler = (event: string, error: string, stack?: string) => void;

export class ManagedTimers implements ActorWorkSource {
	readonly #timers = new Map<Timer, number>();
	/** Callbacks that returned a promise which has not settled yet. */
	#running = 0;
	#leaveActor: (() => void) | undefined;

	constructor(private readonly onError: ManagedTimerErrorHandler) {}

	/** The earliest deadline of an outstanding timer as an ISO 8601 timestamp, or null when none is set. */
	get earliestWakeup(): string | null {
		const { wakeAt } = this.actorWork();
		return wakeAt === undefined ? null : new Date(wakeAt).toISOString();
	}

	/** Busy while a callback runs; the earliest outstanding deadline, an interval's next tick included. */
	actorWork(): ActorWorkReading {
		let wakeAt: number | undefined;
		for (const deadline of this.#timers.values()) wakeAt = earlierWake(wakeAt, deadline);
		return { busy: this.#running > 0, backgroundJobs: 0, wakeAt };
	}

	/** Schedule a repeating callback whose throws are contained. */
	setInterval(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): Timer {
		const delay = this.#effectiveDelay(ms);
		const deadline = Date.now() + delay;
		const timer = setInterval(() => {
			this.#timers.set(timer, Date.now() + delay);
			this.#run("interval", callback, args);
		}, delay);
		timer.unref?.();
		this.#timers.set(timer, deadline);
		this.#syncActor();
		return timer;
	}

	/** Schedule a one-shot callback whose throws are contained. Deregisters after it fires. */
	setTimeout(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): Timer {
		const delay = this.#effectiveDelay(ms);
		const deadline = Date.now() + delay;
		const timer = setTimeout(() => {
			this.#timers.delete(timer);
			this.#run("timeout", callback, args);
			this.#syncActor();
		}, delay);
		timer.unref?.();
		this.#timers.set(timer, deadline);
		this.#syncActor();
		return timer;
	}

	/** Clear one managed timer. Accepts an interval or timeout handle. */
	clear(timer: Timer): void {
		if (!this.#timers.delete(timer)) return;
		clearInterval(timer);
		clearTimeout(timer);
		this.#syncActor();
	}

	/** Clear every outstanding managed timer. Called on session teardown; a callback already running finishes. */
	clearAll(): void {
		for (const timer of this.#timers.keys()) {
			clearInterval(timer);
			clearTimeout(timer);
		}
		this.#timers.clear();
		this.#syncActor();
	}

	/** Timers run a delay outside 1..2^31-1 ms after 1 ms. */
	#effectiveDelay(ms = 1): number {
		return ms >= 1 && ms <= 2_147_483_647 ? Math.trunc(ms) : 1;
	}

	/**
	 * Busy from the callback's entry until it returns, or until the promise-like value it returned settles. The value's
	 * `then` is read once and that one function assimilates it, as `Promise.resolve` would: a getter that answers
	 * differently on a second read cannot end the work early. A `then` getter that throws is the callback's error.
	 */
	#run(kind: "interval" | "timeout", callback: (...args: unknown[]) => void, args: unknown[]): void {
		this.#running++;
		let pending = false;
		try {
			const result = callback(...args) as unknown;
			const then = thenOf(result);
			if (then) {
				pending = true;
				const settled = Promise.withResolvers<unknown>();
				try {
					then.call(result, settled.resolve, settled.reject);
				} catch (err) {
					// As in a promise's resolution: a throw after the value settled changes nothing.
					settled.reject(err);
				}
				settled.promise
					.catch((err: unknown) => this.#report(kind, err))
					.finally(() => {
						this.#running--;
						this.#syncActor();
					});
			}
		} catch (err) {
			this.#report(kind, err);
		} finally {
			if (!pending) this.#running--;
		}
	}

	/** In the actor's work exactly while a timer or a running callback is held. */
	#syncActor(): void {
		const live = this.#timers.size > 0 || this.#running > 0;
		if (live && !this.#leaveActor) {
			this.#leaveActor = joinActorWork(this);
		} else if (!live && this.#leaveActor) {
			this.#leaveActor();
			this.#leaveActor = undefined;
		}
	}

	#report(kind: "interval" | "timeout", err: unknown): void {
		const message = err instanceof Error ? err.message : String(err);
		const stack = err instanceof Error ? err.stack : undefined;
		logger.warn("Extension timer callback threw", { event: `${kind}_callback`, error: message });
		this.onError(`${kind}_callback`, message, stack);
	}
}

type Then = (onFulfilled: (value: unknown) => void, onRejected: (reason: unknown) => void) => unknown;

/** `value`'s `then` when it is a function, read exactly once; undefined for anything that is not promise-like. */
function thenOf(value: unknown): Then | undefined {
	if ((typeof value !== "object" && typeof value !== "function") || value === null) return undefined;
	if (!("then" in value)) return undefined;
	const then: unknown = value.then;
	return typeof then === "function" ? (then as Then) : undefined;
}
