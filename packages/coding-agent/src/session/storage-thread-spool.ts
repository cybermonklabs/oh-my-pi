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
 * An entry is known by its id within one session only: ids are unique within a session (`./session-migrations`,
 * `generateId`), and a branch copies them into another. So a body carries a spooled entry, and a read retires it, only
 * when the transcript it shows is of the session the entry was spooled for, as the header the manager sent with the
 * path's first entry names it ({@link PathSpool.session}). A read that shows another session's transcript retires
 * nothing, and no adoption writes after it. The line's bytes are not the test: the same session's rewrite stores an
 * entry with the mask of its own time, which need not give the spooled bytes.
 *
 * When the worker dies, its spool is adopted (`./storage-thread-entry`, `closePeer`): the thread waits for the
 * client's attempts, reads each path again and writes the entries still missing after what the store holds, fenced on
 * the size it read, and retries on a timer while the store refuses. The thread never writes a client's body itself: a
 * body runs once, with its caller's fence and authorization, or not at all.
 *
 * A path's spool belongs to one transcript generation of the path (`./storage-thread-entry`, its path records). A drop
 * that removed the transcript ends that generation and closes this client's spool of it ({@link ClientSpool.invalidate}).
 * It stays closed until a read of the path shows the transcript a body of the client made there again (a recreation):
 * the session the body names. The entries the manager makes while that body is unresolved wait with it, apart, and
 * join the path's spool only then; a refusal, or a read that shows anything else, leaves the spool closed and drops
 * them ({@link ClientSpool.stage}).
 */
import { logger } from "@oh-my-pi/pi-utils";
import { SESSION_TITLE_SLOT_ENTRY_TYPE } from "./session-entries";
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
	/**
	 * The session this spool's entries belong to: the one the header the manager sent names, or the one a recreating
	 * body names. `undefined` while no accept carried a header.
	 */
	session: string | undefined;
	/**
	 * Set once a read by this thread showed the path holding this spool's transcript: a later read that finds no file
	 * there finds a removal this thread saw no drop of, which no adoption undoes.
	 */
	seen = false;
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

	constructor(generation: number, createsFile: boolean, session: string | undefined) {
		this.generation = generation;
		this.createsFile = createsFile;
		this.session = session;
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

/**
 * The session `lines` (a transcript, or a body for one) belong to: the id its header names, the first line after the
 * title slot. `undefined` when they open with anything else.
 */
function sessionOf(lines: readonly string[]): string | undefined {
	for (const line of lines) {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			return undefined;
		}
		if (typeof value !== "object" || value === null) return undefined;
		const type = Reflect.get(value, "type");
		if (type === SESSION_TITLE_SLOT_ENTRY_TYPE) continue;
		const id = Reflect.get(value, "id");
		return type === "session" && typeof id === "string" ? id : undefined;
	}
	return undefined;
}

/** The session a transcript's `text` names in its header (see {@link sessionOf}). */
export function transcriptSession(text: string): string | undefined {
	return sessionOf(splitLines(text).lines);
}

/**
 * What one read of a path (or a body) shows: its text and lines, the ids of the entries they hold, and the session
 * its header names; `absent` when the store holds no such path.
 */
interface Shown {
	readonly text: string;
	readonly absent: boolean;
	readonly lines: string[];
	readonly torn: boolean;
	readonly ids: Set<string>;
	readonly session: string | undefined;
}

function show(text: string, absent = false): Shown {
	const { lines, torn } = splitLines(text);
	return { text, absent, lines, torn: torn !== "", ids: entryIds(lines), session: sessionOf(lines) };
}

async function readBack(store: SessionStorage, path: string): Promise<Shown> {
	try {
		return show(await store.readText(path));
	} catch (err) {
		if (isEnoent(err)) return show("", true);
		throw err;
	}
}

/**
 * Whether a transcript whose header names `session` is `spool`'s, of the session its entries belong to: only then
 * does an id there name an entry here (see the module doc). A spool that knows no session takes a transcript at its
 * own path as its own.
 */
function ownTranscript(spool: PathSpool, session: string | undefined): boolean {
	return spool.session === undefined || spool.session === session;
}

/** Drop from `spool` each entry `shown`, a read of its path, holds, when the read shows the spool's transcript. */
function dropShown(spool: PathSpool, shown: Shown): void {
	if (shown.absent || !ownTranscript(spool, shown.session)) return;
	spool.seen = true;
	const kept = spool.entries.filter(entry => !shown.ids.has(entry.id));
	if (kept.length === spool.entries.length) return;
	spool.entries = kept;
	spool.bytes = spoolBytes(spool);
}

