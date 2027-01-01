/**
 * The session storage thread with a fault the real thread cannot be asked for, for the rows that need one.
 *
 * This IS the thread entry: it imports it, so the thread serves exactly as in production. The fault is a patch of a
 * module of that entry's own graph, or a rejection scheduled in the thread. Each is armed by a message the row sends
 * (`{ type: "test-storage-thread-fault", fault }`), which the entry ignores, and acknowledged once armed
 * (`{ type: "test-storage-thread-fault-armed", fault }`), so nothing is injected until the row asks for it and the row
 * knows it is in place before its next step:
 * - `adoption`: the next adoption throws where `adopt` does not catch it (`spool.pendingCount` is read outside its
 *   `try`), so the row sees what a takeover does with an adoption that fails.
 * - `hold-drain`: the next drain of the whole store (`drain()` with no path: the exit coordinator's) waits until
 *   `release-drain`, and says when it starts waiting (`{ type: "test-storage-thread-drain-held" }`).
 * - `release-drain`: the held drain goes on.
 * - `rejection-expected`: a rejected promise nobody handles, marked as an expected cleanup error.
 * - `rejection-plain`: a rejected promise nobody handles, unmarked. The thread must end on this one.
 * - `refuse-drain`: the next drain of a path ends with a refusal the store recorded under another path
 *   ({@link FAR_REFUSED_PATH}, read through `refusalPath`).
 * - `refuse-drain-frozen`: the same with a frozen error, which takes no field on its way across the port.
 * - `refuse-exit-drain`: the next drain of the whole store (the exit coordinator's) ends with such a refusal.
 * - `refuse-during-release`: the exit's release of the held claims records such a refusal as it ends, so only a drain
 *   of the whole store after the release can take it (the next whole-store drain wraps the store's release).
 * - `hold-writer-flush`: the flush of the next writer the store opens waits until `release-writer-flush`, and says when
 *   it starts waiting (`{ type: "test-storage-thread-writer-flush-held" }`).
 * - `release-writer-flush`: the held writer flush goes on.
 * - `refuse-writer-append`: the next append queued for a path that ends in `/refused-append.jsonl` waits until
 *   `release-writer-append` and is then refused; it says when it starts waiting (`writer-append` held) and, on a
 *   later task, that it was refused (`writer-append-refused` held).
 * - `refuse-unlink`: the next unlink is refused before the store deletes anything.
 * - `delete-then-fail`: the next `deleteSessionWithArtifacts` deletes the session, then fails as a failed cleanup of
 *   its artifacts does, with a plain error.
 * - `refuse-drop-read`: once the next `deleteSessionWithArtifacts` fails, the store's next read of what it holds
 *   (`refresh`, the read of a failed drop's outcome) fails, once. Arm it after `delete-then-fail`, whose wrapper it
 *   then wraps.
 * - `refuse-drop-reads`: the same, every such read failing until `release-drop-reads`.
 * - `hold-path-drain-refusal`: the next drain of a path waits until `release-path-drain`, then ends with a refusal
 *   recorded under {@link FAR_REFUSED_PATH}; it says when it starts waiting (`path-drain` held) and once it has thrown
 *   (`path-drain-refused` held).
 * - `hold-release`: the next release of the held claims waits until `release-release` (`release` held).
 * - `hold-publish`: the next atomic write with a commit guard waits until `release-publish` before the store runs it
 *   (`publish` held), and says once the store's write settled (`publish-settled` held).
 * - `hold-scan`: a session scan that looks at `/scan/first.jsonl` waits until `release-scan-first`, and a later one
 *   that looks at `/scan/second.jsonl` until `release-scan-second` (`scan-first`, `scan-second` held).
 * - `refuse-adoptions`: every adoption of a dead client's spooled entries is refused from now on, as a store that
 *   refuses the path's writes refuses it, so the adoption tries again until the exit's bound.
 * - `undecided-unlinks`: from now on, an unlink of a path that ends in `/undecided-deleted.jsonl` deletes the session
 *   and then fails as a lost reply does, and one of a path holding `/undecided-later-` fails before the store deletes
 *   anything. After each, the store's next read of that path (`refresh`, the read of a failed drop's outcome) fails,
 *   once, so the drop's outcome is undecided.
 * - `hold-marked-publishes`: from now on, an atomic write whose body holds `held-publish-a` waits until
 *   `release-publish-a` before the store runs it (`publish-a` held), and says once the store's write settled
 *   (`publish-a-settled` held); the same for `held-publish-b`. Two bodies of one path then reach the store, and get
 *   its answers, in the order the row releases them.
 * - `hold-takeover-write`: the next takeover of a path that ends in `/takeover-held.jsonl` reads the path, and gets
 *   the read only at `release-takeover-write` (`takeover-write` held): whatever this thread or another process writes
 *   there meanwhile comes between the takeover's read and its write, in the order the thread runs it. It says once
 *   that adoption attempt ended (`takeover-write-settled` held), whether it wrote or stopped. From then on, each
 *   atomic write of that path with no stated size (another client's) says when the store starts it (`live-write`
 *   held) and when it settled (`live-write-settled` held).
 * - `hold-readback`: the next read of a path that ends in `/readback-held.jsonl` waits until `release-readback`
 *   before the store runs it (`readback` held).
 * - `hold-failed-readback` (with a match): the next read of a path that ends in the match waits until
 *   `release-failed-readback` (`failed-readback` held), then fails as a lost reply does, without reading
 *   (`failed-readback-thrown` held). Reads after it run as before.
 * - `say-reads` (with a match): from now on, each read of a path that ends in the match says once it settled
 *   (`read-1`, `read-2`, ... held, counted from the first such read after the fault was armed), and so does each
 *   write of such a path, by its call (`writeTextAtomic-1`, `writeLinesAtomic-1`, `openWriter-1`, ... held, counted
 *   the same way per call; a write once the store settled it, an `openWriter` at the call). Nothing waits.
 * - `hold-shown-readback` (with a match): the next read of a path that ends in the match and finds a transcript
 *   there (a read-back of a body that landed; a read that finds nothing goes on) waits, after the store answered it,
 *   until `release-shown-readback` before its reader gets the answer (`shown-readback` held).
 * - `hold-renames` (with a match): from now on, each `renameNoReplace` whose source or destination ends in the match
 *   waits until `release-rename-<n>`, the n-th such rename counted from 1 (`rename-<n>` held), then runs, and says
 *   once the store answered it (`rename-<n>-settled` held).
 * - `hold-rename-answers` (with a match): from now on, each `renameNoReplace` whose source or destination ends in
 *   the match runs, and once the store answered it waits, the n-th such rename counted from 1 (`rename-answer-<n>`
 *   held): until `release-rename-answer-<n>`, when its caller gets the answer, or `release-rename-answer-lost-<n>`,
 *   when it fails as a reply lost after the store renamed does.
 * - `unresolved-drops` (with a match): from now on, an unlink or a `deleteSessionWithArtifacts` of a path that holds
 *   the match fails before the store deletes anything, and each read of such a path (`readText`, `exists`, and a
 *   `refresh` or `load` that names it: a read of a failed drop's outcome) fails, until `release-unresolved-drops`;
 *   after that all of them run as before.
 * Each wait says it started with `{ type: "test-storage-thread-held", what }`.
 *
 * One command is not a fault: `{ type: "test-storage-thread-state" }` runs `Bun.gc(true)` in the thread and answers
 * `{ type: "test-storage-thread-state-answer" }` with `heapSize`, `objectCount` and `objectTypeCounts` of `bun:jsc`'s
 * `heapStats()`, and `counts`, what the entry's `storageThreadCounts()` returns where the entry exports one, so a row
 * can bound how the thread's state grows between two points.
 *
 * Not ported from E9: its faults for the drain-wait notices (`say-drains`, `store-says-drains`) and the store's
 * `refusedWrites` list; the join's thread has neither.
 */
