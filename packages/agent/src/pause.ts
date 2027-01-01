/**
 * Process-global pause gate for agent loops.
 *
 * Every agent in a process — main session, in-process subagents, advisor —
 * funnels through {@link ../agent-loop!agentLoop}, which polls this gate at its
 * two action boundaries: before each model call and before each tool call
 * starts. Engaging the gate therefore freezes all of them at the next safe
 * point without aborting anything: in-flight provider streams and
 * already-started tool executions run to completion, then every loop parks
 * until {@link AgentPauseGate.resume}. Queued steering/follow-up messages stay
 * queued and deliver normally after resume.
 *
 * A run's own `AbortSignal` still unwinds a parked loop immediately: the park
 * releases on abort (without releasing the gate), so cancelling one run never
 * requires resuming the whole process.
 *
 * Hosts drive the singleton {@link agentPauseGate} (e.g. the TUI `/pause`
 * command); library code only ever reads it.
 *
 * A request sent outside an agent loop — a session title, a side turn
 * (`/btw`), a compaction summary, a judge question — never reaches those two
 * boundaries, and a provider's own retry of a loop's request comes after them,
 * so each carries {@link AgentPauseGate.dispatchHold} as its `beforeDispatch`
 * instead, and the provider layer parks it there. A request that a host may wait
 * for while it holds the gate (a memory flush, a running tool's own request)
 * carries {@link AgentPauseGate.userPauseHold}.
 */

/** A `beforeDispatch` hook: a returned promise holds the attempt until it settles; a rejection refuses it. */
export type DispatchHold = () => void | Promise<void>;

/** Listener invoked with the gate's state each time the gate or the user's part of it changes. */
export type AgentPauseListener = (paused: boolean) => void;

/** Freeze switch shared by every agent loop in the process. See module docs. */
export class AgentPauseGate {
	/** Pending while paused; resolved and cleared on resume. */
	#gate: PromiseWithResolvers<void> | undefined;
	#pausedAt = 0;
	#userPaused = false;
	#holds = 0;
	/** Aborted while a host holds the gate, which ends the waits of {@link userPauseHold}. */
	#hostHold = new AbortController();
	#listeners = new Set<AgentPauseListener>();

	/** True while the gate is engaged. */
	get paused(): boolean {
		return this.#gate !== undefined;
	}

	/** Epoch ms when the current pause began; undefined when running. */
	get pausedAt(): number | undefined {
		return this.#gate ? this.#pausedAt : undefined;
	}

	/** True while the user's pause is on, whether or not a host holds the gate too. */
	get userPaused(): boolean {
		return this.#userPaused;
	}

	/** Whether {@link userPauseHold} would hold a request now. */
	get userPauseHolds(): boolean {
		return this.#userPaused && this.#holds === 0;
	}

