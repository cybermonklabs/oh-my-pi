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
 * - `hold-takeover-write`: the next atomic write with a stated size of a path that ends in `/takeover-held.jsonl`
 *   (a takeover's write of a dead client's entries: the row's other writes of that path state none) waits until
 *   `release-takeover-write` (`takeover-write` held), and says once the store's write settled
 *   (`takeover-write-settled` held). From then on, each atomic write of that path with no stated size (another
 *   client's) says when the store starts it (`live-write` held) and when it settled (`live-write-settled` held).
 * - `hold-readback`: the next read of a path that ends in `/readback-held.jsonl` waits until `release-readback`
 *   before the store runs it (`readback` held).
 * Each wait says it started with `{ type: "test-storage-thread-held", what }`.
 *
 * Not ported from E9: its faults for the drain-wait notices (`say-drains`, `store-says-drains`) and the store's
 * `refusedWrites` list; the join's thread has neither.
 */
import { parentPort } from "node:worker_threads";
import type { SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
// The thread entry itself, which serves as in production.
import "@oh-my-pi/pi-coding-agent/session/storage-thread-entry";
import { ClientSpool } from "@oh-my-pi/pi-coding-agent/session/storage-thread-spool";
import { postmortem } from "@oh-my-pi/pi-utils";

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
	| "release-readback";

/** The message a row sends to arm a fault. */
export interface StorageThreadFaultMessage {
	readonly type: "test-storage-thread-fault";
	readonly fault: StorageThreadFault;
}

/** The next adoption throws, once: `adopt` reads the pending count outside its `try`. */
function armAdoptionFault(): void {
	const pendingCount = ClientSpool.prototype.pendingCount;
	let thrown = false;
	ClientSpool.prototype.pendingCount = function (this: ClientSpool, path: string): number {
		if (!thrown) {
			thrown = true;
			ClientSpool.prototype.pendingCount = pendingCount;
			throw new Error(`fixture fault: the adoption of ${path} failed`);
		}
		return pendingCount.call(this, path);
	};
}

/** See `refuse-adoptions` in the module doc. */
function armAdoptionRefusals(): void {
	ClientSpool.prototype.settle = async (_store: unknown, path: string): Promise<never> => {
		throw new Error(`fixture fault: the store refused the adoption of ${path}`);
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
	const write = SqlSessionStorage.prototype.writeTextAtomic;
	const opened = gate("release-takeover-write");
	let takeoverHeld = false;
	SqlSessionStorage.prototype.writeTextAtomic = async function (
		this: SqlSessionStorage,
		...args: Parameters<typeof write>
	): Promise<void> {
		const [path, , options] = args;
		if (!path.endsWith("/takeover-held.jsonl")) return write.apply(this, args);
		const sized = options?.expectedSize !== undefined;
		const step = sized && !takeoverHeld ? "takeover-write" : sized ? undefined : "live-write";
		if (step === undefined) return write.apply(this, args);
		held(step);
		if (step === "takeover-write") {
			takeoverHeld = true;
			await opened.promise;
		}
		try {
			return await write.apply(this, args);
		} finally {
			held(`${step}-settled`);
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
	else if (fault !== undefined && fault.startsWith("release-")) gate(fault).resolve();
	else {
		const reason = new Error(`fixture fault: ${fault}`);
		void Promise.reject(fault === "rejection-expected" ? postmortem.markExpectedCleanupError(reason) : reason);
	}
	parentPort?.postMessage({ type: "test-storage-thread-fault-armed", fault });
});
