import * as path from "node:path";
import { toError } from "@oh-my-pi/pi-utils";
import { type JournalWriteEvidence, JournalWriteRefusedError, refusedAfter } from "./journal-publication";
import {
	directChildKeyName,
	rewriteAbandoned,
	type SessionAppendOptions,
	SessionWriteConflictError,
	type SessionStorage,
	type SessionStorageStat,
	type SessionStorageWriter,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "./session-storage";
import { enoent } from "./session-storage-errors";
import {
	overlayTitleSlotContent,
	overlayTitleSlotPrefix,
	parseTitleSlotFromContent,
	type SessionTitleUpdate,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { purgeDeletedSessionRows } from "./session-db-purge";

export interface SessionStorageIndexEntry {
	path: string;
	size: number;
	mtimeMs: number;
	title?: string;
	titleSource?: SessionTitleUpdate["source"];
	titleUpdatedAt?: string;
}

export interface SessionStorageBackend {
	init(): Promise<void>;
	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>>;
	readFull(path: string): Promise<string | null>;
	readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]>;
	/**
	 * Replace content, atomically rejecting when the shared backend's current
	 * UTF-8 byte length differs from `expectedSize`. `unconfirmed`, when given,
	 * hears a write that returns without proof that it stored `content` (a
	 * conditional write that changed nothing, then found the expected size), so
	 * the write's receipt does not read it as committed.
	 */
	writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
		unconfirmed?: () => void,
	): Promise<void>;
	append(path: string, line: string, mtimeMs: number): Promise<void>;
	updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void>;
	truncate(path: string, mtimeMs: number): Promise<void>;
	remove(paths: string[]): Promise<void>;
	move(src: string, dst: string, mtimeMs: number): Promise<void>;
}

interface IndexEntry {
	size: number;
	mtimeMs: number;
	title?: string;
	titleSource?: SessionTitleUpdate["source"];
	titleUpdatedAt?: string;
	/**
	 * Set on an entry restored after a failed removal: the backend may have
	 * deleted part of the path (Redis deletes the file key before the
	 * metadata), so only a later full write confirms it again.
	 */
	unconfirmed?: true;
}

interface EnqueueOptions {
	trackDrain: boolean;
	/**
	 * Chain on the uncaught per-path pending op so an op queued behind a
	 * failed one fail-fasts instead of running. Only positional publishes
	 * with no backend CAS token (backend.append) opt in: absolute publishes
	 * carry their own backend validation and run to converge (e.g. a
	 * superseding title update over a failed one).
	 */
	abortOnPredecessorFailure?: boolean;
}

/** Optimistic index entry a queued append installed, kept for failure rollback. */
interface IndexAppend {
	mtimeMs: number;
	previous: IndexEntry | undefined;
	/** Set when the queued op removes the path (unlink, delete, rename source). */
	removal?: true;
}

const RESOLVED = Promise.resolve();

function matchesGlob(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
	return name === pattern;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

function normalizeByteLimit(maxBytes: number): number {
	if (!(maxBytes > 0)) return 0;
	return Math.trunc(maxBytes);
}

function uniquePaths(paths: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const path of paths) {
		if (seen.has(path)) continue;
		seen.add(path);
		out.push(path);
	}
	return out;
}
function titleUpdateForIndex(entry: IndexEntry): SessionTitleUpdate | undefined {
	if (!entry.titleUpdatedAt) return undefined;
	return { title: entry.title, source: entry.titleSource, updatedAt: entry.titleUpdatedAt };
}

/**
 * The proof a write that failed before any backend write carried it gives its receipt: it was refused, whatever
 * `cause` (often an earlier write's failure, which the write's own promise keeps failing with) says about others.
 */
function unsentRefusal(path: string, cause: unknown): JournalWriteRefusedError {
	return new JournalWriteRefusedError(`The write to ${path} was not sent: ${toError(cause).message}`, { cause });
}

/** A publish the backend returned from without proof that it stored the body: its receipt stays unresolved. */
function unconfirmedPublish(path: string): Error {
	return new Error(`The backend returned from the write to ${path} without confirming that it stored the body`);
}

