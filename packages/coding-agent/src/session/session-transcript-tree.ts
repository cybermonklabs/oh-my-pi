/**
 * A session's subagent transcripts nest in its artifacts directory
 * (`<session>/<Id>.jsonl`, `<session>/<Id>/<Id.Sub>.jsonl`, advisors as
 * `__advisor*.jsonl`). Under file storage they are files in that directory;
 * under a key-indexed storage (`session.storage: sql`) they are rows keyed by
 * the same paths, while the directory on disk holds only tool artifacts.
 * Copying, moving, or listing a session's children therefore goes through the
 * storage for the transcripts, whatever the filesystem does with the rest.
 * A key-indexed store keeps keys as given, so a session's own tree there is
 * the keys under its own key's stem as spelled ({@link artifactsKeyPrefix}):
 * the sessions at `target.jsonl`, `./target.jsonl` and the absolute key they
 * resolve to name one directory on disk and each write their new children
 * under their own prefix. A copy or a move takes the key ranges of four
 * spellings of the directory ({@link artifactsTreeStems}): its own, its
 * lexical normalization, its absolute spelling and its path from the cwd; a
 * key under any other spelling of the directory stays where it is. A listing
 * ({@link listTranscriptTree}) walks the directory, as it always has.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { isEnoent, logger, TempDir, toError } from "@oh-my-pi/pi-utils";
import type { SessionStorageFullRead } from "./indexed-session-storage";
import { ARCHIVED_SESSION_SUFFIX } from "./session-archive";
import { SESSION_TITLE_SLOT_BYTES, type SessionHeader } from "./session-entries";
import { adoptedSessionHeader, transcriptByteChunks } from "./session-loader";
import {
	artifactsKeyPrefix,
	artifactsTreeKeys,
	artifactsTreeScope,
	artifactsTreeStems,
	FileSessionStorage,
	LINE_STREAM_CHUNK,
	retryRacedRead,
	type SessionAncestorCondition,
	sessionBodyDigest,
	type SessionBodyFingerprint,
	type SessionStorage,
	type SessionStorageWriter,
	SessionWriteConflictError,
} from "./session-storage";
import { parseTitleSlotFromContent, titleUpdateFromSlot } from "./session-title-slot";

export function artifactsDirectoryFor(sessionFile: string | undefined): string | null {
	if (!sessionFile?.endsWith(".jsonl")) return null;
	return sessionFile.slice(0, -".jsonl".length);
}

/**
 * Every file `storage` holds under `dir` whose name matches `pattern`
 * (default: transcripts, `*.jsonl`), at any depth, in walk order. The walk
 * lists each directory by its resolved path, so a key-indexed storage gives
 * every loaded key, whatever its spelling, whose directory resolves into the
 * tree. A copy and a move select their keys otherwise (see
 * {@link treePlacements}).
 */
export function listTranscriptTree(storage: SessionStorage, dir: string, pattern = "*.jsonl"): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	const walk = (current: string): void => {
		const resolved = path.resolve(current);
		if (seen.has(resolved)) return;
		seen.add(resolved);
		found.push(...storage.listFilesSync(current, pattern));
		for (const name of storage.listDirsSync(current)) walk(path.join(current, name));
	};
	walk(dir);
	return found;
}

/** A transcript a tree operation placed, as `from` → `to`. */
export interface TranscriptPlacement {
	from: string;
	to: string;
	fileIdentity?: fs.Stats;
}

/** File identity survives a same-filesystem rename and ordinary appends. */
export function sameTranscriptFile(left: fs.Stats | undefined, right: fs.Stats | undefined): boolean {
	return (
		left?.isFile() === true &&
		right?.isFile() === true &&
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.birthtimeMs === right.birthtimeMs
	);
}

/**
 * What a copy or a move from `fromDir` to `toDir` takes, each placed under
 * `toDir`. A storage that lists keys by prefix gives the keys of the four
 * ranges {@link artifactsTreeKeys} reads, whichever session's key spells them,
 * each placed by its rest under `toDir`'s own prefix; a draft or draft-only
 * marker the session holds at its own key wins over another spelling's, which
 * stays where it is. File storage walks the directory, as it always has.
 */
