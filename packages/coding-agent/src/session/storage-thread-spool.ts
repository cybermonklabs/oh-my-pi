/**
 * Entries a subagent worker's sessions made, owned by the session storage thread until it reads them back from the
 * store (option (iii) of the storage-thread design).
 *
 * A worker's `SessionManager` hands every entry to the storage thread with a synchronous call before the entry counts
 * as made ({@link SpoolEntry}; `RemoteSessionStorage.spoolAccept`), held or not, and the thread records each
 * whole-body write the client sends for a spooled path. The thread drops a spooled entry only when its own read of
 * the store shows the entry there, never on the worker's report. When the worker dies, its spool is adopted
 * (`./storage-thread-entry`, `closePeer`): the thread reads the path again and writes what is missing after what the
 * store holds, fenced on the size it read, and retries on a timer while the store refuses.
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
	/** The session was dropped: the drop wins over every write of that path, so nothing was written. */
	| "dropped";

/** The spooled state of one path. */
class PathSpool {
	/** The title slot and header lines, for a file the store does not hold yet. */
	prefix: string | undefined;
	/** Whether the manager would write the file (it holds an assistant message or its file is current). */
	materialize = false;
	/** Whether an entry accepted since the last whole body asked to materialize the file, for an undo of that body. */
	materializeSinceBody = false;
	/** A whole body the client wrote and no read-back has shown yet: the manager's intended content. */
	body: string | undefined;
	/** How to put back what {@link ClientSpool.acceptBody} replaced, while {@link body} is still that body. */
	undoBody: { readonly body: string; readonly undo: () => void } | undefined;
	/** Entries made after {@link body} (or since the spool began) that no read-back has shown yet, in order. */
	entries: SpoolEntry[] = [];
	bytes = 0;
	pruning: Promise<void> | undefined;

	get empty(): boolean {
		return this.body === undefined && this.entries.length === 0;
	}
}