import { parentPort } from "node:worker_threads";
import type { SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
// The thread entry itself, which serves as in production.
import * as threadEntry from "@oh-my-pi/pi-coding-agent/session/storage-thread-entry";
import { ClientSpool, type SpoolOutcome } from "@oh-my-pi/pi-coding-agent/session/storage-thread-spool";
import { postmortem } from "@oh-my-pi/pi-utils";
import { heapStats } from "bun:jsc";

/** The faults this entry can inject, named by the row that asks for one. */
export type StorageThreadFault =
	| "adoption"
	| "hold-drain"
	| "release-drain"
	| "rejection-expected"
	| "rejection-plain"
	| "refuse-drain"
	| "refuse-drain-frozen"
	| "refuse-exit-drain"
	| "refuse-during-release"
	| "hold-writer-flush"
	| "release-writer-flush"
	| "refuse-writer-append"
	| "release-writer-append"
	| "refuse-unlink"
	| "delete-then-fail"
	| "hold-path-drain-refusal"
	| "release-path-drain"
	| "hold-release"
	| "release-release"
	| "hold-publish"
	| "release-publish"
	| "hold-scan"
	| "release-scan-first"
	| "release-scan-second"
	| "refuse-adoptions"
	| "refuse-drop-read"
	| "refuse-drop-reads"
	| "release-drop-reads"
	| "undecided-unlinks"
	| "hold-marked-publishes"
	| "release-publish-a"
	| "release-publish-b"
	| "hold-takeover-write"
	| "release-takeover-write"
	| "hold-readback"
	| "release-readback"
	| "hold-failed-readback"
	| "release-failed-readback"
	| "say-reads"
	| "hold-shown-readback"
	| "release-shown-readback"
	| "hold-renames"
	| `release-rename-${number}`
	| "hold-rename-answers"
	| `release-rename-answer-${number}`
	| `release-rename-answer-lost-${number}`
	| "unresolved-drops"
	| "release-unresolved-drops";

/** The message a row sends to arm a fault. */
export interface StorageThreadFaultMessage {
	readonly type: "test-storage-thread-fault";
	readonly fault: StorageThreadFault;
	/** The end of the paths the fault acts on, for the faults that take one (see the module doc). */
	readonly match?: string;
}

/**
 * The key a spool call of the adoption names: its path on a thread whose spool is kept per path, or the key of the
 * transcript (`spool.transcript.key`) on a thread whose spool is kept per transcript.
 */
function spoolKey(spool: unknown): string {
	if (typeof spool === "string") return spool;
	const field = (value: unknown, name: string): unknown =>
		typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
	return String(field(field(spool, "transcript"), "key"));
}

/** The next adoption throws, once: `adopt` reads the pending count outside its `try`. */
function armAdoptionFault(): void {
	const pendingCount = ClientSpool.prototype.pendingCount;
	let thrown = false;
	ClientSpool.prototype.pendingCount = function (this: ClientSpool, ...args: Parameters<typeof pendingCount>): number {
		if (!thrown) {
			thrown = true;
			ClientSpool.prototype.pendingCount = pendingCount;
			throw new Error(`fixture fault: the adoption of ${spoolKey(args[0])} failed`);
		}
		return pendingCount.apply(this, args);
	};
}

/** See `refuse-adoptions` in the module doc. */
function armAdoptionRefusals(): void {
	const settle = ClientSpool.prototype.settle;
	ClientSpool.prototype.settle = async (...args: Parameters<typeof settle>): Promise<never> => {
		throw new Error(`fixture fault: the store refused the adoption of ${spoolKey(args[1])}`);
	};
}

/** Opened by `release-drain`. */
let drainGate: PromiseWithResolvers<void> | undefined;

/** The next drain of the whole store waits for `release-drain`; a session's own drain (with a path) never does. */
function armDrainHold(): void {
	const drain = SqlSessionStorage.prototype.drain;
	const gate = Promise.withResolvers<void>();
	drainGate = gate;
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path === undefined) {
			SqlSessionStorage.prototype.drain = drain;
			parentPort?.postMessage({ type: "test-storage-thread-drain-held" });
			await gate.promise;
		}
		return drain.call(this, path);
	};
}