export class IndexedSessionStorage implements SessionStorage {
	/**
	 * Sync writes only update {@link #index} and queue the remote publish, so a
	 * caller tracking a durable byte size must wait for {@link drain}.
	 */
	readonly defersSyncPublish = true;
	readonly #backend: SessionStorageBackend;
	readonly #index = new Map<string, IndexEntry>();
	readonly #writers = new Set<IndexedSessionStorageWriter>();
	readonly #pathTails = new Map<string, Promise<void>>();
	readonly #pathPending = new Map<string, Promise<void>>();
	readonly #drainPending = new Set<Promise<void>>();
	/**
	 * Live optimistic index frames per path, oldest first. Every synchronous
	 * index update whose backend op is still queued pushes a frame; settlement
	 * drops it (success) or drops it and every frame queued behind it and
	 * restores the earliest dropped frame's entry (failure). Rolling back to
	 * the last durable entry instead of the immediately previous one keeps a
	 * failed op in a chain from stranding later recovery rewrites on an
	 * unreachable CAS token (rJDg).
	 */
	readonly #pendingFrames = new Map<string, IndexAppend[]>();
	#nextMtimeMs = 0;
	#firstDrainError: Error | undefined;
	#assertExpectedSize(path: string, expectedSize: number | null | undefined): void {
		if (expectedSize === undefined) return;
		const actualSize = this.#index.get(path)?.size ?? null;
		if (actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
	}

	constructor(backend: SessionStorageBackend) {
		this.#backend = backend;
	}

	async initialize(): Promise<void> {
		await this.#backend.init();
		await this.refresh();
	}

	async refresh(): Promise<void> {
		await this.drain();
		const rows = await this.#backend.loadIndex();
		this.#index.clear();
		for (const row of rows) {
			const title = row.titleUpdatedAt
				? { title: row.title, source: row.titleSource, updatedAt: row.titleUpdatedAt }
				: null;
			this.#setIndex(row.path, row.size, row.mtimeMs, title);
		}
	}

	async drain(): Promise<void> {
		// Quiesce EVERY pending backend operation, not just the drain-tracked
		// fire-and-forget publishes: an atomic write whose commit guard passed
		// just before a terminal seal is still on the wire with
		// `trackDrain: false`, and a graceful shutdown (SessionManager.close)
		// must not return while it can still publish under a reopened path.
		while (this.#drainPending.size > 0 || this.#pathPending.size > 0) {
			await Promise.allSettled([...this.#drainPending, ...this.#pathPending.values()]);
		}
		const error = this.#firstDrainError;
		this.#firstDrainError = undefined;
		if (error) throw error;
	}

	ensureDirSync(_dir: string): void {
		// Indexed backends are flat: directories are derived from key prefixes.
	}

	existsSync(path: string): boolean {
		return this.#index.has(path);
	}

	existsConfirmedSync(path: string): boolean {
		const frames = this.#pendingFrames.get(path);
		if (!frames) {
			const entry = this.#index.get(path);
			return entry !== undefined && !entry.unconfirmed;
		}
		// A removal in flight can delete the content before its op settles (Redis deletes the
		// file key before the metadata), so the path is unconfirmed until the removal settles.
		if (frames.some(frame => frame.removal)) return false;
		// The oldest live frame's previous entry is the last state the backend confirmed.
		const confirmed = frames[0]?.previous;
		return confirmed !== undefined && !confirmed.unconfirmed;
	}

	/**
	 * Resolve once the publishes queued for `path` have settled, rejecting when
	 * one failed. The path tail is installed synchronously by `#enqueuePaths`,
	 * so a caller confirming immediately after `writeTextSync` observes its own
	 * write rather than a later one.
	 */
	confirmWrites(path: string): Promise<void> {
		return this.#awaitPath(path);
	}

	/**
	 * Reports to `options.receipt`: refused when the size check denies the write before anything is queued; once
	 * queued, the publish's outcome ({@link JournalWriteEvidence.queued}), unresolved when the backend returned
	 * without proof that it stored the body. A failure while indexing the body (its title slot) leaves it unresolved.
	 */
	writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		const receipt = options?.receipt;
		try {
			this.#assertExpectedSize(path, options?.expectedSize);
		} catch (err) {
			receipt?.refused(err);
			throw err;
		}
		const { mtimeMs, title } = this.#indexWrite(path, content);
		let unconfirmed = false;
		const markUnconfirmed = receipt
			? (): void => {
					unconfirmed = true;
				}
			: undefined;
		const write = this.#enqueuePath(
			path,
			() => this.#backend.writeFull(path, content, mtimeMs, title, options?.expectedSize, markUnconfirmed),
			{ trackDrain: true },
		);
		receipt?.queued(
			write.then(() => {
				if (unconfirmed) throw unconfirmedPublish(path);
			}),
		);
		this.#trackFrame(path, mtimeMs, write);
	}