function treePlacements(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern: string,
): TranscriptPlacement[] {
	const listUnder = storage.listUnderSync?.bind(storage);
	if (!listUnder) {
		return listTranscriptTree(storage, fromDir, pattern).map(from => ({
			from,
			to: path.join(toDir, path.relative(fromDir, from)),
		}));
	}
	const ownTo = artifactsKeyPrefix(toDir);
	return (
		artifactsTreeKeys(storage, fromDir, prefix => listUnder(prefix, pattern))
			.map(({ key, rest }) => ({ from: key, to: `${ownTo}${rest}` }))
			// A key already where it would go (a move from a relative key onto the absolute key it resolves to) stays.
			.filter(({ from, to }) => from !== to)
	);
}

/**
 * Copy every file the storage holds under `fromDir` whose name matches
 * `pattern` (default: transcripts) to the same relative path under `toDir`:
 * what {@link treePlacements} selects. A key-indexed storage passes `*` so
 * the session's draft row goes too. A file already at the destination wins
 * unless it is an empty journal that the copy can fill with a guarded write.
 * A transcript that cannot be copied does not stop the others: each one is
 * tried, so a failure loses that transcript alone, whatever order the storage
 * lists the tree in, and the failures are thrown once all were tried.
 * Returns the files it copied.
 */
export async function copyTranscriptTree(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern = "*.jsonl",
): Promise<TranscriptPlacement[]> {
	const copied: TranscriptPlacement[] = [];
	// A shared store may hold rows another client committed since this one
	// loaded its view; a tree copy that missed them would drop children. It
	// reads every tree the copy selects from and the destination's.
	await storage.refresh?.(artifactsTreeScope(...artifactsTreeStems(fromDir), toDir));
	const failures: unknown[] = [];
	for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
		try {
			const placed = (await storage.exists(to))
				? to.endsWith(".jsonl") && (await copyTranscriptIfSize(storage, from, to, 0))
				: await copyTranscriptIfSize(storage, from, to, null);
			if (placed) copied.push({ from, to });
		} catch (err) {
			failures.push(err);
		}
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) {
		throw new AggregateError(
			failures,
			`${failures.length} transcripts were not copied: ${failures.map(err => toError(err).message).join("; ")}`,
		);
	}
	return copied;
}

async function copyTranscriptIfSize(
	storage: SessionStorage,
	from: string,
	to: string,
	expectedSize: 0 | null,
): Promise<boolean> {
	try {
		if (expectedSize === 0) {
			if (storage instanceof FileSessionStorage) {
				let repaired: boolean;
				try {
					repaired = await storage.copyIntoEmptyJournal(from, to);
				} catch (err) {
					if (isEnoent(err) && err.path === from) return false;
					throw err;
				}
				if (!repaired && !(await fs.promises.stat(to)).isFile()) {
					throw new Error(`Destination transcript is not a regular file: ${to}`);
				}
				return repaired;
			}
			if (storage.statSync(to).size !== 0) return false;
		}
		// A failed source read must leave the destination untouched.
		await using temp = await TempDir.create();
		const staged = temp.join("journal");
		const before = (await storage.readSpend?.([from]))?.get(from);
		await retryRacedRead(() => pipeline(copySourceChunks(from, storage), fs.createWriteStream(staged)));
		const file = Bun.file(staged);
		if (expectedSize === 0 && file.size === 0) return false;
		const after = before === undefined ? undefined : (await storage.readSpend?.([from]))?.get(from);
		const spendCost = after === before ? after : undefined;
		const options = { expectedSize, spendCost };
		if (storage.writeLinesAtomic) {
			await storage.writeLinesAtomic(to, stagedTranscriptText(staged), options);
		} else {
			await storage.writeTextAtomic(to, await file.text(), options);
		}
		return true;
	} catch (err) {
		if (err instanceof MissingTranscriptSource) return false;
		if (err instanceof SessionWriteConflictError && err.actualSize !== null) return false;
		throw err;
	}
}