/** The path the `refuse-drain` faults record their refusal under: no session a row writes. */
const FAR_REFUSED_PATH = "/far/refused-session.jsonl";

/**
 * The next drain of a path (or, with `wholeStore`, of the whole store) ends with a refusal the store recorded under
 * {@link FAR_REFUSED_PATH}.
 */
function armDrainRefusal(frozen: boolean, wholeStore = false): void {
	const drain = SqlSessionStorage.prototype.drain;
	const refusalPath = Reflect.get(SqlSessionStorage.prototype, "refusalPath") as
		| ((this: SqlSessionStorage, error: unknown) => string | undefined)
		| undefined;
	const error = new Error("fixture fault: the store refused a write of another session");
	if (frozen) Object.freeze(error);
	Object.defineProperty(SqlSessionStorage.prototype, "refusalPath", {
		value(this: SqlSessionStorage, refused: unknown): string | undefined {
			return refused === error ? FAR_REFUSED_PATH : refusalPath?.call(this, refused);
		},
		configurable: true,
		writable: true,
	});
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		await drain.call(this, path);
		if ((path === undefined) !== wholeStore) return;
		SqlSessionStorage.prototype.drain = drain;
		throw error;
	};
}

/**
 * The next drain of the whole store (the exit coordinator's first) wraps the store's release of its held claims: once
 * that release ends, the next drain of the whole store ends with the refusal of {@link armDrainRefusal}. A write still
 * on the wire at the first drain can be refused this way while the claims are released.
 */
