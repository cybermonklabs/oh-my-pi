import { type AgentMessage, ASIDE_MESSAGE_COMMIT, ASIDE_MESSAGE_DISCARD } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";

export interface YieldDispatcher<P> {
	/** Drop entries already delivered through another path. Called per-entry at flush time. */
	isStale?(entry: P): boolean;
	/** Produce one batched AgentMessage from non-stale entries. Return null to skip. */
	build(survivors: P[]): AgentMessage | null;
	/** If true, entries for this kind are drained only by {@link drainLazy} and never trigger the idle flush. */
	skipIdleFlush?: boolean;
	/**
	 * Entries are outside input (a background job's result or notice): {@link YieldQueue.holdInside} never holds them.
	 * Their idle messages are recorded in {@link YieldQueue.outsideMessages}.
	 */
	outside?: boolean;
}

export interface YieldQueueOptions {
	isStreaming: () => boolean;
	injectStreaming?(msg: AgentMessage): void;
	/**
	 * Delivers `messages` while no run streams; `signal` is the scheduled flush's: it aborts when the host cancels the
	 * flush. Their receipts settle when it returns, unless it returns `"deferred"`: it then handed them to a path that
	 * writes them to the transcript later, and each one's commit or discard hook settles its receipt there.
	 */
	injectIdle(messages: AgentMessage[], signal?: AbortSignal): Promise<void | "deferred">;
	/** Runs `run` as host-scheduled work, passing the signal that cancels it. */
	scheduleIdleFlush(run: (signal?: AbortSignal) => Promise<void>): void;
}

type YieldFlushMode = "streaming" | "idle";

interface StoredDispatcher {
	isStale?: (entry: unknown) => boolean;
	build: (survivors: unknown[]) => AgentMessage | null;
	skipIdleFlush?: boolean;
	outside?: boolean;
}

interface StoredEntry {
	value: unknown;
	resolve?: () => void;
	reject?: (error: Error) => void;
	/**
	 * The hold generation a refusal held it under ({@link YieldQueue.holdInside}): no delivery takes it until a release
	 * of that generation or a later one.
	 */
	held?: number;
	/** An explicit request's release freed it: a later refusal's hold leaves it free. */
	released?: true;
}

interface BuiltMessage {
	message: AgentMessage;
	entries: StoredEntry[];
}

function yieldFailureText(value: unknown): string {
	try {
		return value instanceof Error ? value.message : String(value);
	} catch {
		return "<unprintable yield failure>";
	}
}

export class YieldQueue {
	readonly #options: YieldQueueOptions;
	readonly #dispatchers = new Map<string, StoredDispatcher>();
	readonly #entries = new Map<string, StoredEntry[]>();
	/** The idle messages built from {@link YieldDispatcher.outside} kinds' entries. */
	readonly outsideMessages = new WeakSet<AgentMessage>();
	#idleFlushPending = false;
	/** The generation of the refusal whose hold stands ({@link holdInside}), until a release of it or a later one. */
	#holdingInside: number | undefined;

	constructor(options: YieldQueueOptions) {
		this.#options = options;
	}

	register<P>(kind: string, dispatcher: YieldDispatcher<P>): () => void {
		const stored: StoredDispatcher = {
			...(dispatcher.isStale ? { isStale: entry => dispatcher.isStale?.(entry as P) ?? false } : {}),
			build: survivors => dispatcher.build(survivors as P[]),
			...(dispatcher.skipIdleFlush ? { skipIdleFlush: true } : {}),
			...(dispatcher.outside ? { outside: true } : {}),
		};
		this.#dispatchers.set(kind, stored);
		return () => {
			if (this.#dispatchers.get(kind) !== stored) return;
			this.#dispatchers.delete(kind);
			this.#rejectEntries(this.#entries.get(kind) ?? [], new Error(`Yield queue dispatcher removed: ${kind}`));
			this.#entries.delete(kind);
		};
	}

	enqueue<P>(kind: string, entry: P): void {
		this.#enqueue(kind, { value: entry });
	}

	enqueueWithReceipt<P>(kind: string, entry: P): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		if (!this.#enqueue(kind, { value: entry, resolve, reject })) {
			reject(new Error(`Yield queue entry ignored for unregistered kind: ${kind}`));
		}
		return promise;
	}

	#enqueue(kind: string, entry: StoredEntry): boolean {
		if (!this.#dispatchers.has(kind)) {
			logger.warn("Yield queue entry ignored for unregistered kind", { kind });
			return false;
		}
		let entries = this.#entries.get(kind);
		if (!entries) {
			entries = [];
			this.#entries.set(kind, entries);
		}
		const dispatcher = this.#dispatchers.get(kind)!;
		if (this.#holdingInside !== undefined && !dispatcher.outside) entry.held = this.#holdingInside;
		entries.push(entry);
		if (entry.held === undefined && !this.#options.isStreaming() && !dispatcher.skipIdleFlush) {
			this.#scheduleIdleFlush();
		}
		return true;
	}

