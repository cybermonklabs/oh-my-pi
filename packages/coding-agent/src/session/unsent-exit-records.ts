/**
 * Exit records: the transcripts of sessions whose entries the session store had not taken when the process exited,
 * kept on local disk so that the next open of each session stores them.
 *
 * A record has one of two forms. A `tail` holds the lines of the entries past those the store confirmed, as the
 * session's next append would have sent them, and names the stored transcript they follow: its length and header, or
 * its digest when a refused close read it. It is the form wherever the store confirmed the session's first entries
 * under its current entry array, so that an exit writes the few kilobytes a refusal left, not the whole transcript. A
 * `whole` record is what the session would have written whole: the same lines its next whole write would have sent,
 * for a session whose stored beginning is no longer known to be its own, or whose in-place edits of stored lines (or
 * owed whole rewrite) a whole write small enough to keep carries. A larger session that owed a whole rewrite (a new
 * title or header field) keeps a tail that starts with its head: its title slot and header lines, as its whole write
 * would have sent them. A tail that leaves out in-place edits of stored entry lines says so
 * ({@link UnsentRecordSource.editsOwed}): the entries matter more than the edits. Either form is masked by the store
 * mask and followed by one trailer line that names the session, the form, the stored transcript the session last knew
 * ({@link UnsentRecordBasis}), the length of the head, and the body's length and SHA-256. The folder is private to the
 * user (0700) and each record is too (0600); a record is written under a temporary name and renamed once whole, so a
 * record that exists was written to its end. The next open deletes the temporary file of an exit that died while it
 * wrote it.
 *
 * An exit writes the records of the sessions with the fewest entries first, and stops at
 * {@link UNSENT_RECORDS_EXIT_BUDGET_MS}: a record it has no time left for is not kept, its partial file is deleted, and
 * stderr names its session, so that a huge session costs neither the others their records nor the process a kill in
 * the middle of its exit.
 *
 * The next open of the session reads each of its records back in full, checks its length and digest, and takes the
 * session's claim where the store has claims. It writes a whole record over the stored transcript only when the store
 * holds a byte prefix of that body (the writes that landed were this session's own), or exactly the transcript the
 * session last knew (nothing else wrote since): the same rule a held transcript's send follows. It appends a tail only
 * when the store holds exactly the transcript the tail follows, or that transcript and the tails this open stored from
 * earlier records that followed it too (two exits in one outage each keep a tail after the transcript the session
 * loaded), and after it a byte prefix of the tail (the appends that landed were the session's own): the rest of the
 * tail is appended. It then reads the stored transcript back, and
 * deletes the record once the store holds it exactly. A tail with a head gives its head to the session that open
 * loads ({@link KeptHead}), which holds it in memory from its load on, as the session held it when it exited, and owes
 * the whole write that stores it; the record goes once the session holds the head. An open that only reads leaves the
 * record, and the records after it, for an open that writes. A record the store could not take stays: the newest of
 * them that holds a header gives the session that open loads its stop of the request capture, in memory, and only
 * that; its title and the rest of its head wait for the open that stores its entries. A stored transcript that is none
 * of these is another writer's: the record is kept, and the log names it.
 *
 * A session lives in one thread. A subagent worker thread keeps the records of the sessions it runs itself, in the
 * folder the main thread named when it started the thread ({@link unsentRecordsThread}): at its own exit (the main
 * thread retires it, as a process exit's cleanup does, or it crashes), or once the main thread's exit asks it to. The
 * main thread's exit asks every worker thread that has not kept its records yet, keeps its own sessions' meanwhile,
 * and waits for the workers until the exit's time for records runs out, and a short grace after it that lets a worker
 * finish the record window it writes then; then it says what every thread kept. Each thread keeps its sessions once,
 * so no session is kept twice, whichever thread ends first. A worker thread that ran subagents and has not answered
 * by then, because it is busy or the main thread terminated it, may have kept some records: the exit says where they
 * are, and that the entries of its other sessions may be lost.
 *
 * Nothing is kept for an exit that runs no exit step: a SIGKILL, an out-of-memory kill or a power loss. A session that
 * is never opened again keeps its record.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type * as WorkerThreads from "node:worker_threads";
import { type } from "@oh-my-pi/omptype";
import { APP_NAME, isEnoent, logger, postmortem, toError, writeExitStderrLine } from "@oh-my-pi/pi-utils";
import { WORK_SLICE_MS } from "../utils/sliced-work";
import type { SessionHeader } from "./session-entries";
import { readSessionHeaderId, storedTranscriptChunks } from "./session-loader";
import { retryRacedRead, type SessionStorage } from "./session-storage";
import { parseTitleSlotLine, type SessionTitleUpdate, titleUpdateFromSlot } from "./session-title-slot";

/**
 * The stored transcript a record's session last knew: `held`, the exact bytes a refused close read (their length and
 * the stored half of their snapshot fingerprint); `size`, the length the session last stored, under its own header;
 * `absent`, no stored transcript; `unknown`, none of these, so only a stored byte prefix of the body lets it land. A
 * tail follows a `held` or a `size` transcript only.
 */
export type UnsentRecordBasis =
	| { readonly kind: "held"; readonly size: number; readonly storedSha256: string }
	| { readonly kind: "size"; readonly size: number }
	| { readonly kind: "absent" }
	| { readonly kind: "unknown" };

/** A session whose entries the store has not taken, as an exit keeps it. */
export interface UnsentRecordSource {
	readonly sessionFile: string;
	readonly sessionId: string;
	/** `held`: a refused close holds it; `closing`: its close still ran; `refused`: a live session the store refused. */
	readonly reason: "held" | "closing" | "refused";
	/** `whole`: {@link lines} are the session's next whole write; `tail`: the entries past {@link basis}. */
	readonly form: "whole" | "tail";
	readonly basis: UnsentRecordBasis;
	/** Whether a tail leaves out in-place edits of stored entry lines that the session owed. */
	readonly editsOwed: boolean;
	/** How many entries {@link lines} hold: an exit writes the records with the fewest first. */
	readonly entryCount: number;
	/** The lines of the record's body, masked as the store gets them; each ends with a line feed. */
	lines(): Iterable<string>;
	/**
	 * For a tail of a session that owed a whole rewrite: its title slot and header lines, as its whole write would have
	 * sent them, which the record holds before {@link lines}.
	 */
	head?(): Iterable<string>;
	/**
	 * Whether the session's close met another program's write of the session and ended without knowing what the store
	 * holds: the next open finds that program's transcript and keeps the record ({@link ANOTHER_WRITERS}).
	 */
	readonly anotherWriter?: boolean;
}

