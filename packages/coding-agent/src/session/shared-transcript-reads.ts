/**
 * History reads shared between readers. Readers of one session, in one state, with the same view options, wait for
 * one pass; its text then serves the reads of that state that follow (a page of it, a grep over it) for a short time
 * within a byte limit.
 */
import type { TranscriptViewOptions } from "./transcript-view";

/** What a history read's text is rendered from, compared by identity and counters, never by content. */
export interface TranscriptReadState {
	/** The session manager the read walks. */
	readonly manager: object;
	/** Its entries list: a session switch or a close replaces it. */
	readonly entries: readonly unknown[];
	/** How many entries the branch holds, and the last of them. */
	readonly length: number;
	readonly leaf: unknown;
	/** The manager's change counter: an entry changed in place moves it. */
	readonly changes: number;
	/** What else the text reads, as text: the run's tool calls while it streams, the retained-message budget. */
	readonly live: string;
}

/** Whether two states give the same text. */
export function sameTranscriptReadState(a: TranscriptReadState, b: TranscriptReadState): boolean {
	return (
		a.manager === b.manager &&
		a.entries === b.entries &&
		a.length === b.length &&
		a.leaf === b.leaf &&
		a.changes === b.changes &&
		a.live === b.live
	);
}

/** `options` as a key: equal options give equal keys, and an infinite budget does not read as `null`. */
export function transcriptViewKey(options: TranscriptViewOptions): string {
	return JSON.stringify(options, (_key, value: unknown) =>
		typeof value === "number" && !Number.isFinite(value) ? String(value) : value,
	);
}

/** What a pass gives: its text, and whether that text may serve the reads that come after it. */
export interface TranscriptPass {
	readonly text: string;
	readonly keep: boolean;
}

/**
 * Runs one pass. It stops at its next pause once `signal` aborts, and calls `moved` with the state it starts over
 * at when the session changed under it. It waits for the session's writes in flight only through `waitForWrites`,
 * which rejects once `signal` aborts: a reader whose time for such waits has run out leaves while the pass waits there.
 */
export type RunTranscriptPass = (
	signal: AbortSignal,
	moved: (state: TranscriptReadState) => void,
	waitForWrites: (writes: Promise<void>) => Promise<void>,
) => Promise<TranscriptPass>;