	has(kind?: string): boolean {
		if (kind !== undefined) return (this.#entries.get(kind)?.length ?? 0) > 0;
		for (const entries of this.#entries.values()) {
			if (entries.length > 0) return true;
		}
		return false;
	}

	/**
	 * Non-consuming check for an entry of `kind` that the drain would deliver.
	 * Unlike {@link has}, it skips entries the dispatcher reports stale, since
	 * the drain drops those without a message, and entries a refusal holds.
	 */
	hasDeliverable(kind: string): boolean {
		const entries = this.#entries.get(kind);
		if (!entries || entries.length === 0) return false;
		const isStale = this.#dispatchers.get(kind)?.isStale;
		return entries.some(entry => {
			if (entry.held !== undefined) return false;
			if (!isStale) return true;
			try {
				return !isStale(entry.value);
			} catch {
				// The drain rejects an entry whose stale check throws.
				return false;
			}
		});
	}

	/**
	 * Holds every queued entry of a kind that is not {@link YieldDispatcher.outside} under `generation`, the refusal's,
	 * and each such entry queued until {@link releaseHeld} of that generation: no idle flush, streaming flush or lazy
	 * drain takes a held entry. An entry held already keeps its older generation, and one an explicit release freed
	 * stays free. A run that accepted a refusal holds them, so a run with its own input (a peer's message, a job's
	 * result) does not carry them.
	 */
	holdInside(generation: number): void {
		this.#holdingInside = generation;
		for (const [kind, entries] of this.#entries) {
			if (this.#dispatchers.get(kind)?.outside) continue;
			for (const entry of entries) {
				if (entry.held === undefined && !entry.released) entry.held = generation;
			}
		}
	}

	/** Whether a refusal's hold ({@link holdInside}) stands until an explicit request's {@link releaseHeld}. */
	get holdingInside(): boolean {
		return this.#holdingInside !== undefined;
	}

	/**
	 * An explicit request's release of what refusals up to generation `through` held: the next delivery takes those
	 * entries, once. A hold of a later generation keeps standing, with the entries held under it. Returns the restore
	 * of this release, for an explicit run that fails to start: the entries it released and still queued are held
	 * again, in place.
	 */
	releaseHeld(through: number): () => void {
		const holding = this.#holdingInside;
		const released: Array<[StoredEntry, number]> = [];
		if (holding !== undefined && holding <= through) this.#holdingInside = undefined;
		for (const entries of this.#entries.values()) {
			for (const entry of entries) {
				if (entry.held === undefined || entry.held > through) continue;
				released.push([entry, entry.held]);
				entry.held = undefined;
				entry.released = true;
			}
		}
		return () => {
			if (holding !== undefined && this.#holdingInside === undefined) this.#holdingInside = holding;
			for (const [entry, held] of released) {
				entry.held = held;
				entry.released = undefined;
			}
		};
	}

	/** Arrange an idle flush for entries queued near the end of a streaming run. */
	requestIdleFlush(): void {
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (!dispatcher.skipIdleFlush && this.#entries.get(kind)?.some(entry => entry.held === undefined)) {
				this.#scheduleIdleFlush();
				return;
			}
		}
	}

	async flush(mode: YieldFlushMode, signal?: AbortSignal): Promise<void> {
		if (mode === "idle") {
			this.#idleFlushPending = false;
		}
		const idleMessages: BuiltMessage[] = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			if (mode === "idle" && dispatcher.skipIdleFlush) continue;
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			const built = this.#build(kind, dispatcher, entries);
			if (!built) continue;
			if (mode === "streaming") {
				try {
					if (!this.#options.injectStreaming) throw new Error("Streaming injection is unavailable");
					this.#options.injectStreaming(built.message);
					this.#resolveEntries(built.entries);
				} catch (error) {
					const dispatchError = error instanceof Error ? error : new Error(yieldFailureText(error));
					this.#rejectEntries(built.entries, dispatchError);
					logger.warn("Yield queue streaming dispatch failed", { kind, error });
				}
			} else {
				if (dispatcher.outside) this.outsideMessages.add(built.message);
				idleMessages.push(built);
			}
		}
		if (mode === "idle" && idleMessages.length > 0) {
			for (const item of idleMessages) this.#attachEntrySettlement(item);
			try {
				const injection = await this.#options.injectIdle(
					idleMessages.map(item => item.message),
					signal,
				);
				if (injection !== "deferred") {
					for (const item of idleMessages) {
						(item.message as AgentMessage & { [ASIDE_MESSAGE_COMMIT]?: () => void })[ASIDE_MESSAGE_COMMIT]?.();
					}
				}
			} catch (error) {
				const dispatchError = error instanceof Error ? error : new Error(yieldFailureText(error));
				for (const item of idleMessages) {
					(item.message as AgentMessage & { [ASIDE_MESSAGE_DISCARD]?: (error: Error) => void })[
						ASIDE_MESSAGE_DISCARD
					]?.(dispatchError);
				}
				logger.warn("Yield queue idle dispatch failed", { error });
			}
		}
	}

	/**
	 * Snapshot and remove all queued entries, returning one lazy thunk per kind.
	 * Each thunk applies the dispatcher's staleness filter and builds the batched
	 * message only when called — so the consumer (the agent loop) decides, at the
	 * moment it injects, whether the message is still worth delivering (a thunk may
	 * return null to skip). Background-job completions and late diagnostics reach
	 * the model between requests without the agent having to stop.
	 */
	drainLazy(): Array<() => AgentMessage | null> {
		const thunks: Array<() => AgentMessage | null> = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			thunks.push(() => {
				const built = this.#build(kind, dispatcher, entries);
				if (!built) return null;
				this.#attachEntrySettlement(built);
				return built.message;
			});
		}
		return thunks;
	}