/** The last line of a record. */
interface UnsentRecordTrailer {
	readonly ompUnsentRecord: 1;
	readonly sessionFile: string;
	readonly sessionId: string;
	readonly reason: UnsentRecordSource["reason"];
	readonly form: UnsentRecordSource["form"];
	readonly basis: UnsentRecordBasis;
	readonly editsOwed: boolean;
	/** How many of the body's first bytes are a tail's head ({@link UnsentRecordSource.head}); 0 without one. */
	readonly headBytes: number;
	readonly bodyBytes: number;
	readonly bodySha256: string;
	readonly pid: number;
	readonly writtenAt: string;
}

const byteCount = "0 <= number.integer <= 9007199254740991";
const sha256Hex = /^[0-9a-f]{64}$/;
/** A trailer line as a record holds it; anything else makes the record no whole one. */
const UnsentRecordTrailerSchema = type({
	ompUnsentRecord: "1",
	sessionFile: "string > 0",
	sessionId: "string",
	reason: "'held' | 'closing' | 'refused'",
	form: "'whole' | 'tail'",
	basis: type({ kind: "'held'", size: byteCount, storedSha256: sha256Hex })
		.or({ kind: "'size'", size: byteCount })
		.or({ kind: "'absent'" })
		.or({ kind: "'unknown'" }),
	editsOwed: "boolean",
	headBytes: byteCount,
	bodyBytes: byteCount,
	bodySha256: sha256Hex,
	pid: "number",
	writtenAt: "string",
});

/** The most a trailer line takes; a session path is the only part of it whose length varies. */
const TRAILER_READ_BYTES = 64 * 1024;
/** How much of a record one read takes. */
const RECORD_WINDOW_BYTES = 1024 * 1024;
/**
 * How long an exit writes records, from its first: 2 s of the 10 s a service manager or `docker stop` leaves between
 * its stop signal and its kill, which the cleanup before the exit step spends too.
 */
export const UNSENT_RECORDS_EXIT_BUDGET_MS = 2_000;
/**
 * How long past the exit's time for records the main thread's exit still waits for a subagent worker thread to say
 * what it kept. The worker stops at the same deadline, but only once the record window ({@link RECORD_WINDOW_BYTES})
 * it writes then is written; it then deletes that unfinished record and answers at once.
 */
const UNSENT_RECORDS_THREAD_GRACE_MS = 250;

/**
 * How long a temporary record file stays unwritten before an open takes it for one that an exit left when it died: far
 * longer than an exit writes, so that a writer whose process id this process cannot see (another pid namespace)
 * keeps its file.
 */
const PARTIAL_UNWRITTEN_MS = 60_000;

/**
 * A clock that gives the event loop a turn once {@link WORK_SLICE_MS} of main-thread time ran since the last one: the
 * next open reads a session's whole stored transcript, and a stored file streams its parts with no turn between them.
 */
function loopTurns(): () => Promise<void> | undefined {
	let since = performance.now();
	return () => {
		if (performance.now() - since < WORK_SLICE_MS) return undefined;
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(() => {
			since = performance.now();
			resolve();
		});
		return promise;
	};
}

/** What a record's log line says of an exit whose time for records ran out while it wrote the record. */
const OUT_OF_TIME = "The exit had no time left to write the record";

/** The exit's time for records ran out while one was written ({@link keepUnsentRecords}). */
class UnsentRecordOutOfTimeError extends Error {
	constructor() {
		super(OUT_OF_TIME);
	}
}

let recordsWritten = 0;

/** The part of a record's name that names its session file, so that an open finds its records without reading others. */
function recordKey(sessionFile: string): string {
	return new Bun.CryptoHasher("sha256").update(sessionFile).digest("hex").slice(0, 32);
}

/** Make `dir` (and its missing parents) a directory only its owner can read, list or write. */
function ensurePrivateDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
	if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

function writeAll(fd: number, bytes: Uint8Array): void {
	let at = 0;
	while (at < bytes.byteLength) at += fs.writeSync(fd, bytes, at, bytes.byteLength - at);
}

/**
 * Write `source` as a record in `dir`, synchronously, as an exit step runs: under a temporary name first, renamed
 * once it is whole and on disk; a tail's head first. Returns the record's path. Past `deadline` (a `Date.now()`
 * value), checked after each full window, it deletes the partial record and throws {@link UnsentRecordOutOfTimeError}.
 */
export function writeUnsentRecord(
	dir: string,
	source: UnsentRecordSource,
	deadline = Number.POSITIVE_INFINITY,
): string {
	ensurePrivateDir(dir);
	const name = `${recordKey(source.sessionFile)}-${Date.now()}-${process.pid}-${recordsWritten++}`;
	const partial = path.join(dir, `${name}.partial`);
	const record = path.join(dir, `${name}.jsonl`);
	const fd = fs.openSync(partial, "wx", 0o600);
	try {
		const hash = new Bun.CryptoHasher("sha256");
		let bodyBytes = 0;
		let pending: string[] = [];
		let pendingBytes = 0;
		const flush = (): void => {
			if (pending.length === 0) return;
			writeAll(fd, Buffer.from(pending.join("")));
			pending = [];
			pendingBytes = 0;
		};
		const add = (line: string): void => {
			const bytes = Buffer.byteLength(line);
			hash.update(line);
			bodyBytes += bytes;
			pending.push(line);
			pendingBytes += bytes;
			if (pendingBytes < RECORD_WINDOW_BYTES) return;
			flush();
			if (Date.now() > deadline) throw new UnsentRecordOutOfTimeError();
		};
		if (source.form === "tail") for (const line of source.head?.() ?? []) add(line);
		const headBytes = bodyBytes;
		for (const line of source.lines()) add(line);
		flush();
		const trailer: UnsentRecordTrailer = {
			ompUnsentRecord: 1,
			sessionFile: source.sessionFile,
			sessionId: source.sessionId,
			reason: source.reason,
			form: source.form,
			basis: source.basis,
			editsOwed: source.editsOwed,
			headBytes,
			bodyBytes,
			bodySha256: hash.digest("hex"),
			pid: process.pid,
			writtenAt: new Date().toISOString(),
		};
		// A line feed before the trailer, so that it is a line of its own whatever the body's last byte is.
		writeAll(fd, Buffer.from(`\n${JSON.stringify(trailer)}\n`));
		fs.fsyncSync(fd);
	} catch (error) {
		fs.closeSync(fd);
		fs.rmSync(partial, { force: true });
		throw error;
	}
	fs.closeSync(fd);
	fs.renameSync(partial, record);
	return record;
}