/** The bytes `spool` holds: its body and its entries. */
function spoolBytes(spool: PathSpool): number {
	return spool.entries.reduce((sum, entry) => sum + entry.line.length, spool.body?.length ?? 0);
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

/**
 * Drop from `spool` what `read` shows the store holds. Returns the stored lines and ids, and whether the entries left
 * can follow the stored content: every entry the store holds comes before every entry it lacks, and the first one it
 * lacks names a parent the store holds (or none).
 */
function prune(spool: PathSpool, read: ReadBack): { lines: string[]; follows: boolean; torn: boolean } {
	const { lines, torn } = splitLines(read.text);
	if (spool.body !== undefined && read.text.startsWith(spool.body)) {
		spool.body = undefined;
		// The store holds it: there is nothing left to put back.
		spool.undoBody = undefined;
	}
	if (spool.body !== undefined) return { lines, follows: true, torn: torn !== "" };
	const ids = entryIds(lines);
	let firstMissing = -1;
	let presentAfterMissing = false;
	for (let index = 0; index < spool.entries.length; index++) {
		const present = ids.has(spool.entries[index]!.id);
		if (!present && firstMissing === -1) firstMissing = index;
		else if (present && firstMissing !== -1) presentAfterMissing = true;
	}
	const kept = spool.entries.filter(entry => !ids.has(entry.id));
	spool.bytes = kept.reduce((sum, entry) => sum + entry.line.length, 0);
	spool.entries = kept;
	const first = kept[0];
	const parentKnown = !first || first.parentId === null || ids.has(first.parentId) || lines.length === 0;
	return { lines, follows: !presentAfterMissing && parentKnown, torn: torn !== "" };
}

/** One client's spooled paths; see the module doc. */
export class ClientSpool {
	readonly #paths = new Map<string, PathSpool>();

	/** Record entries the client's manager made on `path`, before the client's call returns. */
	accept(path: string, entries: readonly SpoolEntry[], prefix: string | undefined, materialize: boolean): void {
		let spool = this.#paths.get(path);
		if (!spool) {
			spool = new PathSpool();
			this.#paths.set(path, spool);
		}
		if (prefix !== undefined) spool.prefix = prefix;
		spool.materialize ||= materialize;
		spool.materializeSinceBody ||= materialize;
		for (const entry of entries) {
			spool.entries.push(entry);
			spool.bytes += entry.line.length;
		}
	}

	/** Whether `path` is spooled for this client. */
	has(path: string): boolean {
		return this.#paths.has(path);
	}

	/** Paths whose spool holds something no read-back has shown. */
	pendingPaths(): string[] {
		return [...this.#paths].filter(([, spool]) => !spool.empty).map(([path]) => path);
	}

	/**
	 * The client sent a whole body for a spooled path: it holds every entry made so far, and replaces them. Entries
	 * spooled on another path that this body holds (a manager that moved its session to a sibling) are owned by this
	 * body from now on, until a read-back shows it.
	 */
	acceptBody(path: string, body: string): boolean {
		const spool = this.#paths.get(path);
		if (!spool) return false;
		const undos: (() => void)[] = [];
		const before = { body: spool.body, entries: spool.entries, materialize: spool.materialize };
		// Put back what the body replaced, before every entry accepted since: those follow the body's own entries.
		undos.push(() => {
			spool.body = before.body;
			spool.entries = [...before.entries, ...spool.entries];
			spool.bytes = spoolBytes(spool);
			spool.materialize = before.materialize || spool.materializeSinceBody;
		});
		spool.body = body;
		spool.entries = [];
		spool.bytes = body.length;
		spool.materialize = true;
		spool.materializeSinceBody = false;
		if (this.#paths.size > 1) {
			const carried = entryIds(splitLines(body).lines);
			for (const [other, otherSpool] of this.#paths) {
				if (other === path || otherSpool.entries.length === 0) continue;
				const kept = otherSpool.entries.filter(entry => !carried.has(entry.id));
				if (kept.length === otherSpool.entries.length) continue;
				const prior = otherSpool.entries;
				undos.push(() => this.#putBackCarried(other, otherSpool, prior, carried));
				otherSpool.entries = kept;
				otherSpool.bytes = spoolBytes(otherSpool);
				if (otherSpool.empty) this.#paths.delete(other);
			}
		}
		spool.undoBody = {
			body,
			undo: () => {
				for (const undo of undos.reverse()) undo();
			},
		};
		return true;
	}

	/**
	 * Undo of {@link acceptBody} on another path `other`, whose entries were `prior` when the body took those it
	 * `carried`: those come back, in their place, and every entry the path accepted since stays after them. An entry the
	 * path dropped since (a read-back showed it) stays dropped. The path's spool now may be a new one (the old one
	 * emptied and a later entry made another): the entries go back there.
	 */
	#putBackCarried(
		other: string,
		emptied: PathSpool,
		prior: readonly SpoolEntry[],
		carried: ReadonlySet<string>,
	): void {
		const target = this.#paths.get(other) ?? emptied;
		if (target !== emptied) {
			target.prefix ??= emptied.prefix;
			target.materialize ||= emptied.materialize;
		}
		const now = target.entries;
		const nowIds = new Set(now.map(entry => entry.id));
		const priorIds = new Set(prior.map(entry => entry.id));
		target.entries = [
			...prior.filter(entry => carried.has(entry.id) || nowIds.has(entry.id)),
			...now.filter(entry => !priorIds.has(entry.id)),
		];
		target.bytes = spoolBytes(target);
		this.#paths.set(other, target);
	}

	/**
	 * The store refused the whole body the client sent for `path` with a write conflict: the content it stated is
	 * not the stored one, so the client's writer owns that refusal and nothing may write this body later. Put back
	 * what {@link acceptBody} replaced, before every entry accepted since (on this path and on each path whose entries
	 * the body carried), so an adoption writes the entries the client made, after what the store holds. `false` when
	 * the body is no longer the spooled one (a read-back or a later body replaced it).
	 */
	refuseBody(path: string, body: string): boolean {
		const spool = this.#paths.get(path);
		const undoBody = spool?.undoBody;
		if (!spool || !undoBody || undoBody.body !== body || spool.body !== body) return false;
		spool.undoBody = undefined;
		undoBody.undo();
		if (spool.empty && this.#paths.get(path) === spool) this.#paths.delete(path);
		return true;
	}

	/** Entries still spooled on `path` (a whole body counts as one). */
	pendingCount(path: string): number {
		const spool = this.#paths.get(path);
		return spool ? spool.entries.length + (spool.body === undefined ? 0 : 1) : 0;
	}

	/**
	 * Read `path` back and drop what the store shows, when its spool is past `minBytes` (0: always). A path whose
	 * spool empties is forgotten. Errors are logged; the spool stays.
	 */
	prune(store: SessionStorage, path: string, minBytes = SPOOL_PRUNE_BYTES): Promise<void> {
		const spool = this.#paths.get(path);
		if (!spool || spool.empty || spool.bytes < minBytes) return Promise.resolve();
		if (spool.pruning) return spool.pruning;
		const run = (async () => {
			try {
				prune(spool, await readBack(store, path));
				if (spool.empty && this.#paths.get(path) === spool) this.#paths.delete(path);
			} catch (err) {
				logger.debug("Session storage thread: a spool read-back failed; the entries stay spooled", { path, err });
			} finally {
				spool.pruning = undefined;
			}
		})();
		spool.pruning = run;
		return run;
	}

	/**
	 * One attempt to make the store hold every entry spooled on `path`: read it, drop what it holds, write the rest
	 * after it fenced on the size read, and read it again. Throws when the store refuses (the caller retries).
	 */
	async settle(store: SessionStorage, path: string): Promise<SpoolOutcome> {
		const spool = this.#paths.get(path);
		if (!spool || spool.empty) return "confirmed";
		await spool.pruning;
		const read = await readBack(store, path);
		const { lines, follows, torn } = prune(spool, read);
		if (spool.empty) return "confirmed";
		if (!spool.materialize && read.absent) return "unmaterialized";
		if (!follows || torn) return "diverged";
		let intended: string[];
		if (spool.body !== undefined) intended = [...splitLines(spool.body).lines, ...spool.entries.map(e => e.line)];
		else if (read.absent) {
			if (spool.prefix === undefined) return "diverged";
			intended = [...splitLines(spool.prefix).lines, ...spool.entries.map(e => e.line)];
		} else intended = [...lines, ...spool.entries.map(e => e.line)];
		const expectedSize = read.absent ? null : Buffer.byteLength(read.text, "utf8");
		await (store.writeLinesAtomic
			? store.writeLinesAtomic(path, intended, { expectedSize })
			: store.writeTextAtomic(path, intended.join(""), { expectedSize }));
		// Its own read-back decides, not the write's answer.
		prune(spool, await readBack(store, path));
		if (!spool.empty)
			throw new Error(`session storage thread: ${path} does not hold the adopted entries after the write`);
		return "confirmed";
	}

	/** Forget `path` (its adoption ended). */
	forget(path: string): void {
		this.#paths.delete(path);
	}
}