	async updateSessionTitle(path: string, title: SessionTitleUpdate): Promise<void> {
		await this.#awaitPath(path);
		const previous = this.#index.get(path);
		if (!previous) throw enoent(path);
		const mtimeMs = this.#allocMtimeMs();
		const next = {
			...previous,
			title: title.title,
			titleSource: title.source,
			titleUpdatedAt: title.updatedAt,
			mtimeMs,
		};
		this.#index.set(path, next);
		this.#pushFrame(path, { mtimeMs, previous });
		const pending = this.#enqueuePath(path, () => this.#backend.updateSessionTitle(path, title, mtimeMs), {
			trackDrain: false,
		});
		this.#trackFrame(path, mtimeMs, pending);
		try {
			await pending;
		} catch (err) {
			throw toError(err);
		}
	}

	statSync(path: string): SessionStorageStat {
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		const resolvedDir = path.resolve(dir);
		const out: string[] = [];
		for (const key of this.#index.keys()) {
			const name = directChildKeyName(resolvedDir, key);
			if (name === undefined || !matchesGlob(name, pattern)) continue;
			out.push(key);
		}
		return out;
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.existsSync(path));
	}

	async readText(path: string): Promise<string> {
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		await this.#awaitPath(path);
		const content = await this.#backend.readFull(path);
		if (content === null) throw enoent(path);
		const title = titleUpdateForIndex(entry);
		return title ? overlayTitleSlotContent(content, title) : content;
	}

	async readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const entry = this.#index.get(path);
		if (!entry) throw enoent(path);
		const prefixLimit = normalizeByteLimit(prefixBytes);
		const suffixLimit = normalizeByteLimit(suffixBytes);
		if (prefixLimit === 0 && suffixLimit === 0) return ["", ""];
		await this.#awaitPath(path);
		const [prefix, suffix] = await this.#backend.readSlices(path, prefixLimit, suffixLimit);
		const title = titleUpdateForIndex(entry);
		return [title ? overlayTitleSlotPrefix(prefix, prefixLimit, title) : prefix, suffix];
	}

	async scanLines(path: string, visit: (line: string) => boolean): Promise<void> {
		for (const line of (await this.readText(path)).split("\n")) {
			if (visit(line)) return;
		}
	}

	async writeText(path: string, content: string): Promise<void> {
		await this.#awaitPath(path);
		const { mtimeMs, title } = this.#indexWrite(path, content);
		const pending = this.#enqueuePath(path, () => this.#backend.writeFull(path, content, mtimeMs, title), {
			trackDrain: false,
		});
		this.#trackFrame(path, mtimeMs, pending);
		await pending;
	}

	/**
	 * Reports to `options.receipt` from the write's own evidence: refused when it was denied before anything was
	 * sent (the commit guard, an earlier write on the path that failed while this one waited its turn, the size
	 * check); once queued, the publish's outcome ({@link JournalWriteEvidence.queued}), refused when the commit guard
	 * stopped it as the publish started, unresolved when the backend returned without proof that it stored the body.
	 * A body the backend holds after a failed publish settles the call as done, but leaves the receipt with the
	 * publish's own evidence (refused when its error proves the publish changed nothing): a competitor may have
	 * stored the same bytes, so the bytes prove no commit.
	 */
	async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		const receipt = options?.receipt;
		const commitGuard = options?.commitGuard;
		if (commitGuard && !commitGuard()) {
			receipt?.refused(rewriteAbandoned(path));
			return;
		}
		try {
			await this.#awaitPath(path);
		} catch (err) {
			receipt?.refused(unsentRefusal(path, err));
			throw err;
		}
		// A concurrent flushSync (writeTextSync) may have taken over during the
		// awaitPath yield and bumped the epoch. Re-check before touching the
		// index or enqueueing the backend publish.
		if (commitGuard && !commitGuard()) {
			receipt?.refused(rewriteAbandoned(path));
			return;
		}
		try {
			this.#assertExpectedSize(path, options?.expectedSize);
		} catch (err) {
			receipt?.refused(err);
			throw err;
		}
		const { previous, mtimeMs, title } = this.#indexWrite(path, content);
		let abandoned = false;
		let unconfirmed = false;
		const markUnconfirmed = receipt
			? (): void => {
					unconfirmed = true;
				}
			: undefined;
		try {
			const publication = this.#enqueuePath(
				path,
				async () => {
					// Final guard immediately before the backend actually publishes.
					// If a concurrent writer has advanced the index past our
					// optimistic entry, leave that newer state alone; otherwise
					// restore the pre-write snapshot so readers do not observe a
					// body we never wrote.
					if (commitGuard && !commitGuard()) {
						const current = this.#index.get(path);
						if (current?.mtimeMs === mtimeMs) this.#restoreIndex(path, previous);
						this.#abandonFrame(path, mtimeMs);
						abandoned = true;
						return;
					}
					await this.#backend.writeFull(path, content, mtimeMs, title, options?.expectedSize, markUnconfirmed);
				},
				{ trackDrain: false },
			);
			receipt?.queued(
				publication.then(() => {
					if (abandoned) throw rewriteAbandoned(path);
					if (unconfirmed) throw unconfirmedPublish(path);
				}),
			);
			await publication;
			this.#dropFrame(path, mtimeMs);
		} catch (err) {
			const error = toError(err);
			try {
				if ((await this.#backend.readFull(path)) === content) {
					this.#dropFrame(path, mtimeMs);
					return;
				}
			} catch {
				// Preserve the original write failure; verification was unavailable.
			}
			this.#failFrame(path, mtimeMs);
			throw error;
		}
	}

	async rename(src: string, dst: string): Promise<void> {
		await this.#awaitPath(src);
		await this.#awaitPath(dst);
		const entry = this.#index.get(src);
		if (!entry) throw enoent(src);
		if (src === dst) {
			await this.#enqueuePath(src, () => this.#backend.move(src, dst, entry.mtimeMs), { trackDrain: false });
			return;
		}
		const dstPrevious = this.#index.get(dst);
		this.#index.delete(src);
		this.#index.set(dst, { ...entry });
		this.#pushFrame(src, { mtimeMs: entry.mtimeMs, previous: entry, removal: true });
		this.#pushFrame(dst, { mtimeMs: entry.mtimeMs, previous: dstPrevious });
		try {
			await this.#enqueuePaths([src, dst], () => this.#backend.move(src, dst, entry.mtimeMs), { trackDrain: false });
			this.#dropFrame(src, entry.mtimeMs);
			this.#dropFrame(dst, entry.mtimeMs);
		} catch (err) {
			this.#failFrame(src, entry.mtimeMs);
			this.#failFrame(dst, entry.mtimeMs);
			throw toError(err);
		}
	}

	async unlink(path: string): Promise<void> {
		await this.#awaitPath(path);
		const previous = this.#index.get(path);
		if (!previous) throw enoent(path);
		this.#index.delete(path);
		this.#pushFrame(path, { mtimeMs: previous.mtimeMs, previous, removal: true });
		try {
			await this.#enqueuePath(path, () => this.#backend.remove([path]), { trackDrain: false });
			this.#dropFrame(path, previous.mtimeMs);
		} catch (err) {
			this.#failFrame(path, previous.mtimeMs);
			throw toError(err);
		}
	}

	async deleteSessionWithArtifacts(
		sessionPath: string,
		options?: { historyDbPath?: string; statsDbPath?: string; recapJournalPath?: string },
	): Promise<void> {
		await this.#awaitPath(sessionPath);
		const sessionEntry = this.#index.get(sessionPath);
		if (!sessionEntry) throw enoent(sessionPath);
		// Capture the transcript before removal. History/stats are purged once
		// the transcript is gone (on a successful remove, or after a partial
		// remove that already dropped the transcript), so a remove that failed
		// before touching it does not drop rows for a live session. An
		// unreadable transcript still deletes; its id cannot be resolved.
		let content: string | undefined;
		try {
			content = await this.readText(sessionPath);
		} catch {}

		const artifactsDir = sessionPath.slice(0, -6);
		const prefix = artifactsDir.endsWith("/") ? artifactsDir : `${artifactsDir}/`;
		const paths = [sessionPath];
		for (const key of this.#index.keys()) {
			if (key.startsWith(prefix)) paths.push(key);
		}

		for (const path of paths) await this.#awaitPath(path);

		const previous = new Map<string, IndexEntry>();
		for (const path of paths) {
			const entry = this.#index.get(path);
			if (entry) previous.set(path, entry);
			this.#index.delete(path);
		}
		for (const [path, entry] of previous) {
			this.#pushFrame(path, { mtimeMs: sessionEntry.mtimeMs, previous: entry, removal: true });
		}

		let removeError: Error | undefined;
		try {
			await this.#enqueuePaths(paths, () => this.#backend.remove(paths), { trackDrain: false });
			for (const [path] of previous) this.#dropFrame(path, sessionEntry.mtimeMs);
		} catch (err) {
			for (const [path] of previous) this.#failFrame(path, sessionEntry.mtimeMs);
			removeError = toError(err);
			// A backend that removes the transcript before artifacts or metadata
			// (SQL deletes one path at a time; Redis deletes file keys before
			// metadata) can fail with the transcript already gone. A later retry
			// cannot read its id back, so purge with the captured content once the
			// backend confirms the transcript is gone.
			let transcriptGone = false;
			try {
				transcriptGone = (await this.#backend.readFull(sessionPath)) === null;
			} catch {}
			if (!transcriptGone) throw removeError;
		}

		// Best-effort: a busy dashboard store never fails the delete itself.
		try {
			purgeDeletedSessionRows(sessionPath, {
				content,
				historyDbPath: options?.historyDbPath,
				statsDbPath: options?.statsDbPath,
				recapJournalPath: options?.recapJournalPath,
			});
		} catch {}
		if (removeError) throw removeError;
	}

	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		const writer = new IndexedSessionStorageWriter(this, path, options);
		this.#writers.add(writer);
		return writer;
	}

	_writerClosed(writer: IndexedSessionStorageWriter): void {
		this.#writers.delete(writer);
	}

	_truncateForWriter(path: string): number {
		const mtimeMs = this.#allocMtimeMs();
		this.#pushFrame(path, { mtimeMs, previous: this.#index.get(path) });
		this.#setIndex(path, 0, mtimeMs, null);
		return mtimeMs;
	}

	_queueTruncate(path: string, mtimeMs: number, getError?: () => Error | undefined): Promise<void> {
		const tracked = this.#enqueuePath(
			path,
			async () => {
				const error = getError?.();
				if (error) throw error;
				await this.#backend.truncate(path, mtimeMs);
			},
			{ trackDrain: true },
		);
		this.#trackFrame(path, mtimeMs, tracked);
		return tracked;
	}

	_appendForWriter(path: string, line: string): IndexAppend {
		const mtimeMs = this.#allocMtimeMs();
		const previous = this.#index.get(path);
		const size = (previous?.size ?? 0) + byteLength(line);
		this.#setIndex(path, size, mtimeMs);
		return { mtimeMs, previous };
	}

	/**
	 * Queue `line`'s backend append behind the path's earlier operations. `receipt` follows the line's publish
	 * ({@link JournalWriteEvidence.queued}), except that a line that fails before the backend append carried it (an
	 * earlier write on the path failed, or its writer did) settles it refused with its own
	 * {@link JournalWriteRefusedError}: the line's promise keeps the error it fails with, which may be another
	 * write's.
	 */
	_queueAppend(
		path: string,
		line: string,
		append: IndexAppend,
		getError?: () => Error | undefined,
		receipt?: JournalWriteEvidence,
	): Promise<void> {
		const { mtimeMs } = append;
		this.#pushFrame(path, append);
		// Whether the backend append carrying the line has started: a line that fails before it never reached the
		// backend, so its failure proves it changed nothing.
		let sent = false;
		const tracked = this.#enqueuePath(
			path,
			async () => {
				const error = getError?.();
				if (error) throw error;
				sent = true;
				await this.#backend.append(path, line, mtimeMs);
			},
			{ trackDrain: true, abortOnPredecessorFailure: true },
		);
		this.#trackFrame(path, mtimeMs, tracked);
		receipt?.queued(
			tracked.catch(err => {
				throw sent ? err : unsentRefusal(path, err);
			}),
		);
		return tracked;
	}

	#restoreIndex(path: string, entry: IndexEntry | undefined): void {
		if (entry) {
			this.#index.set(path, entry);
		} else {
			this.#index.delete(path);
		}
	}

	#setIndex(
		path: string,
		size: number,
		mtimeMs: number,
		title: SessionTitleUpdate | null | undefined = undefined,
	): void {
		const current = title === undefined ? this.#index.get(path) : undefined;
		this.#index.set(path, {
			size,
			mtimeMs,
			title: title === undefined ? current?.title : (title?.title ?? undefined),
			titleSource: title === undefined ? current?.titleSource : (title?.source ?? undefined),
			titleUpdatedAt: title === undefined ? current?.titleUpdatedAt : (title?.updatedAt ?? undefined),
			// An append extends the current content, so it does not restore what a failed removal deleted.
			...(current?.unconfirmed ? { unconfirmed: true } : {}),
		});
		if (mtimeMs > this.#nextMtimeMs) this.#nextMtimeMs = mtimeMs;
	}

	#allocMtimeMs(): number {
		const now = Date.now();
		const next = now > this.#nextMtimeMs ? now : this.#nextMtimeMs + 1;
		this.#nextMtimeMs = next;
		return next;
	}

	#enqueuePath(path: string, task: () => Promise<void>, options: EnqueueOptions): Promise<void> {
		return this.#enqueuePaths([path], task, options);
	}

	/**
	 * Index `content` at `path` optimistically under a fresh mtime and queue its frame; returns the entry it
	 * replaced, the mtime and the title slot update the backend publish carries.
	 */
	#indexWrite(
		path: string,
		content: string,
	): { previous: IndexEntry | undefined; mtimeMs: number; title: SessionTitleUpdate | undefined } {
		const previous = this.#index.get(path);
		const mtimeMs = this.#allocMtimeMs();
		const title = titleUpdateFromSlot(parseTitleSlotFromContent(content));
		this.#setIndex(path, byteLength(content), mtimeMs, title ?? null);
		this.#pushFrame(path, { mtimeMs, previous });
		return { previous, mtimeMs, title };
	}

	#pushFrame(path: string, frame: IndexAppend): void {
		const frames = this.#pendingFrames.get(path);
		if (frames) frames.push(frame);
		else this.#pendingFrames.set(path, [frame]);
	}

	/** Remove the frame queued at `mtimeMs`; returns it with the frame queued after it, or undefined when none is. */
	#dropFrame(path: string, mtimeMs: number): { frame: IndexAppend; next: IndexAppend | undefined } | undefined {
		const frames = this.#pendingFrames.get(path);
		if (!frames) return undefined;
		const index = frames.findIndex(frame => frame.mtimeMs === mtimeMs);
		if (index < 0) return undefined;
		const [frame] = frames.splice(index, 1);
		const next = frames[index];
		if (frames.length === 0) this.#pendingFrames.delete(path);
		return frame ? { frame, next } : undefined;
	}

	/**
	 * Drop the frame of an op that never published. A newer frame was queued
	 * on top of this op's unpublished entry, so it inherits this frame's
	 * previous entry, keeping the oldest live frame's previous durable state.
	 */
	#abandonFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (dropped?.next) dropped.next.previous = dropped.frame.previous;
	}

	/**
	 * Settle a failed optimistic frame. The frame drops; when newer frames
	 * are still live their publishes will converge the backend past this
	 * failure, so the next frame rebases onto this frame's previous instead
	 * of restoring it. When no newer frame lives, restore this frame's
	 * previous unless a newer mutation committed meanwhile: a failure that
	 * settles outside the queue (the atomic write's gated readback) can
	 * land after a newer write committed and dropped its frame, and
	 * restoring then would clobber newer durable state (F1). Index mtimes
	 * are unique per mutation, so a live entry carrying a different mtime
	 * proves a newer commit won; an absent entry (unlink/rename-src
	 * bookkeeping) or our own optimistic entry still restores. Rebased
	 * chains stay exact: the oldest live frame's previous is always
	 * durable state. A failed removal may have deleted part of the path
	 * before it failed, so the entry it hands on is marked unconfirmed.
	 */
	#failFrame(path: string, mtimeMs: number): void {
		const dropped = this.#dropFrame(path, mtimeMs);
		if (!dropped) return;
		const { frame: failed, next } = dropped;
		const previous =
			failed.removal && failed.previous ? { ...failed.previous, unconfirmed: true as const } : failed.previous;
		if (next === undefined) {
			const current = this.#index.get(path);
			if (current === undefined || current.mtimeMs === mtimeMs) this.#restoreIndex(path, previous);
		} else next.previous = previous;
	}

	/**
	 * Settle an optimistic frame when its queued backend op settles: success
	 * drops the frame (its entry is durable), failure folds it via #failFrame.
	 */
	#trackFrame(path: string, mtimeMs: number, tracked: Promise<void>): void {
		void tracked.then(
			() => this.#dropFrame(path, mtimeMs),
			() => this.#failFrame(path, mtimeMs),
		);
	}

	#enqueuePaths(paths: readonly string[], task: () => Promise<void>, options: EnqueueOptions): Promise<void> {
		const unique = uniquePaths(paths);
		// Predecessor choice (rJDg): a positional publish with no backend CAS
		// token (backend.append) chains on the uncaught pending op so it
		// fail-fasts behind a failed op instead of landing on a body the
		// backend never accepted. Absolute publishes carry their own backend
		// validation and chain on the caught tail, so a superseding publish
		// still runs to converge (e.g. a newer title update over a failed one).
		const previous = unique.map(
			path =>
				(options.abortOnPredecessorFailure ? this.#pathPending.get(path) : this.#pathTails.get(path)) ?? RESOLVED,
		);
		const operation = Promise.all(previous).then(task);
		const tracked = operation.catch(err => {
			const error = toError(err);
			if (options.trackDrain && !this.#firstDrainError) this.#firstDrainError = error;
			throw error;
		});
		const tail = tracked.catch(() => {});
		for (const path of unique) {
			this.#pathTails.set(path, tail);
			this.#pathPending.set(path, tracked);
		}
		tail.finally(() => {
			for (const path of unique) {
				if (this.#pathTails.get(path) === tail) this.#pathTails.delete(path);
			}
		});
		tracked
			.finally(() => {
				for (const path of unique) {
					if (this.#pathPending.get(path) === tracked) this.#pathPending.delete(path);
				}
			})
			.catch(() => {});
		tracked.catch(() => {});
		if (options.trackDrain) {
			this.#drainPending.add(tracked);
			tracked
				.finally(() => {
					this.#drainPending.delete(tracked);
				})
				.catch(() => {});
		}
		return tracked;
	}

	#awaitPath(path: string): Promise<void> {
		return this.#pathPending.get(path) ?? RESOLVED;
	}
}

class IndexedSessionStorageWriter implements SessionStorageWriter {
	#storage: IndexedSessionStorage;
	#path: string;
	#closed = false;
	#error: Error | undefined;
	#onError: ((err: Error) => void) | undefined;
	#pendingChain: Promise<void> = Promise.resolve();
	/** Receipts of this writer's lines still queued: {@link close} settles them, since it may never see them land. */
	readonly #pendingReceipts = new Set<JournalWriteEvidence>();

	constructor(
		storage: IndexedSessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	) {
		this.#storage = storage;
		this.#path = path;
		this.#onError = options?.onError;
		if ((options?.flags ?? "a") === "w") {
			const mtimeMs = storage._truncateForWriter(path);
			this.#trackPromise(storage._queueTruncate(path, mtimeMs, () => this.#error));
		}
	}

	#recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	#trackPromise(promise: Promise<void>): Promise<void> {
		const next = this.#pendingChain.then(async () => {
			if (this.#error) throw this.#error;
			try {
				await promise;
			} catch (err) {
				throw this.#recordError(err);
			}
		});
		this.#pendingChain = next.catch(() => {});
		return next;
	}

	appendSync(line: string, options?: SessionAppendOptions): void {
		// Local index is updated immediately; remote publish stays ordered on the
		// path queue. Callers that need remote durability still await append()/flush().
		void this.#queueTracked(line, options?.receipt);
	}

	async append(line: string, options?: SessionAppendOptions): Promise<void> {
		await this.#queueTracked(line, options?.receipt);
	}

	/**
	 * Queue `line` ({@link #queueLine}) with its publish already on the chain {@link close} waits for: the queue's
	 * first mark runs the receipt's `onOutcome`, and a close from there must wait for this line too. A line the
	 * writer refuses throws here, synchronously, as before; its place on the chain settles with nothing to wait for.
	 */
	#queueTracked(line: string, receipt: JournalWriteEvidence | undefined): Promise<void> {
		const queued = Promise.withResolvers<void>();
		// The chain awaits it in turn, which can be after the publish failed: handled here, so that is not an
		// unhandled rejection; the chain still sees it.
		queued.promise.catch(() => {});
		const tracked = this.#trackPromise(queued.promise);
		try {
			queued.resolve(this.#queueLine(line, receipt));
		} catch (err) {
			queued.resolve();
			throw err;
		}
		return tracked;
	}

	/**
	 * Admit `line` and queue its publish; the promise is the line's own outcome. A closed or failed writer, or an
	 * index update that throws before it changes anything, refuses the line. Once queued, `receipt` follows the
	 * line's publish ({@link IndexedSessionStorage._queueAppend}). The writer holds the receipt for {@link close}
	 * before the queue's first mark runs its `onOutcome`, so a close from there abandons this write too.
	 */
	#queueLine(line: string, receipt: JournalWriteEvidence | undefined): Promise<void> {
		let append: IndexAppend;
		try {
			if (this.#closed) throw new Error("Writer closed");
			if (this.#error) throw this.#error;
			append = this.#storage._appendForWriter(this.#path, line);
		} catch (err) {
			// A line not attempted after the writer failed gets its own proof, not the earlier failure's error.
			receipt?.refused(err === this.#error ? refusedAfter(err) : err);
			throw err;
		}
		if (receipt) this.#pendingReceipts.add(receipt);
		let published: Promise<void>;
		try {
			published = this.#storage._queueAppend(this.#path, line, append, () => this.#error, receipt);
		} catch (err) {
			if (receipt) this.#pendingReceipts.delete(receipt);
			throw err;
		}
		if (receipt) {
			const settled = (): void => {
				this.#pendingReceipts.delete(receipt);
			};
			void published.then(settled, settled);
		}
		return published;
	}

	async flush(): Promise<void> {
		if (this.#error) throw this.#error;
		await this.#pendingChain;
		if (this.#error) throw this.#error;
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		// A line still queued may never land while this close waits (a held path queue): its result settles now.
		if (this.#pendingReceipts.size > 0) {
			const closing = new Error(`Session writer for ${this.#path} closed before its write settled`);
			for (const receipt of this.#pendingReceipts) receipt.abandoned(closing);
			this.#pendingReceipts.clear();
		}
		try {
			await this.flush();
		} finally {
			this.#storage._writerClosed(this);
		}
	}

	getError(): Error | undefined {
		return this.#error;
	}
}