/** The records of `sessionFile` in `dir`, oldest first. */
export function unsentRecordsOf(dir: string, sessionFile: string): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const prefix = `${recordKey(sessionFile)}-`;
	const order = (name: string): number[] => name.slice(prefix.length, -".jsonl".length).split("-").map(Number);
	return names
		.filter(name => name.startsWith(prefix) && name.endsWith(".jsonl"))
		.sort((a, b) => {
			const [x, y] = [order(a), order(b)];
			for (let i = 0; i < Math.max(x.length, y.length); i++) {
				const d = (x[i] ?? 0) - (y[i] ?? 0);
				if (d !== 0) return d;
			}
			return 0;
		})
		.map(name => path.join(dir, name));
}

/** Whether the process `pid` exists: a signal 0 to one that does not fails with ESRCH. */
function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Delete the temporary record files of `sessionFile` in `dir` that an exit left when it died while it wrote them: their
 * process is gone, and nothing wrote them for {@link PARTIAL_UNWRITTEN_MS}. Never throws.
 */
function deleteDeadPartials(dir: string, sessionFile: string): void {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	const prefix = `${recordKey(sessionFile)}-`;
	for (const name of names) {
		if (!name.startsWith(prefix) || !name.endsWith(".partial")) continue;
		// `${time}-${pid}-${n}` after the key.
		const pid = Number(name.slice(prefix.length).split("-")[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0 || processExists(pid)) continue;
		const file = path.join(dir, name);
		try {
			if (Date.now() - fs.statSync(file).mtimeMs < PARTIAL_UNWRITTEN_MS) continue;
			fs.rmSync(file, { force: true });
			logger.warn("Deleted the partial exit record of a process that died while it wrote it", {
				sessionFile,
				record: file,
			});
		} catch (error) {
			if (!isEnoent(error))
				logger.warn("Could not delete the partial exit record of a process that is gone", {
					record: file,
					error: toError(error).message,
				});
		}
	}
}

/** A record read back in full: its trailer checked against its body's length and SHA-256. */
interface UnsentRecord {
	readonly file: string;
	readonly trailer: UnsentRecordTrailer;
	/**
	 * The body's lines from its byte `from` on, up to its byte `to`, read from the record again at each pass, one
	 * window at a time; the first is the rest of a line when `from` is inside one.
	 */
	lines(from?: number, to?: number): Iterable<Uint8Array>;
	/** Whether the body holds `bytes` at `offset`. */
	holds(fd: number, offset: number, bytes: Uint8Array): boolean;
	/** Whether a character of the body starts at `offset`: no UTF-8 continuation byte is there. */
	startsCharAt(offset: number): boolean;
}

/** Read `file` back in full; a string says why it is no whole record. */
async function readUnsentRecord(file: string): Promise<UnsentRecord | string> {
	const size = fs.statSync(file).size;
	const tailBytes = Math.min(size, TRAILER_READ_BYTES);
	const tail = Buffer.alloc(tailBytes);
	const fd = fs.openSync(file, "r");
	try {
		fs.readSync(fd, tail, 0, tailBytes, size - tailBytes);
	} finally {
		fs.closeSync(fd);
	}
	if (tail[tail.byteLength - 1] !== 0x0a) return "it does not end with a line feed";
	const start = tail.lastIndexOf(0x0a, tail.byteLength - 2);
	if (start === -1) return "it has no trailer line";
	let parsed: unknown;
	try {
		parsed = JSON.parse(tail.subarray(start + 1, tail.byteLength - 1).toString("utf8"));
	} catch {
		return "its trailer is not JSON";
	}
	const trailer = UnsentRecordTrailerSchema(parsed);
	if (trailer instanceof type.errors) return `its trailer is of no known form (${trailer.summary})`;
	// The body, the line feed before the trailer, the trailer and its line feed.
	if (trailer.bodyBytes + 1 + (tail.byteLength - 1 - start) !== size)
		return "its length is not the one its trailer gives";
	const hash = new Bun.CryptoHasher("sha256");
	const reader = Bun.file(file).slice(0, trailer.bodyBytes).stream();
	const turn = loopTurns();
	for await (const chunk of reader) {
		hash.update(chunk);
		await turn();
	}
	if (hash.digest("hex") !== trailer.bodySha256) return "its body is not the one its trailer gives";
	if (trailer.form === "tail" && trailer.basis.kind !== "held" && trailer.basis.kind !== "size")
		return "its tail follows no stored transcript it names";
	if (trailer.headBytes > 0 && trailer.form !== "tail") return "a whole record holds a head";
	if (trailer.headBytes > trailer.bodyBytes) return "its head is longer than its body";
	return {
		file,
		trailer,
		lines: (from = 0, to = trailer.bodyBytes) => ({
			*[Symbol.iterator]() {
				const bodyFd = fs.openSync(file, "r");
				try {
					let at = from;
					let carry: Buffer = Buffer.alloc(0);
					while (at < to) {
						const window = Buffer.alloc(Math.min(RECORD_WINDOW_BYTES, to - at));
						const read = fs.readSync(bodyFd, window, 0, window.byteLength, at);
						if (read === 0) throw new Error(`The record ${file} ended before its body did`);
						at += read;
						const data =
							carry.byteLength > 0 ? Buffer.concat([carry, window.subarray(0, read)]) : window.subarray(0, read);
						let from = 0;
						for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, from)) {
							yield new Uint8Array(data.subarray(from, end + 1));
							from = end + 1;
						}
						carry = Buffer.from(data.subarray(from));
					}
					if (carry.byteLength > 0) yield new Uint8Array(carry);
				} finally {
					fs.closeSync(bodyFd);
				}
			},
		}),
		holds: (bodyFd, offset, bytes) => {
			if (offset + bytes.byteLength > trailer.bodyBytes) return false;
			const mine = Buffer.alloc(bytes.byteLength);
			let read = 0;
			while (read < mine.byteLength) {
				const n = fs.readSync(bodyFd, mine, read, mine.byteLength - read, offset + read);
				if (n === 0) return false;
				read += n;
			}
			return mine.equals(bytes);
		},
		startsCharAt: offset => {
			if (offset >= trailer.bodyBytes) return true;
			const byte = Buffer.alloc(1);
			const bodyFd = fs.openSync(file, "r");
			try {
				fs.readSync(bodyFd, byte, 0, 1, offset);
			} finally {
				fs.closeSync(bodyFd);
			}
			return (byte[0]! & 0xc0) !== 0x80;
		},
	};
}