	/** Engage the user pause. Returns false when that pause (independent of host holds) already exists. */
	pause(): boolean {
		if (this.#userPaused) return false;
		this.#userPaused = true;
		if (this.#gate) this.#notify(true);
		else this.#engage();
		return true;
	}

	/** Independently hold the gate (e.g. while relocating journals), without taking ownership of /pause. */
	hold(): () => void {
		this.#holds++;
		this.#hostHold.abort();
		this.#engage();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			if (--this.#holds === 0) this.#hostHold = new AbortController();
			this.#releaseIfUnheld();
		};
	}

	#engage(): void {
		if (this.#gate) return;
		this.#gate = Promise.withResolvers<void>();
		this.#pausedAt = Date.now();
		this.#notify(true);
	}

	/**
	 * Release the gate, waking every parked loop. Returns the pause duration in
	 * ms, or undefined when the gate was not engaged.
	 */
	resume(): number | undefined {
		if (!this.#userPaused) return undefined;
		this.#userPaused = false;
		const duration = Date.now() - this.#pausedAt;
		if (this.#holds) this.#notify(true);
		else this.#releaseIfUnheld();
		return duration;
	}

	#releaseIfUnheld(): void {
		if (!this.#gate || this.#holds || this.#userPaused) return;
		const gate = this.#gate;
		this.#gate = undefined;
		gate.resolve();
		this.#notify(false);
	}

	/** Subscribe to changes of the gate and of the user's part of it. Returns an unsubscribe function. */
	onChange(listener: AgentPauseListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * Park until the gate is released. Resolves immediately when not paused.
	 * An abort on `signal` releases only this wait — the gate stays engaged —
	 * so a cancelled run unwinds while the rest of the process stays frozen.
	 */
	async waitUntilResumed(signal?: AbortSignal): Promise<void> {
		// Loop: resume() swaps the gate promise, so a pause re-engaged while a
		// waiter is between awaits must re-park instead of slipping through.
		while (this.#gate) {
			if (signal?.aborted) return;
			const gate = this.#gate.promise;
			if (!signal) {
				await gate;
				continue;
			}
			const abort = Promise.withResolvers<void>();
			const onAbort = () => abort.resolve();
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				await Promise.race([gate, abort.promise]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	/**
	 * A `beforeDispatch` hook that parks each attempt while the gate is engaged and lets it go after resume.
	 * `next` is the caller's own hook: it is asked when the gate is open, and asked again after every wait on
	 * the gate. `signal` ends the wait, and the hook then rejects with its reason, so a cancelled request, or
	 * one whose owner went away, fails instead of dispatching. With the gate open and `next` answering at once
	 * the hook returns nothing, so a request is not delayed.
	 */
	dispatchHold(signal?: AbortSignal, next?: DispatchHold): DispatchHold {
		return () => {
			if (signal?.aborted) return Promise.reject(signal.reason);
			if (this.#gate) return this.#holdUntilOpen(signal, next, undefined);
			const pending = next?.();
			return pending ? this.#holdUntilOpen(signal, next, pending) : undefined;
		};
	}

	/** Waits out `pending` (what `next` returned), then the gate, asking `next` again after each wait on the gate. */
	async #holdUntilOpen(
		signal: AbortSignal | undefined,
		next: DispatchHold | undefined,
		pending: Promise<void> | void,
	): Promise<void> {
		for (;;) {
			if (pending) await pending;
			signal?.throwIfAborted();
			if (!this.#gate) return;
			await this.waitUntilResumed(signal);
			signal?.throwIfAborted();
			pending = next?.();
		}
	}

	/**
	 * A {@link dispatchHold} for a request that a host may wait for while it holds the gate itself ({@link hold}): a
	 * project move waits for each session's memory flush and running tool. Only the user's pause parks it, and a host
	 * hold lets it go; held by the host too, each would wait for the other. `owner` ends the wait with its reason, and
	 * is not asked while nothing is parked: a closing session still sends its last memories.
	 */
	userPauseHold(owner?: AbortSignal): DispatchHold {
		const wait = async (): Promise<void> => {
			await this.waitOutUserPause(owner);
			owner?.throwIfAborted();
		};
		return () => (this.userPauseHolds ? wait() : undefined);
	}

	/**
	 * Waits while {@link userPauseHold} would hold a request; an abort of `signal` ends the wait. Awaited before a
	 * request's own time limit starts, since that bounds the model and not a human's pause.
	 */
	async waitOutUserPause(signal?: AbortSignal): Promise<void> {
		while (this.userPauseHolds && !signal?.aborted) {
			const host = this.#hostHold.signal;
			await this.waitUntilResumed(signal ? AbortSignal.any([signal, host]) : host);
		}
	}

	#notify(paused: boolean): void {
		for (const listener of this.#listeners) {
			try {
				listener(paused);
			} catch {
				// Host UI listeners must never break the gate.
			}
		}
	}
}

/** The process-wide gate polled by the agent loop. */
export const agentPauseGate = new AgentPauseGate();
