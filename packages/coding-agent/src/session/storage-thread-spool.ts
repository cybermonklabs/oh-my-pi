/**
 * Entries a subagent worker's sessions made, owned by the session storage thread until it reads them back from the
 * store (option (iii) of the storage-thread design).
 *
 * A worker's `SessionManager` hands every entry to the storage thread with a synchronous call before the entry counts
 * as made ({@link SpoolEntry}; `RemoteSessionStorage.spoolAccept`), held or not. The entry stays on the path it was
 * accepted for (its source path) until a read of the store by this thread shows it: on that path, or at the
 * destination of a whole-body write that carried it. Nothing else retires an entry: not the worker's report, not a
 * body the client sends, and not the store's answer to one.
 *
 * Each whole-body write the client sends, synchronous or asynchronous, is an attempt of its own ({@link BodyAttempt}).
 * It records its destination, the spooled entries its body holds (on any path, by reference), the fence and the
 * authorization the client sent it with, and its answer. Only that answer settles it. A refusal retires the attempt
 * and nothing else. Any other answer reads the destination back and retires, from its source path, each entry the
 * attempt carries that the read shows. An attempt whose read fails stays unresolved until a later read of its
 * destination decides it.
 *
 * When the worker dies, its spool is adopted (`./storage-thread-entry`, `closePeer`): the thread waits for the
 * client's attempts, reads each path again and writes the entries still missing after what the store holds, fenced on
 * the size it read, and retries on a timer while the store refuses. The thread never writes a client's body itself: a
 * body runs once, with its caller's fence and authorization, or not at all.
 *
 * A path's spool belongs to one transcript generation of the path (`./storage-thread-entry`, its path records). A drop
 * that removed the transcript ends that generation and closes this client's spool of it ({@link ClientSpool.invalidate}).
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { SessionStorage } from "./session-storage";

/** One entry a client's manager made: its id and parent, and the line the store would hold for it. */
export interface SpoolEntry {
	readonly id: string;
	readonly parentId: string | null;
	readonly line: string;
}

/** What the adoption of one path ended with. */
export type SpoolOutcome =
	/** The store holds every spooled entry (it had them, or the adoption wrote them). */
	| "confirmed"
	/** Nothing to write: the manager would not have made the file yet (no assistant message), and the store has none. */
	| "unmaterialized"
	/** The store holds content the spooled entries cannot follow (another writer changed it): nothing was written. */
	| "diverged"
	/** The store refused every attempt until the adoption stopped (process exit): the entries were not written. */
	| "held"
	/** Another holder took the session's lease over, so this store can never write them: nothing was written. */
	| "lost"
	/** A drop removed the transcript and ended the generation these entries belong to: nothing was written. */
	| "dropped";

/** One client's spooled state of one path, in one transcript generation of the path. */
class PathSpool {
	/** The path's transcript generation when this spool began. */
	readonly generation: number;
	/**
	 * Whether an adoption may make the file from {@link prefix} when the store holds none. Not for a spool that began
	 * with a body the client sent to a path a drop had removed (a recreation): only that body can make the file again.
	 */
	readonly createsFile: boolean;
	/** Set once a drop that removed the transcript ended {@link generation}: nothing more is kept or written here. */
	dropped = false;
	/** The title slot and header lines, for a file the store does not hold yet. */
	prefix: string | undefined;
	/** Whether the manager would write the file (it holds an assistant message or its file is current). */
	materialize = false;
	/** Entries accepted for this path that no read of the store has shown yet, in order. A body attempt never moves them. */
	entries: SpoolEntry[] = [];
	bytes = 0;
	pruning: Promise<void> | undefined;

	constructor(generation: number, createsFile: boolean) {
		this.generation = generation;
		this.createsFile = createsFile;
	}

	get empty(): boolean {
		return this.entries.length === 0;
	}
}

/** The bytes `spool`'s entries hold. */
function spoolBytes(spool: PathSpool): number {
	return spool.entries.reduce((sum, entry) => sum + entry.line.length, 0);
}