/**
 * What the store holds at a session's path, against a record's body that starts at its byte `at`: its length, the
 * SHA-256 of all of it and of its first `at` bytes, and whether its bytes from `at` on are a byte prefix of the body.
 */
type StoredAgainstRecord =
	| { readonly kind: "absent" }
	| {
			readonly kind: "present";
			readonly size: number;
			readonly sha256: string;
			readonly baseSha256: string;
			readonly prefix: boolean;
	  };

/**
 * Read the stored transcript at `sessionFile` in parts, comparing its bytes from `at` on with `record`'s body from its
 * byte `bodyAt` on as it goes: `at` and `bodyAt` are 0 for a whole record; for a tail, `at` is the length of the
 * transcript it follows and `bodyAt` the length of its head.
 */
async function readStoredAgainst(
	sessionFile: string,
	storage: SessionStorage,
	record: UnsentRecord,
	at = 0,
	bodyAt = 0,
): Promise<StoredAgainstRecord> {
	try {
		return await retryRacedRead(async () => {
			const turn = loopTurns();
			const hash = new Bun.CryptoHasher("sha256");
			const base = new Bun.CryptoHasher("sha256");
			const bodyFd = fs.openSync(record.file, "r");
			let size = 0;
			let prefix = true;
			try {
				for await (const item of storedTranscriptChunks(sessionFile, storage)) {
					if (!(item instanceof Uint8Array)) continue;
					hash.update(item);
					const inBase = Math.min(item.byteLength, Math.max(0, at - size));
					if (inBase > 0) base.update(item.subarray(0, inBase));
					if (prefix && inBase < item.byteLength)
						prefix = record.holds(bodyFd, bodyAt + size + inBase - at, item.subarray(inBase));
					size += item.byteLength;
					await turn();
				}
			} finally {
				fs.closeSync(bodyFd);
			}
			return { kind: "present", size, sha256: hash.digest("hex"), baseSha256: base.digest("hex"), prefix };
		});
	} catch (error) {
		if (isEnoent(error)) return { kind: "absent" };
		throw error;
	}
}

/** Whether `stored` is the transcript `record`'s session last knew. */
async function storedAsKnown(
	stored: StoredAgainstRecord,
	record: UnsentRecord,
	sessionFile: string,
	storage: SessionStorage,
): Promise<boolean> {
	const { basis, sessionId } = record.trailer;
	if (stored.kind === "absent") return basis.kind === "absent";
	if (basis.kind === "held") return stored.size === basis.size && stored.sha256 === basis.storedSha256;
	if (basis.kind === "size")
		return stored.size === basis.size && (await readSessionHeaderId(sessionFile, storage)) === sessionId;
	return false;
}

/** Whether `stored` is `record`'s body exactly. */
function storedIsBody(stored: StoredAgainstRecord, record: UnsentRecord): boolean {
	return (
		stored.kind === "present" &&
		stored.size === record.trailer.bodyBytes &&
		stored.sha256 === record.trailer.bodySha256
	);
}

/** The log line of a record kept because the stored transcript is another writer's. */
const ANOTHER_WRITERS =
	"Kept an exit record of unsaved session entries: another program wrote the session after they were recorded, so they were not added to it";

/**
 * Write the whole record `record` over the stored transcript at `sessionFile` (see the module's comment). Returns why
 * the record is kept, or `undefined` once the store holds its body.
 */
async function storeWhole(record: UnsentRecord, sessionFile: string, storage: SessionStorage) {
	const stored = await readStoredAgainst(sessionFile, storage, record);
	if (storedIsBody(stored, record)) return undefined;
	const fits =
		(stored.kind === "present" && stored.prefix) || (await storedAsKnown(stored, record, sessionFile, storage));
	if (!fits) return ANOTHER_WRITERS;
	const options = { expectedSize: stored.kind === "present" ? stored.size : null };
	if (storage.writeLinesAtomic) await storage.writeLinesAtomic(sessionFile, record.lines(), options);
	else {
		const text = Buffer.concat([...record.lines()]).toString("utf8");
		await storage.writeTextAtomic(sessionFile, text, options);
	}
	await storage.drain(sessionFile);
	const after = await readStoredAgainst(sessionFile, storage, record);
	return storedIsBody(after, record)
		? undefined
		: "Kept an exit record of unsaved session entries: the store does not hold it after its write";
}

/** A stored transcript by its length and digest: the one a tail this open stored left. */
interface StoredState {
	readonly size: number;
	readonly sha256: string;
}

/**
 * How many bytes of the tail `record` (past its head) the store holds after `basis`, the transcript the tail follows
 * (the record's own, or the one an earlier tail of this open left), with the stored transcript as read; or `undefined`
 * when the stored transcript does not begin with that one (by its digest, or by its length and header), or goes on
 * past it with bytes that do not begin the tail.
 */