function armRefusalDuringRelease(): void {
	const drain = SqlSessionStorage.prototype.drain;
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path === undefined) {
			SqlSessionStorage.prototype.drain = drain;
			const release = this.releaseHeldClaims;
			if (release) {
				Object.defineProperty(this, "releaseHeldClaims", {
					value: async (): Promise<boolean | undefined> => {
						const released = await release.call(this);
						armDrainRefusal(false, true);
						return released;
					},
					configurable: true,
					writable: true,
				});
			}
		}
		return drain.call(this, path);
	};
}

/** Opened by `release-writer-flush`. */
let writerFlushGate: PromiseWithResolvers<void> | undefined;

/** The flush of the next writer the store opens waits for `release-writer-flush`, and says when it starts waiting. */
function armWriterFlushHold(): void {
	const openWriter = SqlSessionStorage.prototype.openWriter;
	const gate = Promise.withResolvers<void>();
	writerFlushGate = gate;
	SqlSessionStorage.prototype.openWriter = function (
		this: SqlSessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		SqlSessionStorage.prototype.openWriter = openWriter;
		const writer = openWriter.call(this, path, options);
		const flush = writer.flush.bind(writer);
		writer.flush = async (): Promise<void> => {
			parentPort?.postMessage({ type: "test-storage-thread-writer-flush-held" });
			await gate.promise;
			return flush();
		};
		return writer;
	};
}

/** Say that a held step started waiting: the host resolves its `held(what)`. */
function held(what: string): void {
	parentPort?.postMessage({ type: "test-storage-thread-held", what });
}

/** Gates the steps below wait on, by the fault that opens each. */
const gates = new Map<StorageThreadFault, PromiseWithResolvers<void>>();
function gate(opener: StorageThreadFault): PromiseWithResolvers<void> {
	let found = gates.get(opener);
	if (!found) {
		found = Promise.withResolvers<void>();
		gates.set(opener, found);
	}
	return found;
}

/** The store's protected per-path append queue, which a writer's append goes through. */
type QueueAppend = (this: SqlSessionStorage, path: string, ...rest: unknown[]) => Promise<void>;

/** See `refuse-writer-append` in the module doc. */
function armWriterAppendRefusal(): void {
	const queueAppend = Reflect.get(SqlSessionStorage.prototype, "_queueAppend") as QueueAppend;
	const opened = gate("release-writer-append");
	Object.defineProperty(SqlSessionStorage.prototype, "_queueAppend", {
		value(this: SqlSessionStorage, path: string, ...rest: unknown[]): Promise<void> {
			if (!path.endsWith("/refused-append.jsonl")) return queueAppend.call(this, path, ...rest);
			Object.defineProperty(SqlSessionStorage.prototype, "_queueAppend", {
				value: queueAppend,
				configurable: true,
				writable: true,
			});
			held("writer-append");
			return opened.promise.then(() => {
				setTimeout(() => held("writer-append-refused"), 0);
				throw new Error("fixture fault: the store refused a writer's append");
			});
		},
		configurable: true,
		writable: true,
	});
}

/** See `refuse-unlink` in the module doc. */
function armUnlinkRefusal(): void {
	const unlink = SqlSessionStorage.prototype.unlink;
	SqlSessionStorage.prototype.unlink = async function (this: SqlSessionStorage, path: string): Promise<void> {
		SqlSessionStorage.prototype.unlink = unlink;
		throw new Error(`fixture fault: the store refused to unlink ${path}`);
	};
}

/** See `undecided-unlinks` in the module doc. */
function armUndecidedUnlinks(): void {
	// The paths whose next read fails: each failed unlink adds its path, and the read it fails takes it out.
	const unread = new Set<string>();
	const unlink = SqlSessionStorage.prototype.unlink;
	SqlSessionStorage.prototype.unlink = async function (this: SqlSessionStorage, path: string): Promise<void> {
		if (path.endsWith("/undecided-deleted.jsonl")) {
			await unlink.call(this, path);
			unread.add(path);
			throw new Error(`fixture fault: the reply was lost after the store deleted ${path}`);
		}
		if (path.includes("/undecided-later-")) {
			unread.add(path);
			throw new Error(`fixture fault: the store was unreachable before it deleted ${path}`);
		}
		return unlink.call(this, path);
	};
	const refresh = SqlSessionStorage.prototype.refresh;
	SqlSessionStorage.prototype.refresh = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof refresh>
	): Promise<void> {
		if (args[0]?.paths?.some(path => unread.delete(path))) {
			throw new Error("fixture fault: the store could not read the dropped session back");
		}
		return refresh.apply(this, args);
	};
}