/** Bytes a path's spool may hold before a confirmed flush reads the path back to prune it. */
export const SPOOL_PRUNE_BYTES = 256 * 1024;

const isEnoent = (err: unknown): boolean =>
	typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";

/** `text` cut into lines that each keep their newline; a last line without one is returned apart. */
function splitLines(text: string): { lines: string[]; torn: string } {
	const lines: string[] = [];
	let start = 0;
	for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
		lines.push(text.slice(start, end + 1));
		start = end + 1;
	}
	return { lines, torn: text.slice(start) };
}

/** The ids of the entries `lines` hold (a line that is not an entry object is skipped). */
function entryIds(lines: readonly string[]): Set<string> {
	const ids = new Set<string>();
	for (const line of lines) {
		try {
			const value: unknown = JSON.parse(line);
			const id = typeof value === "object" && value !== null ? Reflect.get(value, "id") : undefined;
			if (typeof id === "string") ids.add(id);
		} catch {}
	}
	return ids;
}

/** What one read of a path returned: its text, or that the store holds no such path. */
interface ReadBack {
	readonly text: string;
	readonly absent: boolean;
}

async function readBack(store: SessionStorage, path: string): Promise<ReadBack> {
	try {
		return { text: await store.readText(path), absent: false };
	} catch (err) {
		if (isEnoent(err)) return { text: "", absent: true };
		throw err;
	}
}

/** Drop from `spool` each entry whose id `ids` (a read of the path) holds. */
function dropShown(spool: PathSpool, ids: ReadonlySet<string>): void {
	const kept = spool.entries.filter(entry => !ids.has(entry.id));
	if (kept.length === spool.entries.length) return;
	spool.entries = kept;
	spool.bytes = spoolBytes(spool);
}

/**
 * Drop from `spool` what `read` shows the store holds. Returns the stored lines, and whether the entries left can
 * follow the stored content: every entry the store holds comes before every entry it lacks, and the first one it
 * lacks names a parent the store holds (or none).
 */
function prune(spool: PathSpool, read: ReadBack): { lines: string[]; follows: boolean; torn: boolean } {
	const { lines, torn } = splitLines(read.text);
	const ids = entryIds(lines);
	let firstMissing = -1;
	let presentAfterMissing = false;
	for (let index = 0; index < spool.entries.length; index++) {
		const present = ids.has(spool.entries[index]!.id);
		if (!present && firstMissing === -1) firstMissing = index;
		else if (present && firstMissing !== -1) presentAfterMissing = true;
	}
	dropShown(spool, ids);
	const first = spool.entries[0];
	const parentKnown = !first || first.parentId === null || ids.has(first.parentId) || lines.length === 0;
	return { lines, follows: !presentAfterMissing && parentKnown, torn: torn !== "" };
}

/** How the store answered a whole-body write. */
export type BodyAnswer =
	/** It wrote nothing: a write conflict (the stated content is not the stored one), or the caller's guard stopped it. */
	| "refused"
	/** It says it wrote the body, or it failed in a way only a read can decide. */
	| "answered";

/** The entries one attempt carries from one source path: the path, its spool when the attempt began, the entries. */
interface Carried {
	readonly path: string;
	readonly spool: PathSpool;
	readonly entries: ReadonlySet<SpoolEntry>;
}

/**
 * One whole-body write a client sent: a synchronous one (the store queues its publish) or an asynchronous one. See the
 * module doc. {@link answered} settles once the store answered and the first read of the destination ran;
 * {@link settled} once the attempt is resolved (refused, or read back).
 */
export class BodyAttempt {
	/** The path the body goes to. */
	readonly destination: string;
	/** The destination's transcript generation when the client sent the body. */
	readonly generation: number;
	/** The spooled entries the body holds, by source path: references, so only these entries can be retired. */
	readonly carried: readonly Carried[];
	/** The write's fence as the client sent it: the stored size it expected (`null`: no file), or none. */
	readonly fence: number | null | undefined;
	/** The write's authorization: whether its publish waited on its caller's commit guard (the caller could cancel it). */
	readonly guarded: boolean;
	/** `pending` until the store answers; `unread` once it answered and the read of the destination failed. */
	state: "pending" | "unread" = "pending";
	readonly #answered = Promise.withResolvers<void>();
	readonly #settled = Promise.withResolvers<void>();