async function tailLanded(
	record: UnsentRecord,
	sessionFile: string,
	storage: SessionStorage,
	basis: UnsentRecordBasis = record.trailer.basis,
): Promise<{ landed: number; stored: StoredState } | undefined> {
	const { sessionId, headBytes } = record.trailer;
	if (basis.kind !== "held" && basis.kind !== "size") return undefined;
	const stored = await readStoredAgainst(sessionFile, storage, record, basis.size, headBytes);
	if (stored.kind === "absent" || stored.size < basis.size || !stored.prefix) return undefined;
	const follows =
		basis.kind === "held"
			? stored.baseSha256 === basis.storedSha256
			: (await readSessionHeaderId(sessionFile, storage)) === sessionId;
	return follows
		? { landed: stored.size - basis.size, stored: { size: stored.size, sha256: stored.sha256 } }
		: undefined;
}

/**
 * Append the part of the tail `record` the store does not hold yet to the stored transcript at `sessionFile` (see the
 * module's comment): after the transcript the tail follows, or after `after`, the one an earlier tail of this open
 * that followed the same transcript left. Its head is not appended. Returns why the record is kept, or the stored
 * transcript once the store holds the tail.
 */
async function storeTail(
	record: UnsentRecord,
	sessionFile: string,
	storage: SessionStorage,
	after: StoredState | undefined,
): Promise<string | StoredState> {
	const { headBytes, bodyBytes } = record.trailer;
	const tailBytes = bodyBytes - headBytes;
	let basis: UnsentRecordBasis = record.trailer.basis;
	let found = await tailLanded(record, sessionFile, storage, basis);
	if (found === undefined && after !== undefined) {
		basis = { kind: "held", size: after.size, storedSha256: after.sha256 };
		found = await tailLanded(record, sessionFile, storage, basis);
	}
	if (found === undefined) return ANOTHER_WRITERS;
	if (found.landed === tailBytes) return found.stored;
	const from = headBytes + found.landed;
	if (!record.startsCharAt(from))
		return "Kept an exit record of unsaved session entries: the stored transcript ends inside a character of it";
	const writer = storage.openWriter(sessionFile, {
		flags: "a",
		expectedIdentity: storage.statSync(sessionFile).identity,
	});
	try {
		// Whole lines, the first of them the rest of the line the store ends inside, at most a window per append.
		let chunk: Uint8Array[] = [];
		let bytes = 0;
		const turn = loopTurns();
		for (const line of record.lines(from)) {
			chunk.push(line);
			bytes += line.byteLength;
			if (bytes < RECORD_WINDOW_BYTES) continue;
			await writer.append(Buffer.concat(chunk).toString("utf8"));
			await turn();
			chunk = [];
			bytes = 0;
		}
		if (bytes > 0) await writer.append(Buffer.concat(chunk).toString("utf8"));
		await writer.flush();
		const error = writer.getError();
		if (error) throw error;
	} finally {
		await writer.close();
	}
	await storage.drain(sessionFile);
	const stored = await tailLanded(record, sessionFile, storage, basis);
	return stored?.landed === tailBytes
		? stored.stored
		: "Kept an exit record of unsaved session entries: the store does not hold it after its append";
}

/** The title slot and header a record's body begins with: a tail's head, or a whole record's first lines. */
interface RecordHead {
	readonly slot: SessionTitleUpdate | undefined;
	readonly header: SessionHeader;
}

/** The head `record` holds, or `undefined` for a tail without one, or a head that is no header of its session. */
function readRecordHead(record: UnsentRecord): RecordHead | undefined {
	const { trailer } = record;
	if (trailer.form === "tail" && trailer.headBytes === 0) return undefined;
	const lines: string[] = [];
	for (const line of record.lines(0, trailer.form === "tail" ? trailer.headBytes : trailer.bodyBytes)) {
		lines.push(Buffer.from(line).toString("utf8"));
		if (lines.length === 2) break;
	}
	const slot = lines[0] === undefined ? undefined : parseTitleSlotLine(lines[0]);
	let header: unknown;
	try {
		header = JSON.parse((slot ? lines[1] : lines[0]) ?? "");
	} catch {
		return undefined;
	}
	const { type: kind, id } = (header ?? {}) as { type?: unknown; id?: unknown };
	if (kind !== "session" || id !== trailer.sessionId) return undefined;
	return { slot: titleUpdateFromSlot(slot), header: header as SessionHeader };
}

/**
 * The head of an exit record whose entries the store now holds, for the session the open loads: it takes the header
 * and, unless the stored title slot was written after this one, the title, holds them in memory from its load on,
 * and owes the whole write that stores them. {@link taken} deletes the record once the session holds the head; a
 * record whose head no session took stays, and the next open gives it again.
 */
export interface KeptHead extends RecordHead {
	readonly record: string;
	readonly sessionId: string;
	readonly writtenAt: string;
	taken(): void;
}

/** What the exit records of a session give the session an open loads ({@link storeUnsentRecords}). */
export interface KeptHeads {
	readonly head?: KeptHead;
	/**
	 * The stop of the request capture that the newest record the store could not take holds (or the head of an older
	 * record {@link head} replaced), with that record: the session holds it in memory, and the record stays.
	 */
	readonly stop?: {
		readonly record: string;
		readonly sessionId: string;
		readonly reason: NonNullable<SessionHeader["requestCaptureStop"]>;
	};
}

/**
 * What storing one record came to: `stored` once the store holds it (a record with a head stays for its session to
 * take), `left` for a record with a head that an open that only reads leaves, with the records after it; `record`, the
 * record as read back, when it is whole.
 */
interface RecordOutcome {
	readonly record: UnsentRecord | undefined;
	readonly stored: boolean;
	readonly left?: boolean;
}

/**
 * Store one record of `sessionFile` (see the module's comment). A record without a head goes once the store holds it.
 * `followed` maps the stored transcript each tail this open stored followed to the one it left, so that a later tail
 * that followed the same one follows that instead.
 */