/** See `delete-then-fail` in the module doc. */
function armDeleteThenFail(): void {
	const remove = SqlSessionStorage.prototype.deleteSessionWithArtifacts;
	SqlSessionStorage.prototype.deleteSessionWithArtifacts = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof remove>
	): Promise<void> {
		SqlSessionStorage.prototype.deleteSessionWithArtifacts = remove;
		await remove.apply(this, args);
		throw new Error(`fixture fault: ${args[0]} was deleted and its artifacts were not`);
	};
}

/** See `refuse-drop-read` and `refuse-drop-reads` in the module doc. */
function armDropReadRefusal(every: boolean): void {
	let released = false;
	if (every) void gate("release-drop-reads").promise.then(() => (released = true));
	const remove = SqlSessionStorage.prototype.deleteSessionWithArtifacts;
	SqlSessionStorage.prototype.deleteSessionWithArtifacts = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof remove>
	): Promise<void> {
		SqlSessionStorage.prototype.deleteSessionWithArtifacts = remove;
		try {
			await remove.apply(this, args);
		} catch (error) {
			const refresh = this.refresh;
			let refused = false;
			Object.defineProperty(this, "refresh", {
				value: async (...scope: Parameters<typeof refresh>): Promise<void> => {
					if (released || (refused && !every)) return refresh.apply(this, scope);
					refused = true;
					held("drop-read-refused");
					throw new Error("fixture fault: the store could not read the dropped session back");
				},
				configurable: true,
				writable: true,
			});
			throw error;
		}
	};
}

/** See `hold-path-drain-refusal` in the module doc. */
function armPathDrainRefusal(): void {
	const drain = SqlSessionStorage.prototype.drain;
	const refusalPath = Reflect.get(SqlSessionStorage.prototype, "refusalPath") as
		| ((this: SqlSessionStorage, error: unknown) => string | undefined)
		| undefined;
	const error = new Error("fixture fault: the store refused a write of another session");
	const opened = gate("release-path-drain");
	Object.defineProperty(SqlSessionStorage.prototype, "refusalPath", {
		value(this: SqlSessionStorage, refused: unknown): string | undefined {
			return refused === error ? FAR_REFUSED_PATH : refusalPath?.call(this, refused);
		},
		configurable: true,
		writable: true,
	});
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path === undefined) return drain.call(this, path);
		SqlSessionStorage.prototype.drain = drain;
		held("path-drain");
		await opened.promise;
		setTimeout(() => held("path-drain-refused"), 0);
		throw error;
	};
}

/** See `hold-release` in the module doc: wraps the next store the thread asks to release its claims. */
function armReleaseHold(): void {
	const drain = SqlSessionStorage.prototype.drain;
	const opened = gate("release-release");
	// The store's `releaseHeldClaims` is a field of its own, set at construction: it is wrapped on the store that the
	// next whole-store drain (the exit coordinator's first) runs on.
	SqlSessionStorage.prototype.drain = async function (this: SqlSessionStorage, path?: string): Promise<void> {
		if (path === undefined) {
			SqlSessionStorage.prototype.drain = drain;
			const release = this.releaseHeldClaims;
			if (release) {
				Object.defineProperty(this, "releaseHeldClaims", {
					value: async () => {
						held("release");
						await opened.promise;
						return release.call(this);
					},
					configurable: true,
					writable: true,
				});
			}
		}
		return drain.call(this, path);
	};
}

/** See `hold-publish` in the module doc. */
function armPublishHold(): void {
	const write = SqlSessionStorage.prototype.writeTextAtomic;
	const opened = gate("release-publish");
	SqlSessionStorage.prototype.writeTextAtomic = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof write>
	): Promise<void> {
		if (!args[2]?.commitGuard) return write.apply(this, args);
		SqlSessionStorage.prototype.writeTextAtomic = write;
		held("publish");
		await opened.promise;
		try {
			return await write.apply(this, args);
		} finally {
			held("publish-settled");
		}
	};
}

/** See `hold-marked-publishes` in the module doc. */
function armMarkedPublishHolds(): void {
	const write = SqlSessionStorage.prototype.writeTextAtomic;
	SqlSessionStorage.prototype.writeTextAtomic = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof write>
	): Promise<void> {
		const body = args[1];
		const marker = (["a", "b"] as const).find(name => body.includes(`held-publish-${name}`));
		if (!marker) return write.apply(this, args);
		held(`publish-${marker}`);
		await gate(`release-publish-${marker}`).promise;
		try {
			return await write.apply(this, args);
		} finally {
			held(`publish-${marker}-settled`);
		}
	};
}