	constructor(
		destination: string,
		generation: number,
		carried: readonly Carried[],
		fence: number | null | undefined,
		guarded: boolean,
	) {
		this.destination = destination;
		this.generation = generation;
		this.carried = carried;
		this.fence = fence;
		this.guarded = guarded;
	}

	/** The paths this attempt touches: its destination and each path an entry it carries was accepted for. */
	get paths(): string[] {
		return [...new Set([this.destination, ...this.carried.map(carried => carried.path)])];
	}

	get answered(): Promise<void> {
		return this.#answered.promise;
	}

	get settled(): Promise<void> {
		return this.#settled.promise;
	}

	/** {@link ClientSpool}'s: the store answered, and the first read of the destination ran. */
	markAnswered(): void {
		this.#answered.resolve();
	}

	/** {@link ClientSpool}'s: the attempt is resolved. */
	markSettled(): void {
		this.#answered.resolve();
		this.#settled.resolve();
	}
}

/** One client's spooled paths and its unresolved attempts; see the module doc. */
export class ClientSpool {
	readonly #paths = new Map<string, PathSpool>();
	readonly #attempts = new Set<BodyAttempt>();
	#spooling = false;

	/** Whether the client spools: it said so ({@link announce}), or it spooled an entry. */
	get spooling(): boolean {
		return this.#spooling;
	}

	/** The client says it spools (a worker's client): a drop then closes this spool of the path, spooled or not. */
	announce(): void {
		this.#spooling = true;
	}

	/**
	 * Record entries the client's manager made on `path`, before the client's call returns. `generation` is the path's
	 * transcript generation now. `false`, keeping nothing, when a drop closed this client's spool of the path.
	 */
	accept(
		path: string,
		entries: readonly SpoolEntry[],
		prefix: string | undefined,
		materialize: boolean,
		generation = 0,
	): boolean {
		this.#spooling = true;
		let spool = this.#paths.get(path);
		if (spool?.dropped) return false;
		if (!spool) {
			spool = new PathSpool(generation, true);
			this.#paths.set(path, spool);
		}
		if (prefix !== undefined) spool.prefix = prefix;
		spool.materialize ||= materialize;
		for (const entry of entries) {
			spool.entries.push(entry);
			spool.bytes += entry.line.length;
		}
		return true;
	}

	/** Whether `path` has a spool of this client that a drop has not closed. */
	has(path: string): boolean {
		const spool = this.#paths.get(path);
		return spool !== undefined && !spool.dropped;
	}

	/** Whether this client keeps anything of `path`: a spool, or one a drop closed. */
	holds(path: string): boolean {
		return this.#paths.has(path);
	}