/** `work`, or the reason of the first of `signals` that aborts before it settles. */
export function untilSignalled<T>(work: Promise<T>, ...signals: (AbortSignal | undefined)[]): Promise<T> {
	const live = signals.filter(signal => signal !== undefined);
	const aborted = live.find(signal => signal.aborted);
	if (aborted) {
		work.catch(() => {});
		return Promise.reject(aborted.reason);
	}
	if (live.length === 0) return work;
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const removals: (() => void)[] = [];
	const done = () => {
		for (const remove of removals.splice(0)) remove();
	};
	for (const signal of live) {
		const onAbort = () => {
			done();
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		removals.push(() => signal.removeEventListener("abort", onAbort));
	}
	work.then(resolve, reject).finally(done);
	return promise;
}

/** How long a finished text serves later reads of its state, counted from its last reader. */
export const KEPT_TRANSCRIPT_MS = 60_000;

/**
 * Most bytes of finished texts kept in the process, at two bytes a character: a whole read of a session of 326,000
 * entries is 12 million characters, so about two such texts.
 */
export const KEPT_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

interface SharedRead {
	readonly owner: object;
	readonly options: string;
	/** The state the pass reads now; once it finished, the state its text is of. */
	state: TranscriptReadState;
	/** Readers waiting for the pass. */
	readers: number;
	finished: boolean;
	readonly controller: AbortController;
	text: Promise<string>;
	/** Waits of the pass for the session's writes in flight, now. */
	writesWaits: number;
	/** Each reader's check, run when such a wait starts, of whether its time for them has run out. */
	readonly overdue: Set<() => void>;
	/** Set while the finished text serves later reads. */
	kept?: { readonly bytes: number; timer: NodeJS.Timeout };
}

/** Reads in flight, and finished texts kept for the reads that follow. */
export class SharedTranscriptReads {
	readonly #keepMs: number;
	readonly #keepBytes: number;
	/** Reads in flight, and kept ones from least to most recently used. */
	readonly #reads: SharedRead[] = [];
	/** Owners whose texts are not kept any more: disposed sessions. */
	readonly #forgotten = new WeakSet<object>();
	#keptBytes = 0;

	constructor(
		limits: { keepMs: number; keepBytes: number } = { keepMs: KEPT_TRANSCRIPT_MS, keepBytes: KEPT_TRANSCRIPT_BYTES },
	) {
		this.#keepMs = limits.keepMs;
		this.#keepBytes = limits.keepBytes;
	}

	/** Bytes of the finished texts kept now. */
	get keptBytes(): number {
		return this.#keptBytes;
	}

	/**
	 * The text of `owner`'s transcript in `state` with the view options `options`: a kept text of that key, else the
	 * pass in flight for it, else a new pass that `run` starts. A reader whose `signal` aborts leaves at once with the
	 * signal's reason; one whose `writesLimit` has aborted leaves with its reason while the pass waits for the session's
	 * writes, and not while it builds. The pass stops when its last reader left. A pass's error goes to each of its
	 * readers, and no later read gets it.
	 */
	read(
		owner: object,
		options: string,
		state: TranscriptReadState,
		run: RunTranscriptPass,
		signal?: AbortSignal,
		writesLimit?: AbortSignal,
	): Promise<string> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		// A text read from a manager or entries list the owner no longer has (a session switch) serves no later read,
		// and would hold what it was read from.
		const replaced = this.#reads.filter(
			read =>
				read.kept &&
				read.owner === owner &&
				(read.state.manager !== state.manager || read.state.entries !== state.entries),
		);
		for (const read of replaced) this.#drop(read);
		const shared = this.#reads.find(
			read => read.owner === owner && read.options === options && sameTranscriptReadState(read.state, state),
		);
		if (shared?.kept) {
			this.#use(shared);
			return shared.text;
		}
		return this.#wait(shared ?? this.#start(owner, options, state, run), signal, writesLimit);
	}

	/** Drops `owner`'s kept texts and keeps none of its passes finish later; passes in flight go on. */
	forget(owner: object): void {
		this.#forgotten.add(owner);
		for (const read of this.#reads.filter(read => read.owner === owner && read.kept)) this.#drop(read);
	}

	#start(owner: object, options: string, state: TranscriptReadState, run: RunTranscriptPass): SharedRead {
		const read: SharedRead = {
			owner,
			options,
			state,
			readers: 0,
			finished: false,
			controller: new AbortController(),
			text: Promise.resolve(""),
			writesWaits: 0,
			overdue: new Set(),
		};
		this.#reads.push(read);
		read.text = run(
			read.controller.signal,
			moved => {
				read.state = moved;
			},
			writes => this.#waitForWrites(read, writes),
		).then(
			pass => {
				read.finished = true;
				this.#finish(read, pass);
				return pass.text;
			},
			(error: unknown) => {
				read.finished = true;
				this.#drop(read);
				throw error;
			},
		);
		// A pass all of whose readers left rejects with nobody waiting.
		read.text.catch(() => {});
		return read;
	}

	/** `writes` awaited by `read`'s pass; its readers out of time for such waits leave, and the pass stops with the last. */
	async #waitForWrites(read: SharedRead, writes: Promise<void>): Promise<void> {
		read.writesWaits++;
		try {
			// Each check deletes only itself from the set when its reader leaves.
			for (const leaveIfOverdue of read.overdue) leaveIfOverdue();
			await untilSignalled(writes, read.controller.signal);
		} finally {
			read.writesWaits--;
		}
	}

	#wait(read: SharedRead, signal: AbortSignal | undefined, writesLimit: AbortSignal | undefined): Promise<string> {
		read.readers++;
		if (!signal && !writesLimit) return read.text;
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const stop = () => leave(signal?.reason);
		const overdue = () => {
			if (writesLimit?.aborted && read.writesWaits > 0) leave(writesLimit.reason);
		};
		const unlisten = () => {
			signal?.removeEventListener("abort", stop);
			writesLimit?.removeEventListener("abort", overdue);
			read.overdue.delete(overdue);
		};
		let left = false;
		const leave = (reason: unknown) => {
			if (left) return;
			left = true;
			unlisten();
			reject(reason);
			this.#leave(read);
		};
		signal?.addEventListener("abort", stop, { once: true });
		if (writesLimit) {
			writesLimit.addEventListener("abort", overdue, { once: true });
			read.overdue.add(overdue);
		}
		void read.text.then(resolve, reject).finally(unlisten);
		// A reader out of time that joins a pass waiting for writes leaves at once.
		overdue();
		return promise;
	}

	#leave(read: SharedRead): void {
		read.readers--;
		if (read.readers > 0 || read.finished) return;
		this.#drop(read);
		read.controller.abort(new Error("No reader waits for this history read"));
	}

	#finish(read: SharedRead, pass: TranscriptPass): void {
		const bytes = pass.text.length * 2;
		if (!pass.keep || bytes > this.#keepBytes || this.#forgotten.has(read.owner) || !this.#reads.includes(read)) {
			this.#drop(read);
			return;
		}
		// A session moves on: of one owner and options only the text that finished last is kept, as older states'
		// texts rarely serve a later read.
		const stale = this.#reads.filter(
			other => other !== read && other.kept && other.owner === read.owner && other.options === read.options,
		);
		for (const other of stale) this.#drop(other);
		while (this.#keptBytes + bytes > this.#keepBytes) {
			const oldest = this.#reads.find(other => other.kept);
			if (!oldest) break;
			this.#drop(oldest);
		}
		read.kept = { bytes, timer: this.#expiry(read) };
		this.#keptBytes += bytes;
		this.#toEnd(read);
	}

	#use(read: SharedRead): void {
		if (!read.kept) return;
		clearTimeout(read.kept.timer);
		read.kept.timer = this.#expiry(read);
		this.#toEnd(read);
	}

	#expiry(read: SharedRead): NodeJS.Timeout {
		const timer = setTimeout(() => this.#drop(read), this.#keepMs);
		timer.unref();
		return timer;
	}

	#toEnd(read: SharedRead): void {
		const index = this.#reads.indexOf(read);
		if (index >= 0) this.#reads.splice(index, 1);
		this.#reads.push(read);
	}

	#drop(read: SharedRead): void {
		const index = this.#reads.indexOf(read);
		if (index >= 0) this.#reads.splice(index, 1);
		if (!read.kept) return;
		clearTimeout(read.kept.timer);
		this.#keptBytes -= read.kept.bytes;
		read.kept = undefined;
	}
}

/** The process's shared history reads. */
export const sharedTranscriptReads = new SharedTranscriptReads();