/**
 * Drop from `spool` what `read`, a read of its path that shows its transcript, holds. Returns whether the entries left
 * can follow the stored content: every entry the store holds comes before every entry it lacks, and the first one it
 * lacks names a parent the store holds (or none).
 */
function prune(spool: PathSpool, read: Shown): boolean {
	let firstMissing = -1;
	let presentAfterMissing = false;
	for (let index = 0; index < spool.entries.length; index++) {
		const present = read.ids.has(spool.entries[index]!.id);
		if (!present && firstMissing === -1) firstMissing = index;
		else if (present && firstMissing !== -1) presentAfterMissing = true;
	}
	dropShown(spool, read);
	const first = spool.entries[0];
	const parentKnown = !first || first.parentId === null || read.ids.has(first.parentId) || read.lines.length === 0;
	return !presentAfterMissing && parentKnown;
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
	/**
	 * For a body sent to a path a drop closed this client's spool of: the spool of the generation the body would begin,
	 * which keeps the entries the manager makes while the attempt is unresolved, and replaces the closed one only once a
	 * read shows the session the body names at the path ({@link ClientSpool.stage}).
	 */
	readonly recreation: PathSpool | undefined;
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
		recreation: PathSpool | undefined,
	) {
		this.destination = destination;
		this.generation = generation;
		this.carried = carried;
		this.fence = fence;
		this.guarded = guarded;
		this.recreation = recreation;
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
	 * transcript generation now. `false`, keeping nothing, when a drop closed this client's spool of the path and no
	 * body of the client's that may make the file again is unresolved ({@link stage}).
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
		if (spool?.dropped) {
			spool = this.#recreating(path);
			if (!spool) return false;
		}
		if (!spool) {
			spool = new PathSpool(generation, true, undefined);
			this.#paths.set(path, spool);
		}
		if (prefix !== undefined) {
			spool.prefix = prefix;
			spool.session ??= transcriptSession(prefix);
		}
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

	/** Paths whose spool holds an entry no read has shown (also one an unresolved recreating body keeps). */
	pendingPaths(): string[] {
		const paths = new Set(
			[...this.#paths].filter(([, spool]) => !spool.dropped && !spool.empty).map(([path]) => path),
		);
		for (const attempt of this.#attempts) {
			const spool = attempt.recreation;
			if (spool && !spool.dropped && !spool.empty) paths.add(attempt.destination);
		}
		return [...paths];
	}

	/** Entries still spooled on `path` (with a closed spool, those an unresolved recreating body keeps). */
	pendingCount(path: string): number {
		const spool = this.#paths.get(path);
		return (spool?.dropped ? this.#recreating(path) : spool)?.entries.length ?? 0;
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
	 * guard: record the attempt. It carries each spooled entry the body holds, on any path, of the session the body
	 * names (see the module doc), and each stays where it is until a read shows it. A body for a path a drop closed
	 * this spool of may make the file again, as generation `generation`: the spool stays closed, and the entries the
	 * manager makes from now wait with the attempt (shared with every unresolved body of that session there) until a
	 * read of the path shows the session the body names ({@link #reopen}). A body that names none can make nothing
	 * the thread keeps. `undefined` when the client does not spool.
	 */
	stage(
		destination: string,
		body: () => string,
		generation: number,
		fence: number | null | undefined,
		guarded: boolean,
	): BodyAttempt | undefined {
		if (!this.#spooling) return undefined;
		let shown: Shown | undefined;
		const view = (): Shown => (shown ??= show(body()));
		let recreation: PathSpool | undefined;
		if (this.#paths.get(destination)?.dropped) {
			const session = view().session;
			if (session !== undefined) {
				recreation = this.#recreating(destination, session) ?? new PathSpool(generation, false, session);
			}
		}
		const carried: Carried[] = [];
		for (const [path, spool] of this.#paths) {
			if (spool.entries.length === 0) continue;
			// A spool that knows no session is carried only by a body of its own path.
			if (spool.session === undefined && path !== destination) continue;
			if (!ownTranscript(spool, view().session)) continue;
			const held = spool.entries.filter(entry => view().ids.has(entry.id));
			if (held.length > 0) carried.push({ path, spool, entries: new Set(held) });
		}
		const attempt = new BodyAttempt(
			destination,
			recreation?.generation ?? this.#paths.get(destination)?.generation ?? generation,
			carried,
			fence,
			guarded,
			recreation,
		);
		this.#attempts.add(attempt);
		return attempt;
	}

	/**
	 * The spool an unresolved body of this client that may make `path` again keeps (the newest such body's), for a body
	 * naming `session` when given.
	 */
	#recreating(path: string, session?: string): PathSpool | undefined {
		let found: PathSpool | undefined;
		for (const attempt of this.#attempts) {
			const spool = attempt.recreation;
			if (attempt.destination !== path || !spool || spool.dropped) continue;
			if (session === undefined || spool.session === session) found = spool;
		}
		return found;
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
	 * the destination's own spool, each entry the read shows), when the read shows the entries' own session. Throws
	 * when the read fails: the attempt stays unresolved (`unread`) for a later read to decide.
	 */
	async reconcile(attempt: BodyAttempt, store: SessionStorage): Promise<void> {
		if (!this.#attempts.has(attempt)) return;
		let read: Shown;
		try {
			read = await readBack(store, attempt.destination);
		} catch (err) {
			attempt.state = "unread";
			throw err;
		}
		this.#retireShown(attempt, read);
	}

	/** Retire what `shown`, a read of `attempt`'s destination, shows of the entries it carries; resolve it. */
	#retireShown(attempt: BodyAttempt, shown: Shown): void {
		for (const { spool, entries } of attempt.carried) {
			if (shown.absent || !ownTranscript(spool, shown.session)) continue;
			const kept = spool.entries.filter(entry => !(entries.has(entry) && shown.ids.has(entry.id)));
			if (kept.length === spool.entries.length) continue;
			spool.entries = kept;
			spool.bytes = spoolBytes(spool);
		}
		this.#reopen(attempt, shown);
		const destination = this.#paths.get(attempt.destination);
		if (destination && !destination.dropped) dropShown(destination, shown);
		this.#resolve(attempt);
	}

	/**
	 * A recreating `attempt` was read back: only a read that shows the session its body names shows the transcript the
	 * body made, and then the spool it kept (with what the manager made since) replaces the closed one. Anything else,
	 * like a refusal, leaves the spool closed, and what the attempt kept goes with it.
	 */
	#reopen(attempt: BodyAttempt, shown: Shown): void {
		const spool = attempt.recreation;
		if (!spool || spool.dropped || shown.absent || shown.session !== spool.session) return;
		if (!this.#paths.get(attempt.destination)?.dropped) return;
		this.#paths.set(attempt.destination, spool);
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
				if (spool && !spool.dropped) dropShown(spool, read);
				for (const attempt of this.#unreadAt(path)) this.#retireShown(attempt, read);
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
	 * Writes nothing after another session's transcript (`diverged`), and makes no file again where a read showed this
	 * spool's transcript before (`dropped`: a removal this thread saw no drop of).
	 */
	async settle(store: SessionStorage, path: string, mayWrite?: () => boolean): Promise<SpoolOutcome> {
		const spool = this.#paths.get(path);
		if (spool?.dropped) return "dropped";
		if (!spool || spool.empty) return "confirmed";
		await spool.pruning;
		const read = await readBack(store, path);
		if (spool.dropped) return "dropped";
		if (!read.absent && !ownTranscript(spool, read.session)) return "diverged";
		const follows = prune(spool, read);
		if (spool.empty) return "confirmed";
		if (read.absent && (spool.seen || !spool.createsFile)) return "dropped";
		if (!spool.materialize && read.absent) return "unmaterialized";
		if (!follows || read.torn) return "diverged";
		let intended: string[];
		if (read.absent) {
			if (spool.prefix === undefined) return "diverged";
			intended = [...splitLines(spool.prefix).lines, ...spool.entries.map(e => e.line)];
		} else intended = [...read.lines, ...spool.entries.map(e => e.line)];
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
	 * generation (a recreation after the drop) stays. What an unresolved recreating body of that generation or an
	 * earlier one keeps is closed too: the file it made is gone.
	 */
	invalidate(path: string, generation: number): void {
		for (const attempt of this.#attempts) {
			const kept = attempt.recreation;
			if (attempt.destination !== path || !kept || kept.generation > generation) continue;
			kept.dropped = true;
			kept.entries = [];
			kept.bytes = 0;
		}
		const spool = this.#paths.get(path);
		if (spool && spool.generation > generation) return;
		if (!spool && !this.#spooling) return;
		const marker = spool ?? new PathSpool(generation, true, undefined);
		marker.dropped = true;
		marker.entries = [];
		marker.bytes = 0;
		this.#paths.set(path, marker);
	}

	/**
	 * Whether `session`, the session a read of `path` shows, is the one this client's spool of the path belongs to;
	 * `undefined` when the spool knows no session, so nothing proves the transcript there is its own.
	 */
	ownsSession(path: string, session: string | undefined): boolean | undefined {
		const spool = this.#paths.get(path);
		if (spool?.session === undefined) return undefined;
		return spool.session === session;
	}

	/** Forget `path` (its adoption ended). */
	forget(path: string): void {
		this.#paths.delete(path);
	}
}