/** See `hold-takeover-write` in the module doc. */
function armTakeoverWriteHold(): void {
	const read = SqlSessionStorage.prototype.readText;
	const write = SqlSessionStorage.prototype.writeTextAtomic;
	const settle = ClientSpool.prototype.settle;
	const opened = gate("release-takeover-write");
	// The adoption attempt whose next read of its key is the one held, and the attempt whose read was held. An attempt
	// that ends before it reads (nothing left to adopt) holds nothing; the next attempt is held instead.
	let waiting: { key: string } | undefined;
	let holding: { key: string } | undefined;
	ClientSpool.prototype.settle = async function (
		this: ClientSpool,
		...args: Parameters<typeof settle>
	): Promise<SpoolOutcome> {
		const key = spoolKey(args[1]);
		if (holding || !key.endsWith("/takeover-held.jsonl")) return settle.apply(this, args);
		const attempt = { key };
		waiting = attempt;
		try {
			return await settle.apply(this, args);
		} finally {
			if (waiting === attempt) waiting = undefined;
			if (holding === attempt) {
				ClientSpool.prototype.settle = settle;
				held("takeover-write-settled");
			}
		}
	};
	const patchedRead = async function (this: SqlSessionStorage, ...args: Parameters<typeof read>) {
		const result = await read.apply(this, args);
		const attempt = waiting;
		if (attempt && args[0] === attempt.key) {
			waiting = undefined;
			holding = attempt;
			SqlSessionStorage.prototype.readText = read;
			held("takeover-write");
			await opened.promise;
		}
		return result;
	};
	SqlSessionStorage.prototype.readText = patchedRead as typeof read;
	SqlSessionStorage.prototype.writeTextAtomic = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof write>
	): Promise<void> {
		const [path, , options] = args;
		if (!path.endsWith("/takeover-held.jsonl") || options?.expectedSize !== undefined) return write.apply(this, args);
		held("live-write");
		try {
			return await write.apply(this, args);
		} finally {
			held("live-write-settled");
		}
	};
}

/** See `hold-readback` in the module doc. */
function armReadbackHold(): void {
	const read = SqlSessionStorage.prototype.readText;
	const opened = gate("release-readback");
	const patched = async function (this: SqlSessionStorage, ...args: Parameters<typeof read>) {
		if (args[0].endsWith("/readback-held.jsonl")) {
			SqlSessionStorage.prototype.readText = read;
			held("readback");
			await opened.promise;
		}
		return read.apply(this, args);
	};
	SqlSessionStorage.prototype.readText = patched as typeof read;
}

/** See `hold-failed-readback` in the module doc. */
function armFailedReadbackHold(match: string): void {
	const read = SqlSessionStorage.prototype.readText;
	const opened = gate("release-failed-readback");
	const patched = async function (this: SqlSessionStorage, ...args: Parameters<typeof read>) {
		if (!args[0].endsWith(match)) return read.apply(this, args);
		SqlSessionStorage.prototype.readText = read;
		held("failed-readback");
		await opened.promise;
		setTimeout(() => held("failed-readback-thrown"), 0);
		throw new Error(`fixture fault: the read of ${args[0]} was lost`);
	};
	SqlSessionStorage.prototype.readText = patched as typeof read;
}

/** See `hold-shown-readback` in the module doc. */
function armShownReadbackHold(match: string): void {
	const read = SqlSessionStorage.prototype.readText;
	const opened = gate("release-shown-readback");
	let fired = false;
	const patched = async function (this: SqlSessionStorage, ...args: Parameters<typeof read>) {
		const answer = await read.apply(this, args);
		if (fired || !args[0].endsWith(match)) return answer;
		fired = true;
		SqlSessionStorage.prototype.readText = read;
		held("shown-readback");
		await opened.promise;
		return answer;
	};
	SqlSessionStorage.prototype.readText = patched as typeof read;
}