async function storeUnsentRecord(
	file: string,
	sessionFile: string,
	storage: SessionStorage,
	readOnly: boolean,
	followed: Map<string, StoredState>,
): Promise<RecordOutcome> {
	const record = await readUnsentRecord(file);
	if (typeof record === "string") {
		logger.warn("Kept an exit record of unsaved session entries that is not whole", { record: file, why: record });
		return { record: undefined, stored: false };
	}
	const { trailer } = record;
	if (trailer.sessionFile !== sessionFile) return { record: undefined, stored: false };
	if (readOnly && trailer.headBytes > 0) {
		logger.warn("Left an exit record that holds a session head, and the records after it, for an open that writes", {
			sessionFile,
			record: file,
		});
		return { record, stored: false, left: true };
	}
	try {
		const release = storage.acquireSessionClaim
			? await storage.acquireSessionClaim(trailer.sessionId, sessionFile)
			: () => {};
		if (!release) {
			logger.warn("Kept an exit record of unsaved session entries: another live process holds the session", {
				sessionFile,
				record: file,
			});
			return { record, stored: false };
		}
		try {
			await storage.refresh?.({ paths: [sessionFile] });
			const key = JSON.stringify([trailer.sessionId, trailer.basis]);
			const kept =
				trailer.form === "tail"
					? await storeTail(record, sessionFile, storage, followed.get(key))
					: await storeWhole(record, sessionFile, storage);
			if (typeof kept === "string") {
				logger.warn(kept, { sessionFile, record: file });
				return { record, stored: false };
			}
			if (kept !== undefined) followed.set(key, kept);
		} finally {
			release();
		}
	} catch (error) {
		logger.warn("Kept an exit record of unsaved session entries: storing it failed", {
			sessionFile,
			record: file,
			error: toError(error).message,
		});
		return { record, stored: false };
	}
	if (trailer.headBytes === 0) fs.rmSync(file, { force: true });
	logger.warn("Stored the session entries an earlier exit kept", {
		sessionFile,
		sessionId: trailer.sessionId,
		reason: trailer.reason,
		form: trailer.form,
		head: trailer.headBytes > 0,
		writtenAt: trailer.writtenAt,
		bytes: trailer.bodyBytes - trailer.headBytes,
	});
	if (trailer.editsOwed)
		logger.warn("The in-place edits of stored session lines an earlier exit could not keep were not stored", {
			sessionFile,
			sessionId: trailer.sessionId,
			record: file,
		});
	return { record, stored: true };
}

/**
 * Store the records of `sessionFile` in `dir`, oldest first, before the session loads, once the temporary files of
 * exits that died while they wrote them are gone. Never rejects: a record that cannot be stored stays, and the log
 * names it. Returns what the records give the session the open loads: the head of the newest record whose entries
 * the store now holds (an older one goes, and only its stop still counts), and the stop of the request capture of the
 * newest record the store could not take. An open that only reads (`readOnly`) gets neither: it stops at the first
 * record with a head, which it leaves, with the ones after it, for an open that writes.
 */
export async function storeUnsentRecords(
	dir: string,
	sessionFile: string,
	storage: SessionStorage,
	options?: { readOnly?: boolean },
): Promise<KeptHeads> {
	const readOnly = options?.readOnly === true;
	deleteDeadPartials(dir, sessionFile);
	let files: string[];
	try {
		files = unsentRecordsOf(dir, sessionFile);
	} catch (error) {
		logger.warn("Could not list the exit records of unsaved session entries", { dir, error: toError(error).message });
		return {};
	}
	const followed = new Map<string, StoredState>();
	let newest: { record: UnsentRecord; head: RecordHead } | undefined;
	let stop: KeptHeads["stop"];
	const noteStop = (record: UnsentRecord, head: RecordHead | undefined): void => {
		const reason = head?.header.requestCaptureStop;
		if (reason) stop = { record: record.file, sessionId: record.trailer.sessionId, reason };
	};
	for (const file of files) {
		let outcome: RecordOutcome;
		try {
			outcome = await storeUnsentRecord(file, sessionFile, storage, readOnly, followed);
		} catch (error) {
			logger.warn("Kept an exit record of unsaved session entries: reading it failed", {
				sessionFile,
				record: file,
				error: toError(error).message,
			});
			continue;
		}
		if (outcome.left) break;
		const { record } = outcome;
		if (readOnly || !record) continue;
		if (!outcome.stored) {
			noteStop(record, readRecordHead(record));
			continue;
		}
		if (record.trailer.headBytes === 0) continue;
		const head = readRecordHead(record);
		if (!head) {
			fs.rmSync(record.file, { force: true });
			logger.warn("Stored the entries of an exit record whose head is no header of its session; the head is lost", {
				sessionFile,
				record: record.file,
			});
			continue;
		}
		if (newest) {
			noteStop(newest.record, newest.head);
			fs.rmSync(newest.record.file, { force: true });
		}
		newest = { record, head };
	}
	if (!newest) return stop ? { stop } : {};
	const { record, head } = newest;
	const kept: KeptHead = {
		...head,
		record: record.file,
		sessionId: record.trailer.sessionId,
		writtenAt: record.trailer.writtenAt,
		taken: () => fs.rmSync(record.file, { force: true }),
	};
	return stop ? { head: kept, stop } : { head: kept };
}

/** A session an exit keeps, as the log names it. */
interface KeptSession {
	readonly sessionFile: string;
	readonly sessionId: string;
	readonly reason: UnsentRecordSource["reason"];
	readonly form: UnsentRecordSource["form"];
	readonly entries: number;
}

/**
 * What an exit did with one session's entries ({@link writeUnsentRecords}): the record it wrote, or that it wrote none
 * because its time ran out or the write failed. Plain data, so that a worker thread hands it to the main thread.
 */
type KeptRecord = { readonly session: KeptSession; readonly anotherWriter: boolean } & (
	| { readonly record: string }
	| { readonly late: true }
	| { readonly error: string }
);

/** Write each of `sources` as a record in `dir`, the ones with the fewest entries first, until `deadline`. */
function writeUnsentRecords(dir: string, sources: readonly UnsentRecordSource[], deadline: number): KeptRecord[] {
	const kept: KeptRecord[] = [];
	for (const source of [...sources].sort((a, b) => a.entryCount - b.entryCount)) {
		const session: KeptSession = {
			sessionFile: source.sessionFile,
			sessionId: source.sessionId,
			reason: source.reason,
			form: source.form,
			entries: source.entryCount,
		};
		const anotherWriter = source.anotherWriter === true;
		try {
			if (Date.now() > deadline) throw new UnsentRecordOutOfTimeError();
			kept.push({ session, anotherWriter, record: writeUnsentRecord(dir, source, deadline) });
		} catch (error) {
			kept.push(
				error instanceof UnsentRecordOutOfTimeError
					? { session, anotherWriter, late: true }
					: { session, anotherWriter, error: toError(error).message },
			);
		}
	}
	return kept;
}