	/** Every path this client keeps anything of (see {@link holds}). */
	keptPaths(): string[] {
		return [...this.#paths.keys()];
	}

	/** Whether a drop closed this client's spool of `path`. */
	isDropped(path: string): boolean {
		return this.#paths.get(path)?.dropped === true;
	}

	/** The transcript generation of this client's spool of `path`, if it has one. */
	generationOf(path: string): number | undefined {
		return this.#paths.get(path)?.generation;
	}

	/** Paths whose spool holds an entry no read has shown. */
	pendingPaths(): string[] {
		return [...this.#paths].filter(([, spool]) => !spool.dropped && !spool.empty).map(([path]) => path);
	}

	/** Entries still spooled on `path`. */
	pendingCount(path: string): number {
		return this.#paths.get(path)?.entries.length ?? 0;
	}

	/** The attempts not yet resolved: in flight, or answered with a read of the destination that failed. */
	unresolved(): BodyAttempt[] {
		return [...this.#attempts];
	}

	/** The unresolved attempts that touch `path` (as destination, or as the source of an entry they carry). */
	attemptsTouching(path: string): BodyAttempt[] {
		return [...this.#attempts].filter(attempt => attempt.paths.includes(path));
	}

	/** Whether an unresolved attempt touches `path`. */
	names(path: string): boolean {
		for (const attempt of this.#attempts) if (attempt.paths.includes(path)) return true;
		return false;
	}

	/**
	 * The client sent a whole body for `destination`, with the fence `fence` and, when `guarded`, its caller's commit
	 * guard: record the attempt. It carries each spooled entry the body holds, on any path, and each stays where it is
	 * until a read shows it (see the module doc). A body for a path a drop closed this spool of begins that path's
	 * generation `generation` here: a recreation, whose file only the body can make. `undefined` when the client does
	 * not spool.
	 */
	stage(
		destination: string,
		body: () => string,
		generation: number,
		fence: number | null | undefined,
		guarded: boolean,
	): BodyAttempt | undefined {
		if (!this.#spooling) return undefined;
		if (this.#paths.get(destination)?.dropped) this.#paths.set(destination, new PathSpool(generation, false));
		const carried: Carried[] = [];
		let ids: Set<string> | undefined;
		for (const [path, spool] of this.#paths) {
			if (spool.entries.length === 0) continue;
			ids ??= entryIds(splitLines(body()).lines);
			const held = spool.entries.filter(entry => ids?.has(entry.id));
			if (held.length > 0) carried.push({ path, spool, entries: new Set(held) });
		}
		const attempt = new BodyAttempt(
			destination,
			this.#paths.get(destination)?.generation ?? generation,
			carried,
			fence,
			guarded,
		);
		this.#attempts.add(attempt);
		return attempt;
	}

	/**
	 * Settle `attempt` by the store's `answer` to it: a refusal resolves it and retires nothing; any other answer
	 * (a rejection too) reads its destination back ({@link reconcile}). Never rejects.
	 */
	async answer(attempt: BodyAttempt, answer: Promise<BodyAnswer>, store: SessionStorage): Promise<void> {
		let answered: BodyAnswer;
		try {
			answered = await answer;
		} catch {
			answered = "answered";
		}
		try {
			if (answered === "refused") this.#resolve(attempt);
			else await this.reconcile(attempt, store);
		} catch (err) {
			logger.debug("Session storage thread: an attempt's read-back failed; its entries stay on their paths", {
				path: attempt.destination,
				err,
			});
		} finally {
			attempt.markAnswered();
		}
	}

	/**
	 * Read `attempt`'s destination, and retire from its source paths each entry it carries that the read shows (and from
	 * the destination's own spool, each entry the read shows). Throws when the read fails: the attempt stays unresolved
	 * (`unread`) for a later read to decide.
	 */
	async reconcile(attempt: BodyAttempt, store: SessionStorage): Promise<void> {
		if (!this.#attempts.has(attempt)) return;
		let read: ReadBack;
		try {
			read = await readBack(store, attempt.destination);
		} catch (err) {
			attempt.state = "unread";
			throw err;
		}
		this.#retireShown(attempt, entryIds(splitLines(read.text).lines));
	}

	/** Retire what `ids`, a read of `attempt`'s destination, shows of the entries it carries; resolve it. */
	#retireShown(attempt: BodyAttempt, ids: ReadonlySet<string>): void {
		for (const { spool, entries } of attempt.carried) {
			const kept = spool.entries.filter(entry => !(entries.has(entry) && ids.has(entry.id)));
			if (kept.length === spool.entries.length) continue;
			spool.entries = kept;
			spool.bytes = spoolBytes(spool);
		}
		const destination = this.#paths.get(attempt.destination);
		if (destination && !destination.dropped) dropShown(destination, ids);
		this.#resolve(attempt);
	}

	#resolve(attempt: BodyAttempt): void {
		this.#attempts.delete(attempt);
		attempt.markSettled();
	}

	/**
	 * Read `path` back and drop what the store shows, when its spool is past `minBytes` (0: always) or an attempt whose
	 * read-back failed goes there (that attempt is decided by this read). Errors are logged; the entries stay.
	 */
	prune(store: SessionStorage, path: string, minBytes = SPOOL_PRUNE_BYTES): Promise<void> {
		const spool = this.#paths.get(path);
		const due = spool !== undefined && !spool.dropped && !spool.empty && spool.bytes >= minBytes;
		if (!due && !this.#unreadAt(path).length) return Promise.resolve();
		if (spool?.pruning) return spool.pruning;
		const run = (async () => {
			try {
				const read = await readBack(store, path);
				const ids = entryIds(splitLines(read.text).lines);
				if (spool && !spool.dropped) dropShown(spool, ids);
				for (const attempt of this.#unreadAt(path)) this.#retireShown(attempt, ids);
			} catch (err) {
				logger.debug("Session storage thread: a spool read-back failed; the entries stay spooled", { path, err });
			} finally {
				if (spool) spool.pruning = undefined;
			}
		})();
		if (spool) spool.pruning = run;
		return run;
	}

	/** The attempts whose read-back failed and that go to `path`. */
	#unreadAt(path: string): BodyAttempt[] {
		return [...this.#attempts].filter(attempt => attempt.state === "unread" && attempt.destination === path);
	}

	/**
	 * One attempt to make the store hold every entry spooled on `path`: read it, drop what it holds, write the rest after
	 * it fenced on the size read and on `mayWrite` (the caller's check, at the store's publish, that nothing was
	 * written to the path since this began), and read it again. Throws when the store refuses (the caller retries).
	 */
	async settle(store: SessionStorage, path: string, mayWrite?: () => boolean): Promise<SpoolOutcome> {
		const spool = this.#paths.get(path);
		if (spool?.dropped) return "dropped";
		if (!spool || spool.empty) return "confirmed";
		await spool.pruning;
		const read = await readBack(store, path);
		const { lines, follows, torn } = prune(spool, read);
		if (spool.dropped) return "dropped";
		if (spool.empty) return "confirmed";
		if (read.absent && !spool.createsFile) return "dropped";
		if (!spool.materialize && read.absent) return "unmaterialized";
		if (!follows || torn) return "diverged";
		let intended: string[];
		if (read.absent) {
			if (spool.prefix === undefined) return "diverged";
			intended = [...splitLines(spool.prefix).lines, ...spool.entries.map(e => e.line)];
		} else intended = [...lines, ...spool.entries.map(e => e.line)];
		const expectedSize = read.absent ? null : Buffer.byteLength(read.text, "utf8");
		let overtaken = false;
		const commitGuard =
			mayWrite &&
			((): boolean => {
				const open = mayWrite();
				overtaken ||= !open;
				return open;
			});
		const options = commitGuard ? { expectedSize, commitGuard } : { expectedSize };
		await (store.writeLinesAtomic
			? store.writeLinesAtomic(path, intended, options)
			: store.writeTextAtomic(path, intended.join(""), options));
		// Its own read-back decides, not the write's answer.
		prune(spool, await readBack(store, path));
		if (!spool.empty) {
			throw new Error(
				overtaken
					? `session storage thread: a write of ${path} came in while the adoption read it; it reads the path again`
					: `session storage thread: ${path} does not hold the adopted entries after the write`,
			);
		}
		return "confirmed";
	}

	/**
	 * A drop removed `path`'s transcript and ended its generation `generation`: this client's spool of it is cleared
	 * and closed, kept as a marker that refuses every later entry of that generation. A client that spools gets the
	 * marker also when it has no spool of the path, since its manager may hold the session. A spool of a later
	 * generation (a recreation after the drop) stays.
	 */
	invalidate(path: string, generation: number): void {
		const spool = this.#paths.get(path);
		if (spool && spool.generation > generation) return;
		if (!spool && !this.#spooling) return;
		const marker = spool ?? new PathSpool(generation, true);
		marker.dropped = true;
		marker.entries = [];
		marker.bytes = 0;
		this.#paths.set(path, marker);
	}

	/** Forget `path` (its adoption ended). */
	forget(path: string): void {
		this.#paths.delete(path);
	}
}