	/** Drop queued entries. With `kind`, drop only that kind's entries (leaving
	 *  any pending idle-flush for other kinds intact); otherwise drop everything. */
	clear(kind?: string): void {
		const error = new Error("Yield queue entry cleared before dispatch");
		if (kind !== undefined) {
			this.#rejectEntries(this.#entries.get(kind) ?? [], error);
			this.#entries.delete(kind);
			return;
		}
		for (const entries of this.#entries.values()) this.#rejectEntries(entries, error);
		this.#entries.clear();
		this.#idleFlushPending = false;
	}

	/** Clear a scheduled-flush latch when its host task is cancelled before running. */
	cancelIdleFlushScheduling(): void {
		this.#idleFlushPending = false;
	}

	#scheduleIdleFlush(): void {
		if (this.#idleFlushPending) return;
		this.#idleFlushPending = true;
		try {
			this.#options.scheduleIdleFlush(async signal => {
				this.#idleFlushPending = false;
				if (this.#options.isStreaming()) return;
				await this.flush("idle", signal);
			});
		} catch (error) {
			this.#idleFlushPending = false;
			logger.warn("Yield queue idle flush scheduling failed", { error });
		}
	}

	/** Takes `kind`'s entries that no refusal holds; held entries stay queued in order. */
	#drain(kind: string): StoredEntry[] {
		const entries = this.#entries.get(kind);
		if (!entries || entries.length === 0) return [];
		const taken = entries.filter(entry => entry.held === undefined);
		if (taken.length === entries.length) this.#entries.delete(kind);
		else
			this.#entries.set(
				kind,
				entries.filter(entry => entry.held !== undefined),
			);
		return taken;
	}

	#build(kind: string, dispatcher: StoredDispatcher, entries: StoredEntry[]): BuiltMessage | null {
		const survivors: StoredEntry[] = [];
		for (const entry of entries) {
			if (dispatcher.isStale) {
				let stale: boolean;
				try {
					stale = dispatcher.isStale(entry.value);
				} catch (error) {
					const staleError = error instanceof Error ? error : new Error(yieldFailureText(error));
					entry.reject?.(staleError);
					logger.warn("Yield queue stale check failed", { kind, error });
					continue;
				}
				if (stale) {
					entry.reject?.(new Error(`Yield queue entry became stale: ${kind}`));
					continue;
				}
			}
			survivors.push(entry);
		}
		if (survivors.length === 0) return null;
		try {
			const message = dispatcher.build(survivors.map(entry => entry.value));
			if (!message) {
				this.#rejectEntries(survivors, new Error(`Yield queue dispatcher skipped entry: ${kind}`));
				return null;
			}
			return { message, entries: survivors };
		} catch (error) {
			const buildError = error instanceof Error ? error : new Error(yieldFailureText(error));
			this.#rejectEntries(survivors, buildError);
			logger.warn("Yield queue build failed", { kind, error });
			return null;
		}
	}

	#attachEntrySettlement(built: BuiltMessage): void {
		const { message } = built;
		// The message stays in the agent's context for the session's life, and an idle flush holds
		// `built` until the whole turn its injection started has ended. Once the message settles, the
		// message, `built` and these hooks must no longer reach the entries: an entry's value can hold
		// a finished job and everything that job references.
		let pending: StoredEntry[] | undefined = built.entries;
		const settle = (): StoredEntry[] | undefined => {
			const entries = pending;
			// Settled already. A saved hook called again must leave alone the hooks a later delivery of
			// the same message object attached.
			if (!entries) return undefined;
			pending = undefined;
			built.entries = [];
			Reflect.deleteProperty(message, ASIDE_MESSAGE_COMMIT);
			Reflect.deleteProperty(message, ASIDE_MESSAGE_DISCARD);
			return entries;
		};
		Object.defineProperties(message, {
			[ASIDE_MESSAGE_COMMIT]: {
				configurable: true,
				value: () => {
					const entries = settle();
					if (entries) this.#resolveEntries(entries);
				},
			},
			[ASIDE_MESSAGE_DISCARD]: {
				configurable: true,
				value: (error: Error) => {
					const entries = settle();
					if (entries) this.#rejectEntries(entries, error);
				},
			},
		});
	}

	#resolveEntries(entries: StoredEntry[]): void {
		for (const entry of entries) entry.resolve?.();
	}

	#rejectEntries(entries: StoredEntry[], error: Error): void {
		for (const entry of entries) entry.reject?.(error);
	}
}