/** Log each of `kept`. */
function logKeptRecords(kept: readonly KeptRecord[]): void {
	for (const item of kept) {
		if ("record" in item) {
			logger.error("Kept the entries of a session the store had not taken at exit", {
				...item.session,
				record: item.record,
			});
		} else {
			logger.error("Could not keep the entries of a session the store had not taken at exit; they are lost", {
				...item.session,
				error: "late" in item ? OUT_OF_TIME : item.error,
			});
		}
	}
}

/**
 * Say with `say` (stderr, as the process exits) where `kept` are, which were lost, which sessions the exit had no time
 * for (`budgetMs` long), and how many worker threads that ran subagents did not say what they kept (`silentDirs`, the
 * folder each of them keeps its records in).
 */
function sayKeptRecords(
	kept: readonly KeptRecord[],
	silentDirs: readonly string[],
	budgetMs: number,
	say: (line: string) => void,
): void {
	const keptIn = new Map<string, number>();
	let lost = 0;
	const late: string[] = [];
	for (const item of kept) {
		if ("late" in item) late.push(item.session.sessionFile);
		else if ("error" in item) lost++;
		else if (item.anotherWriter)
			say(
				`${APP_NAME}: the last entries of ${item.session.sessionFile} were not added to the session store because another program wrote the session while this one had it open; they are kept in ${item.record}`,
			);
		else keptIn.set(path.dirname(item.record), (keptIn.get(path.dirname(item.record)) ?? 0) + 1);
	}
	const files = (n: number): string => `${n} session file${n === 1 ? "" : "s"}`;
	for (const [dir, count] of keptIn)
		say(
			`${APP_NAME}: kept the last entries of ${files(count)} the session store had not taken in ${dir}; the next open of each session stores them`,
		);
	if (lost > 0)
		say(
			`${APP_NAME}: could not keep the last entries of ${files(lost)} the session store had not taken; they are lost`,
		);
	if (late.length > 0)
		say(
			`${APP_NAME}: could not keep the last entries of ${files(late.length)} the session store had not taken, because the exit had no time left to write them (${budgetMs} ms); they are lost: ${late.join(", ")}`,
		);
	const silentIn = new Map<string, number>();
	for (const dir of silentDirs) silentIn.set(dir, (silentIn.get(dir) ?? 0) + 1);
	for (const [dir, count] of silentIn) {
		const one = count === 1;
		const they = one ? "it" : "they";
		say(
			`${APP_NAME}: ${count} subagent worker thread${one ? "" : "s"} did not say what ${they} kept before ${they} stopped or the exit's time for records ran out: the records ${they} kept are in ${dir}, and the last entries the session store had not taken of ${one ? "its" : "their"} other sessions may be lost`,
		);
	}
}

/**
 * Keep each of `sources` as a record in `dir`, the ones with the fewest entries first, for at most `budgetMs`; then
 * say with `say` (stderr, as the process exits) where, which were lost, and which sessions the exit had no time for.
 * Runs synchronously as the process exits.
 */
export function keepUnsentRecords(
	dir: string,
	sources: readonly UnsentRecordSource[],
	budgetMs = UNSENT_RECORDS_EXIT_BUDGET_MS,
	say: (line: string) => void = writeExitStderrLine,
): void {
	const kept = writeUnsentRecords(dir, sources, Date.now() + budgetMs);
	logKeptRecords(kept);
	sayKeptRecords(kept, [], budgetMs, say);
}

/** The sessions `collect()` gives, or none when it throws: the log says so. */
function collectSources(collect: () => UnsentRecordSource[]): UnsentRecordSource[] {
	try {
		return collect();
	} catch (error) {
		logger.error("Could not list the sessions the store had not taken at exit", { error: toError(error).message });
		return [];
	}
}

// Lazy loader: keeps node:worker_threads off start-up until a subagent worker thread starts.
let workerThreadsCache: typeof WorkerThreads | undefined;
function workerThreads(): typeof WorkerThreads {
	if (!workerThreadsCache) workerThreadsCache = require("node:worker_threads") as typeof WorkerThreads;
	return workerThreadsCache;
}

/** What a worker thread's init carries, so that its exit keeps its sessions' records ({@link keepUnsentRecordsForMain}). */
export interface UnsentRecordsThreadInit {
	/** The folder this process's exits keep records in. */
	readonly dir: string;
	/** Backs the flag the worker sets once its exit kept its sessions' records and handed `port` what it did. */
	readonly kept: SharedArrayBuffer;
	/** Where the worker hands what its exit did with each session ({@link KeptRecord}s). */
	readonly port: WorkerThreads.MessagePort;
}

/** Main thread: one worker thread's part in the exit's records ({@link unsentRecordsThread}). */
export interface UnsentRecordsThread {
	/** For the worker's init; its port goes in the init message's transfer list. */
	readonly init: UnsentRecordsThreadInit;
	/** The worker thread ended: take what its exit did, or count it as one that did not say. Idempotent. */
	ended(): void;
}

/** Main thread: a worker thread whose exit keeps the records of its own sessions. */
interface RecordsThread {
	readonly name: string;
	/** The folder the worker keeps its records in: this process's exit folder when the worker started. */
	readonly dir: string;
	/** 1 once the worker's exit kept its sessions' records and handed {@link port} what it did. */
	readonly kept: Int32Array;
	readonly port: WorkerThreads.MessagePort;
	/** Ask the worker to keep them now, until the deadline (a `Date.now()` value). */
	readonly ask: (deadline: number) => void;
	/** Whether a subagent ever ran there (a fresh run, a revival or a follow-up turn): only then can it host sessions. */
	readonly hosted: () => boolean;
}

/** Main thread: the worker threads whose records the exit waits for. */
const recordsThreads = new Set<RecordsThread>();
/** Main thread: what the exits of worker threads that ended earlier did, for the exit's lines. */
const endedThreadsKept: KeptRecord[] = [];
/** Main thread: the folder of each worker thread that ran subagents and ended without saying what its exit kept. */
const silentThreadDirs: string[] = [];
/** The folder exit records go to, once {@link keepUnsentRecordsAtExit} armed this thread's exit. */
let exitRecordsDir: (() => string | undefined) | undefined;