class MissingTranscriptSource extends Error {}

async function* copySourceChunks(from: string, storage: SessionStorage): AsyncGenerator<Uint8Array> {
	try {
		yield* transcriptByteChunks(from, storage);
	} catch (err) {
		if (isEnoent(err)) throw new MissingTranscriptSource(`Source transcript disappeared: ${from}`, { cause: err });
		throw err;
	}
}

function* stagedTranscriptText(staged: string): Iterable<string> {
	const fd = fs.openSync(staged, "r");
	try {
		const bytes = Buffer.allocUnsafe(LINE_STREAM_CHUNK);
		const decoder = new TextDecoder();
		for (let read = fs.readSync(fd, bytes); read > 0; read = fs.readSync(fd, bytes)) {
			yield decoder.decode(bytes.subarray(0, read), { stream: true });
		}
		yield decoder.decode();
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Copy `from` to `to` chunk by chunk, appending through a writer in batches of
 * whole lines of about {@link LINE_STREAM_CHUNK}, so a transcript on a store that
 * reads in chunks (file, SQL and Redis storage) is never held whole (a line at
 * most), and a store that yields a chunk per stored part (SQL: about one per
 * line) is not appended to once per part; a store without chunked reads (an SDK
 * store) yields its text as one chunk, which is appended whole. A title slot at its
 * head is set on `to` as a whole write would set it. Returns false, leaving
 * nothing at `to`, when `from` is gone; any other failure removes the partial
 * copy and throws. A full rewrite or delete of `from` between two chunks
 * removes the partial copy and copies `from` again from its start, as often
 * as {@link retryRacedRead} allows.
 *
 */
export async function copyTranscript(storage: SessionStorage, from: string, to: string): Promise<boolean> {
	// A key-indexed store opens a writer only on a path it loaded: the destination is loaded by its key first.
	await storage.load?.({ paths: [to] });
	const head = await retryRacedRead(() => copyTranscriptPass(storage, from, to));
	if (head === undefined) return false;
	const title = titleUpdateFromSlot(parseTitleSlotFromContent(head));
	if (title) await storage.updateSessionTitle(to, title);
	return true;
}

/** The destination body this carry last published and a hint about its source. */
export interface CarriedVersion {
	size: number;
	fingerprint: SessionBodyFingerprint;
	/** Journal identity from these same source bytes. A different journal cannot replace this branch. */
	journal: string;
	/** What the source looked like when this body was read from it, for a pass that need not read it again. */
	source?: { size: number; mtimeMs: number };
}

/** A body a carried copy publishes ({@link readCarriedBody}), with the version it will be once published. */
export interface CarriedBody extends CarriedVersion {
	/** Whole records only, so a source read between two appends publishes nothing of its torn last record. */
	body: string;
	parentSession: string | undefined;
}

/**
 * The transcript at `from` as a carried copy would publish it, or `undefined` when it is gone or holds no whole
 * record yet. The body ends at its last *complete* record: a source caught between the two writes of one append
 * ends mid-record, and half a record is not a transcript, so the rest waits for the pass that finds it whole. A
 * final record that is complete but carries no terminal newline is read (a load accepts it, so cutting it would
 * drop a valid entry from every copy) and then **terminated**: the copy is a file another writer appends to, and
 * an append at an unterminated boundary would join its record to the one before it on a single line, which the
 * next load reads as one malformed record. The source's missing newline is the source's business.
 */
export async function readCarriedBody(storage: SessionStorage, from: string): Promise<CarriedBody | undefined> {
	let text: string;
	try {
		text = await storage.readText(from);
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	const terminated = text.lastIndexOf("\n") + 1;
	const tail = text.slice(terminated);
	const body = tail.trim().length > 0 && isCompleteRecord(tail) ? `${text}\n` : text.slice(0, terminated);
	if (!body) return undefined;
	const size = Buffer.byteLength(body, "utf8");
	// The complete body lets header adoption use these exact bytes without reopening the source.
	const header = await adoptedSessionHeader(from, storage, size, body, size);
	if (!header) return undefined;
	return {
		body,
		size,
		fingerprint: carriedFingerprint(body),
		journal: JSON.stringify([header.id, carriedJournalStamp(header)]),
		parentSession: header.parentSession,
	};
}

function carriedFingerprint(body: string): SessionBodyFingerprint {
	return {
		digest: sessionBodyDigest(body),
		title: titleUpdateFromSlot(parseTitleSlotFromContent(body)),
	};
}

/** Whether `line` is a whole record as a load reads one: a JSON value, and not the half of one a torn write left. */
function isCompleteRecord(line: string): boolean {
	try {
		JSON.parse(line);
		return true;
	} catch {
		return false;
	}
}

/** Header fields that distinguish a journal from a replacement reusing its ID. */
export function carriedJournalStamp(header: SessionHeader): string {
	return JSON.stringify([header.timestamp, header.cwd, header.parentSession ?? null]);
}

/**
 * A destination parent backed by the exact stored root bytes and every successful publish below it.
 * The only way to extend it is to publish a direct child while the same write fence checks the whole chain.
 */
export class CarriedDestination {
	private constructor(
		private readonly storage: SessionStorage,
		private readonly parent: SessionAncestorCondition,
		private readonly ancestors: readonly SessionAncestorCondition[],
	) {}

	static async readRoot(
		storage: SessionStorage,
		file: string,
		journal: { id: string; stamp: string },
	): Promise<CarriedDestination | undefined> {
		if (!storage.comparesSessionBody) return undefined;
		let snapshot: string | SessionStorageFullRead;
		try {
			await storage.refresh?.({ paths: [file] });
			snapshot = await storage.readText(file, "stored");
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
		// Hash the exact stored bytes, with any separate title metadata from the same read.
		const text = typeof snapshot === "string" ? snapshot : snapshot.text;
		const size = Buffer.byteLength(text, "utf8");
		const header = await adoptedSessionHeader(file, storage, size, text, size);
		if (!header || header.id !== journal.id || carriedJournalStamp(header) !== journal.stamp) return undefined;
		const title =
			typeof snapshot === "string" ? titleUpdateFromSlot(parseTitleSlotFromContent(text)) : snapshot.title;
		const fingerprint = { digest: sessionBodyDigest(text), title };
		return new CarriedDestination(storage, { path: file, size, fingerprint }, []);
	}

	/**
	 * {@link tryPublishChild}, answering only with the destination it placed, or `undefined` when it placed nothing.
	 */
	async publishChild(
		to: string,
		body: CarriedBody,
		previous: CarriedVersion | null,
	): Promise<CarriedDestination | undefined> {
		const outcome = await this.tryPublishChild(to, body, previous);
		return "placed" in outcome ? outcome.placed : undefined;
	}

	/**
	 * Publish `body` at `to`, a direct child of this destination, and say why when nothing was placed.
	 *
	 * The collector follows directories, so a header naming the root cannot authorize a grandchild at a deeper
	 * path. The store checks each ancestor and the target in the same operation that installs the new bytes.
	 * The title travels in those bytes, also supplying the separately indexed title on keyed stores. An archive of
	 * the same name (`<name>.jsonl.gz`) shares the child's directory and its logical name, and the collector prefers
	 * a live journal to it: an archive there of another journal refuses the publish as an occupied `to` does. That
	 * check runs before the fenced write, as the move's own archive check does.
	 */
	async tryPublishChild(to: string, body: CarriedBody, previous: CarriedVersion | null): Promise<CarryOutcome> {
		if (previous && previous.journal !== body.journal) return { refused: "journal" };
		const stem = artifactsDirectoryFor(this.parent.path);
		if (stem === null) return { refused: "place" };
		const prefix = artifactsKeyPrefix(stem);
		if (!to.startsWith(prefix) || path.basename(to) !== to.slice(prefix.length)) return { refused: "place" };
		const ancestors = [...this.ancestors, this.parent];
		const archive = to.endsWith(".jsonl") ? `${to.slice(0, -".jsonl".length)}${ARCHIVED_SESSION_SUFFIX}` : undefined;
		await this.storage.load?.({ paths: archive === undefined ? [to] : [to, archive] });
		if (archive !== undefined && (await this.storage.exists(archive))) {
			const archived = await readCarriedBody(this.storage, archive).catch(() => undefined);
			if (archived?.journal !== body.journal) return { refused: "destination" };
		}
		try {
			await this.storage.writeTextAtomic(to, body.body, {
				expectedSize: previous?.size ?? null,
				expectedBody: previous?.fingerprint,
				expectedAncestors: ancestors,
			});
		} catch (error) {
			if (!(error instanceof SessionWriteConflictError)) throw error;
			if (ancestors.some(ancestor => ancestor.path === error.path)) return { refused: "ancestor" };
			// The same journal at `to`, written by another writer of it (the child itself, once it followed its parent
			// there): the destination holds this transcript, and nothing of it is lost.
			const held = await readCarriedBody(this.storage, to).catch(() => undefined);
			return { refused: held?.journal === body.journal ? "own" : "destination" };
		}
		return {
			placed: new CarriedDestination(
				this.storage,
				{ path: to, size: body.size, fingerprint: body.fingerprint },
				ancestors,
			),
		};
	}
}

/**
 * What {@link CarriedDestination.tryPublishChild} did: the destination it placed, or why it placed nothing. `journal`:
 * the source is now another journal than the one this carry placed there before, so not this carry's to place.
 * `place`: `to` is no direct child of the destination's own key. `own`: `to` holds this same journal already, from
 * another writer of it. `destination`: `to`, or its archive, holds another journal or another body than the
 * condition named. `ancestor`: an ancestor no longer holds the body the carry read or published, so its chain must be
 * read again.
 */
export type CarryOutcome =
	| { placed: CarriedDestination }
	| { refused: "journal" | "place" | "own" | "destination" | "ancestor" };

/**
 * Copy one pass and return the transcript's head, or `undefined` after a missing source is cleaned up. Publish
 * the spend summary with the last append only when the reads before and after copying agree on a valid cost.
 */
async function copyTranscriptPass(storage: SessionStorage, from: string, to: string): Promise<string | undefined> {
	const decoder = new TextDecoder();
	const sourceSpend = async (): Promise<number | undefined> => (await storage.readSpend?.([from]))?.get(from);
	const before = await sourceSpend();
	let writer: SessionStorageWriter | undefined;
	let head = "";
	let batch = "";
	let copied = 0;
	// Just past the batch's last newline, 0 while it holds none. Only each new chunk is searched for it, so a line
	// longer than a batch is not scanned again as each of its chunks arrives.
	let cut = 0;
	try {
		for await (const chunk of copySourceChunks(from, storage)) {
			writer ??= storage.openWriter(to, { flags: "w" });
			copied += chunk.byteLength;
			const text = decoder.decode(chunk, { stream: true });
			if (head.length < SESSION_TITLE_SLOT_BYTES) head += text.slice(0, SESSION_TITLE_SLOT_BYTES - head.length);
			const newline = text.lastIndexOf("\n");
			if (newline !== -1) cut = batch.length + newline + 1;
			batch += text;
			if (batch.length < LINE_STREAM_CHUNK) continue;
			// Whole lines only: a store that records the blobs each append names (SQL storage's references) then
			// finds every reference whole, as a reference never spans lines.
			if (cut === 0) continue;
			await writer.append(batch.slice(0, cut));
			batch = batch.slice(cut);
			cut = 0;
		}
		writer ??= storage.openWriter(to, { flags: "w" });
		batch += decoder.decode();
		const after = before === undefined ? undefined : await sourceSpend();
		const spend = after !== undefined && after === before ? { cost: after, size: copied } : undefined;
		if (batch || spend) await writer.append(batch, spend);
		await writer.close();
		return head;
	} catch (err) {
		if (writer) {
			try {
				await writer.close();
			} catch (error) {
				logger.warn("Failed to close partial transcript copy", { from, to, error: toError(error).message });
			}
			try {
				await storage.unlink(to);
			} catch (error) {
				if (!isEnoent(error)) {
					logger.warn("Failed to remove partial transcript copy", { from, to, error: toError(error).message });
					throw err;
				}
			}
		}
		if (err instanceof MissingTranscriptSource) return undefined;
		throw err;
	}
}

/**
 * Move every file the storage holds under `fromDir` whose name matches
 * `pattern` to the same relative path under `toDir`: what
 * {@link treePlacements} selects. A key-indexed storage passes `*`: it keeps
 * the session's unsent prompt draft (`draft.txt`) beside the subagent
 * transcripts, and no directory move carries its rows. Returns the files it
 * moved, so a later failed step can move them back with
 * {@link restoreTranscripts}. All or nothing: when one move fails, the ones
 * before it are moved back before the error is thrown. A storage with a
 * refusing rename never replaces nor skips a taken destination, whether it
 * was taken before the move, by another client while the move runs, or by an
 * earlier placement of this move (two spellings' children of one name): that
 * move fails with `EEXIST` naming it, so the session's tree never ends up
 * split or holding another session's child. Under file storage the directory
 * move already placed what it could. The recovery sweep takes remaining
 * transcripts with free, authorized destinations, using `allowPlacement`
 * to check ownership against the directory move and earlier recovered files.
 */
export async function moveTranscriptTree(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern = "*.jsonl",
	allowPlacement?: (placement: TranscriptPlacement, recovered: readonly TranscriptPlacement[]) => Promise<boolean>,
): Promise<TranscriptPlacement[]> {
	const moved: TranscriptPlacement[] = [];
	const fileStorage = storage instanceof FileSessionStorage;
	await storage.refresh?.(artifactsTreeScope(...artifactsTreeStems(fromDir), toDir));
	try {
		for (const { from, to } of treePlacements(storage, fromDir, toDir, pattern)) {
			if (!fileStorage && !storage.renameNoReplace && (await storage.exists(to))) continue;
			if (allowPlacement && !(await allowPlacement({ from, to }, moved))) continue;
			storage.ensureDirSync(path.dirname(to));
			// Parent creation follows the first guard. Resample the journals and the
			// alternate archive name before testing the exact destination entry.
			if (allowPlacement && !(await allowPlacement({ from, to }, moved))) continue;
			let fileIdentity: fs.Stats | undefined;
			try {
				if (fileStorage) {
					fileIdentity = fs.lstatSync(from, { throwIfNoEntry: false });
					// Inspect the directory entry itself, after the async ownership check.
					// A dangling symlink is occupied too. The ordinary rename is not atomic with this check.
					if (!fileIdentity || fs.lstatSync(to, { throwIfNoEntry: false })) continue;
				}
				await (storage.renameNoReplace ? storage.renameNoReplace(from, to) : storage.rename(from, to));
			} catch (err) {
				if (isEnoent(err)) continue;
				throw err;
			}
			moved.push(fileIdentity ? { from, to, fileIdentity } : { from, to });
		}
	} catch (err) {
		try {
			await restoreTranscripts(storage, moved);
		} catch (rollbackErr) {
			// Not the move's own error: some transcripts stay at their new paths.
			throw new Error(
				`Failed to move subagent transcripts and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
				{ cause: rollbackErr },
			);
		}
		throw err;
	}
	return moved;
}

/**
 * Move transcripts {@link moveTranscriptTree} moved back to where they were,
 * newest move first. With a refusing rename, a key another client wrote at an
 * old path since is kept: the restore fails with `EEXIST` there, leaving that
 * transcript at its new path.
 */
export async function restoreTranscripts(
	storage: SessionStorage,
	moved: readonly TranscriptPlacement[],
): Promise<void> {
	for (const { from, to } of [...moved].reverse()) {
		await (storage.renameNoReplace ? storage.renameNoReplace(to, from) : storage.rename(to, from));
	}
}