/** See `say-reads` in the module doc. */
function armReadNotices(match: string): void {
	const read = SqlSessionStorage.prototype.readText;
	let count = 0;
	const patched = async function (this: SqlSessionStorage, ...args: Parameters<typeof read>) {
		if (!args[0].endsWith(match)) return read.apply(this, args);
		const n = ++count;
		try {
			return await read.apply(this, args);
		} finally {
			held(`read-${n}`);
		}
	};
	SqlSessionStorage.prototype.readText = patched as typeof read;
	const calls = ["writeTextAtomic", "writeLinesAtomic", "openWriter"] as const;
	for (const call of calls) {
		const original = Reflect.get(SqlSessionStorage.prototype, call) as unknown;
		if (typeof original !== "function") continue;
		let writes = 0;
		const noticed = function (this: SqlSessionStorage, ...args: unknown[]): unknown {
			const answer: unknown = original.apply(this, args);
			if (typeof args[0] !== "string" || !args[0].endsWith(match)) return answer;
			const name = `${call}-${++writes}`;
			if (answer instanceof Promise) void answer.finally(() => held(name)).catch(() => undefined);
			else held(name);
			return answer;
		};
		Reflect.set(SqlSessionStorage.prototype, call, noticed);
	}
}

/** See `hold-renames` in the module doc. */
function armRenameHolds(match: string): void {
	const rename = SqlSessionStorage.prototype.renameNoReplace;
	let count = 0;
	SqlSessionStorage.prototype.renameNoReplace = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof rename>
	): Promise<void> {
		const [from, to] = args;
		if (!from.endsWith(match) && !to.endsWith(match)) return rename.apply(this, args);
		const n = ++count;
		held(`rename-${n}`);
		await gate(`release-rename-${n}`).promise;
		try {
			return await rename.apply(this, args);
		} finally {
			held(`rename-${n}-settled`);
		}
	};
}

/** See `hold-rename-answers` in the module doc. */
function armRenameAnswerHolds(match: string): void {
	const rename = SqlSessionStorage.prototype.renameNoReplace;
	let count = 0;
	SqlSessionStorage.prototype.renameNoReplace = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof rename>
	): Promise<void> {
		const [from, to] = args;
		if (!from.endsWith(match) && !to.endsWith(match)) return rename.apply(this, args);
		const n = ++count;
		await rename.apply(this, args);
		held(`rename-answer-${n}`);
		const answered = gate(`release-rename-answer-${n}`).promise.then(() => false);
		const lost = gate(`release-rename-answer-lost-${n}`).promise.then(() => true);
		if (await Promise.race([answered, lost])) {
			throw new Error(`fixture fault: the reply to the rename of ${from} was lost after the store renamed it`);
		}
	};
}

/** See `unresolved-drops` in the module doc. */
function armUnresolvedDrops(match: string): void {
	let released = false;
	void gate("release-unresolved-drops").promise.then(() => (released = true));
	const faulted = (path: string | undefined): boolean => !released && path !== undefined && path.includes(match);
	const unlink = SqlSessionStorage.prototype.unlink;
	SqlSessionStorage.prototype.unlink = async function (this: SqlSessionStorage, path: string): Promise<void> {
		if (faulted(path)) throw new Error(`fixture fault: the store was unreachable before it deleted ${path}`);
		return unlink.call(this, path);
	};
	const remove = SqlSessionStorage.prototype.deleteSessionWithArtifacts;
	SqlSessionStorage.prototype.deleteSessionWithArtifacts = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof remove>
	): Promise<void> {
		if (faulted(args[0])) throw new Error(`fixture fault: the store was unreachable before it deleted ${args[0]}`);
		return remove.apply(this, args);
	};
	const refresh = SqlSessionStorage.prototype.refresh;
	SqlSessionStorage.prototype.refresh = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof refresh>
	): Promise<void> {
		if (args[0]?.paths?.some(faulted)) {
			throw new Error("fixture fault: the store could not read the dropped session");
		}
		return refresh.apply(this, args);
	};
	const load = SqlSessionStorage.prototype.load;
	SqlSessionStorage.prototype.load = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof load>
	): Promise<void> {
		if (args[0]?.paths?.some(faulted)) throw new Error("fixture fault: the store could not load the dropped session");
		return load.apply(this, args);
	};
	const exists = SqlSessionStorage.prototype.exists;
	SqlSessionStorage.prototype.exists = async function (this: SqlSessionStorage, path: string): Promise<boolean> {
		if (faulted(path)) throw new Error(`fixture fault: the store could not read ${path}`);
		return exists.call(this, path);
	};
	const read = SqlSessionStorage.prototype.readText;
	const patched = async function (this: SqlSessionStorage, ...args: Parameters<typeof read>) {
		if (faulted(args[0])) throw new Error(`fixture fault: the store could not read ${args[0]}`);
		return read.apply(this, args);
	};
	SqlSessionStorage.prototype.readText = patched as typeof read;
}

/** The store's protected scan of the work open on some sessions, which `drainSessions` repeats. */
type OpenWork = (this: SqlSessionStorage, files: readonly string[]) => Promise<void>[];