/** What the worker `thread` handed over as its exit kept its sessions' records, or `undefined` before that. */
function takeThreadRecords(thread: RecordsThread): KeptRecord[] | undefined {
	const received = workerThreads().receiveMessageOnPort(thread.port);
	return received === undefined ? undefined : (received.message as KeptRecord[]);
}

/**
 * Main thread: have the exit of the worker thread `name`, about to start, keep the records of the sessions it runs
 * in the folder this process's exit keeps them in now, and have this process's exit wait for them. `ask` posts the
 * worker the request to keep them at once, until a deadline, which its init makes it honour
 * ({@link keepUnsentRecordsNow}); `hosted` says whether a subagent ever ran there. `undefined` while exits keep no
 * records.
 */
export function unsentRecordsThread(
	name: string,
	ask: (deadline: number) => void,
	hosted: () => boolean,
): UnsentRecordsThread | undefined {
	const dir = Bun.isMainThread ? exitRecordsDir?.() : undefined;
	if (dir === undefined) return undefined;
	const channel = new (workerThreads().MessageChannel)();
	const shared = new SharedArrayBuffer(4);
	const thread: RecordsThread = { name, dir, kept: new Int32Array(shared), port: channel.port1, ask, hosted };
	recordsThreads.add(thread);
	return {
		init: { dir, kept: shared, port: channel.port2 },
		ended: () => {
			if (!recordsThreads.delete(thread)) return;
			const kept = takeThreadRecords(thread);
			thread.port.close();
			if (kept) {
				logKeptRecords(kept);
				endedThreadsKept.push(...kept);
			} else if (hosted()) {
				silentThreadDirs.push(dir);
				logger.error(
					"A subagent thread ended before it said what it kept of its sessions' entries the store had not taken",
					{
						thread: name,
						records: dir,
					},
				);
			}
		},
	};
}

/**
 * The main thread's exit: ask each worker thread that has not kept its sessions' records yet to keep them, keep this
 * thread's own in `dir` meanwhile, wait for the workers until `deadline` and a short grace after it
 * ({@link UNSENT_RECORDS_THREAD_GRACE_MS}), and say what every thread kept.
 */
function keepAtMainExit(dir: string | undefined, collect: () => UnsentRecordSource[], deadline: number): void {
	const threads = [...recordsThreads];
	for (const thread of threads) {
		if (Atomics.load(thread.kept, 0) !== 0) continue;
		try {
			thread.ask(deadline);
		} catch (error) {
			logger.warn("Could not ask a subagent thread to keep its sessions' entries at exit", {
				thread: thread.name,
				error: toError(error).message,
			});
		}
	}
	const kept = dir === undefined ? [] : writeUnsentRecords(dir, collectSources(collect), deadline);
	const silent = [...silentThreadDirs];
	const answerBy = deadline + UNSENT_RECORDS_THREAD_GRACE_MS;
	for (const thread of threads) {
		Atomics.wait(thread.kept, 0, 0, Math.max(0, answerBy - Date.now()));
		const theirs = takeThreadRecords(thread);
		if (theirs) {
			kept.push(...theirs);
		} else if (thread.hosted()) {
			silent.push(thread.dir);
			logger.error(
				"A subagent thread did not say in the exit's time what it kept of its sessions' entries the store had not taken",
				{
					thread: thread.name,
					records: thread.dir,
				},
			);
		}
	}
	logKeptRecords(kept);
	// An earlier worker's record counts while it is there: an open in this process may have stored it since.
	const earlier = endedThreadsKept.filter(item => !("record" in item) || fs.existsSync(item.record));
	sayKeptRecords([...earlier, ...kept], silent, UNSENT_RECORDS_EXIT_BUDGET_MS, writeExitStderrLine);
}

/** Worker thread: the main thread this thread's exit hands what it kept to ({@link keepUnsentRecordsForMain}). */
let mainThread: { readonly kept: Int32Array; readonly port: WorkerThreads.MessagePort } | undefined;
/** Worker thread: the report this thread's exit runs once {@link keepUnsentRecordsAtExit} armed it. */
let workerExitReport: ((deadline: number) => void) | undefined;

/** Worker thread: hand `kept` to the main thread's exit, and set the flag it waits on; without one, log them. */
function handToMain(kept: KeptRecord[]): void {
	const main = mainThread;
	if (!main) {
		logKeptRecords(kept);
		return;
	}
	main.port.postMessage(kept);
	Atomics.store(main.kept, 0, 1);
	Atomics.notify(main.kept, 0);
}

/** Worker thread: have this thread's exit hand what it does with its sessions' entries to the main thread, as `init` says. */
export function keepUnsentRecordsForMain(init: UnsentRecordsThreadInit): void {
	mainThread = { kept: new Int32Array(init.kept), port: init.port };
}

/** Worker thread: keep the records of this thread's sessions now, until `deadline`, as the main thread's exit asks; once. */
export function keepUnsentRecordsNow(deadline: number): void {
	workerExitReport?.(deadline);
}

let armed = false;

/**
 * Have this thread's exit keep, in the folder `dir()` names then, the sessions `collect()` gives. It runs once, on
 * the `exit` event and, on the main thread, on postmortem's hard exit (a signal, a fatal error, the cleanup deadline),
 * whichever comes first; a worker thread's also when the main thread's exit asks for it ({@link keepUnsentRecordsNow}).
 * A `dir()` of `undefined` keeps nothing.
 */
export function keepUnsentRecordsAtExit(dir: () => string | undefined, collect: () => UnsentRecordSource[]): void {
	if (armed) return;
	armed = true;
	exitRecordsDir = dir;
	let ran = false;
	const report = (deadline: number): void => {
		if (ran) return;
		ran = true;
		if (Bun.isMainThread) {
			keepAtMainExit(dir(), collect, deadline);
			return;
		}
		const target = dir();
		handToMain(target === undefined ? [] : writeUnsentRecords(target, collectSources(collect), deadline));
	};
	const atExit = (): void => report(Date.now() + UNSENT_RECORDS_EXIT_BUDGET_MS);
	process.once("exit", atExit);
	if (Bun.isMainThread) postmortem.registerExitReport(atExit);
	else workerExitReport = report;
}