/** See `hold-scan` in the module doc. */
function armScanHold(): void {
	const openWork = Reflect.get(SqlSessionStorage.prototype, "_openWork") as OpenWork;
	const first = gate("release-scan-first");
	const second = gate("release-scan-second");
	let firstHeld = false;
	let secondHeld = false;
	Object.defineProperty(SqlSessionStorage.prototype, "_openWork", {
		value(this: SqlSessionStorage, files: readonly string[]): Promise<void>[] {
			const open = openWork.call(this, files);
			if (!firstHeld && files.includes("/scan/first.jsonl")) {
				firstHeld = true;
				held("scan-first");
				open.push(first.promise);
			} else if (firstHeld && !secondHeld && files.includes("/scan/second.jsonl")) {
				secondHeld = true;
				held("scan-second");
				open.push(second.promise);
			}
			return open;
		},
		configurable: true,
		writable: true,
	});
}

// The entry reads its own messages with `port.on("message", ...)`; a second listener there gets them too.
parentPort?.on("message", (message: unknown) => {
	const data = message as Partial<StorageThreadFaultMessage> | null;
	if (!data || typeof data !== "object" || data.type !== "test-storage-thread-fault") return;
	const fault = data.fault;
	if (fault === "adoption") armAdoptionFault();
	else if (fault === "hold-drain") armDrainHold();
	else if (fault === "release-drain") drainGate?.resolve();
	else if (fault === "refuse-drain" || fault === "refuse-drain-frozen")
		armDrainRefusal(fault === "refuse-drain-frozen");
	else if (fault === "refuse-exit-drain") armDrainRefusal(false, true);
	else if (fault === "refuse-during-release") armRefusalDuringRelease();
	else if (fault === "hold-writer-flush") armWriterFlushHold();
	else if (fault === "release-writer-flush") writerFlushGate?.resolve();
	else if (fault === "refuse-writer-append") armWriterAppendRefusal();
	else if (fault === "refuse-unlink") armUnlinkRefusal();
	else if (fault === "delete-then-fail") armDeleteThenFail();
	else if (fault === "refuse-drop-read" || fault === "refuse-drop-reads")
		armDropReadRefusal(fault === "refuse-drop-reads");
	else if (fault === "hold-path-drain-refusal") armPathDrainRefusal();
	else if (fault === "hold-release") armReleaseHold();
	else if (fault === "hold-publish") armPublishHold();
	else if (fault === "hold-scan") armScanHold();
	else if (fault === "refuse-adoptions") armAdoptionRefusals();
	else if (fault === "undecided-unlinks") armUndecidedUnlinks();
	else if (fault === "hold-marked-publishes") armMarkedPublishHolds();
	else if (fault === "hold-takeover-write") armTakeoverWriteHold();
	else if (fault === "hold-readback") armReadbackHold();
	else if (fault === "hold-failed-readback") armFailedReadbackHold(data.match ?? "/readback-held.jsonl");
	else if (fault === "say-reads") armReadNotices(data.match ?? "/readback-held.jsonl");
	else if (fault === "hold-shown-readback") armShownReadbackHold(data.match ?? "/readback-held.jsonl");
	else if (fault === "hold-renames") armRenameHolds(data.match ?? "/renamed-held.jsonl");
	else if (fault === "hold-rename-answers") armRenameAnswerHolds(data.match ?? "/renamed-held.jsonl");
	else if (fault === "unresolved-drops") armUnresolvedDrops(data.match ?? "/unresolved-drop-");
	else if (fault !== undefined && fault.startsWith("release-")) gate(fault).resolve();
	else {
		const reason = new Error(`fixture fault: ${fault}`);
		void Promise.reject(fault === "rejection-expected" ? postmortem.markExpectedCleanupError(reason) : reason);
	}
	parentPort?.postMessage({ type: "test-storage-thread-fault-armed", fault });
});

// The `state` command (see the module doc): the thread's heap after a full collection, read in the thread.
parentPort?.on("message", (message: unknown) => {
	if (typeof message !== "object" || message === null) return;
	if (Reflect.get(message, "type") !== "test-storage-thread-state") return;
	Bun.gc(true);
	const { heapSize, objectCount, objectTypeCounts } = heapStats();
	// The entry's own count of the records it keeps, where it exports one (looked up now: not every entry has it).
	const counter = Reflect.get(threadEntry, "storageThreadCounts");
	const counts: unknown = typeof counter === "function" ? counter() : undefined;
	parentPort?.postMessage({
		type: "test-storage-thread-state-answer",
		heapSize,
		objectCount,
		objectTypeCounts,
		counts,
	});
});
