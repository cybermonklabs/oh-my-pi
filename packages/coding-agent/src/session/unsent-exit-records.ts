/**
 * Exit records: the transcripts of sessions whose entries the session store had not taken when the process exited,
 * kept on local disk so that the next open of each session stores them.
 *
 * A record is what the session would have written whole: the same lines, masked by the same store mask, that its
 * next whole write would have sent ({@link UnsentRecordSource.lines}), followed by one trailer line that names the
 * session, the stored transcript the session last knew ({@link UnsentRecordBasis}), and the body's length and
 * SHA-256. The folder is private to the user (0700) and each record is too (0600); a record is written under a
 * temporary name and renamed once whole, so a record that exists was written to its end.
 *
 * The next open of the session reads each of its records back in full, checks its length and digest, and takes the
 * session's claim where the store has claims. It writes the record's body over the stored transcript only when the
 * store holds a byte prefix of that body (the writes that landed were this session's own), or exactly the transcript
 * the session last knew (nothing else wrote since): the same rule a held transcript's send follows. It then reads the
 * stored transcript back, and deletes the record once the store holds its body exactly. A stored transcript that is
 * neither is another writer's: the record is kept, and the log names it.
 *
 * Nothing is kept for an exit that runs no exit step: a SIGKILL, an out-of-memory kill or a power loss. A session that
 * is never opened again keeps its record.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { APP_NAME, isEnoent, logger, postmortem, toError, writeExitStderrLine } from "@oh-my-pi/pi-utils";
import { readSessionHeaderId, storedTranscriptChunks } from "./session-loader";
import { retryRacedRead, type SessionStorage } from "./session-storage";

/**
 * The stored transcript a record's session last knew: `held`, the exact bytes a refused close read (their length and
 * the stored half of their snapshot fingerprint); `size`, the length the session last stored, under its own header;
 * `absent`, no stored transcript; `unknown`, none of these, so only a stored byte prefix of the body lets it land.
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
	readonly basis: UnsentRecordBasis;
	/** The lines of the session's next whole write, masked as the store gets them; each ends with a line feed. */
	lines(): Iterable<string>;
}

/** The last line of a record. */
interface UnsentRecordTrailer {
	readonly ompUnsentRecord: 1;
	readonly sessionFile: string;
	readonly sessionId: string;
	readonly reason: UnsentRecordSource["reason"];
	readonly basis: UnsentRecordBasis;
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
	basis: type({ kind: "'held'", size: byteCount, storedSha256: sha256Hex })
		.or({ kind: "'size'", size: byteCount })
		.or({ kind: "'absent'" })
		.or({ kind: "'unknown'" }),
	bodyBytes: byteCount,
	bodySha256: sha256Hex,
	pid: "number",
	writtenAt: "string",
});

/** The most a trailer line takes; a session path is the only part of it whose length varies. */
const TRAILER_READ_BYTES = 64 * 1024;
/** How much of a record one read takes. */
const RECORD_WINDOW_BYTES = 1024 * 1024;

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
 * once it is whole and on disk. Returns the record's path.
 */
export function writeUnsentRecord(dir: string, source: UnsentRecordSource): string {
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
		for (const line of source.lines()) {
			const bytes = Buffer.byteLength(line);
			hash.update(line);
			bodyBytes += bytes;
			pending.push(line);
			pendingBytes += bytes;
			if (pendingBytes >= RECORD_WINDOW_BYTES) flush();
		}
		flush();
		const trailer: UnsentRecordTrailer = {
			ompUnsentRecord: 1,
			sessionFile: source.sessionFile,
			sessionId: source.sessionId,
			reason: source.reason,
			basis: source.basis,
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

/** A record read back in full: its trailer checked against its body's length and SHA-256. */
interface UnsentRecord {
	readonly file: string;
	readonly trailer: UnsentRecordTrailer;
	/** The body's lines, read from the record again at each pass, one window at a time. */
	lines(): Iterable<Uint8Array>;
	/** Whether the body holds `bytes` at `offset`. */
	holds(fd: number, offset: number, bytes: Uint8Array): boolean;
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
	for await (const chunk of reader) hash.update(chunk);
	if (hash.digest("hex") !== trailer.bodySha256) return "its body is not the one its trailer gives";
	return {
		file,
		trailer,
		lines: () => ({
			*[Symbol.iterator]() {
				const bodyFd = fs.openSync(file, "r");
				try {
					let at = 0;
					let carry: Buffer = Buffer.alloc(0);
					while (at < trailer.bodyBytes) {
						const window = Buffer.alloc(Math.min(RECORD_WINDOW_BYTES, trailer.bodyBytes - at));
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
	};
}

/** What the store holds at a session's path, against a record's body. */
type StoredAgainstRecord =
	| { readonly kind: "absent" }
	| { readonly kind: "present"; readonly size: number; readonly sha256: string; readonly prefix: boolean };

/** Read the stored transcript at `sessionFile` in parts, comparing it with `record`'s body as it goes. */
async function readStoredAgainst(
	sessionFile: string,
	storage: SessionStorage,
	record: UnsentRecord,
): Promise<StoredAgainstRecord> {
	try {
		return await retryRacedRead(async () => {
			const hash = new Bun.CryptoHasher("sha256");
			const bodyFd = fs.openSync(record.file, "r");
			let size = 0;
			let prefix = true;
			try {
				for await (const item of storedTranscriptChunks(sessionFile, storage)) {
					if (!(item instanceof Uint8Array)) continue;
					hash.update(item);
					if (prefix) prefix = record.holds(bodyFd, size, item);
					size += item.byteLength;
				}
			} finally {
				fs.closeSync(bodyFd);
			}
			return { kind: "present", size, sha256: hash.digest("hex"), prefix };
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

/**
 * Store one record of `sessionFile` (see the module's comment). Returns whether the store now holds its body and the
 * record is gone.
 */
async function storeUnsentRecord(file: string, sessionFile: string, storage: SessionStorage): Promise<boolean> {
	const record = await readUnsentRecord(file);
	if (typeof record === "string") {
		logger.warn("Kept an exit record of unsaved session entries that is not whole", { record: file, why: record });
		return false;
	}
	const { trailer } = record;
	if (trailer.sessionFile !== sessionFile) return false;
	const release = storage.acquireSessionClaim
		? await storage.acquireSessionClaim(trailer.sessionId, sessionFile)
		: () => {};
	if (!release) {
		logger.warn("Kept an exit record of unsaved session entries: another live process holds the session", {
			sessionFile,
			record: file,
		});
		return false;
	}
	try {
		await storage.refresh?.({ paths: [sessionFile] });
		const stored = await readStoredAgainst(sessionFile, storage, record);
		if (!storedIsBody(stored, record)) {
			const fits =
				(stored.kind === "present" && stored.prefix) || (await storedAsKnown(stored, record, sessionFile, storage));
			if (!fits) {
				logger.warn(
					"Kept an exit record of unsaved session entries: the stored transcript is another writer's, so it was not replaced",
					{ sessionFile, record: file },
				);
				return false;
			}
			const options = { expectedSize: stored.kind === "present" ? stored.size : null };
			if (storage.writeLinesAtomic) await storage.writeLinesAtomic(sessionFile, record.lines(), options);
			else {
				const text = Buffer.concat([...record.lines()]).toString("utf8");
				await storage.writeTextAtomic(sessionFile, text, options);
			}
			await storage.drain(sessionFile);
			const after = await readStoredAgainst(sessionFile, storage, record);
			if (!storedIsBody(after, record)) {
				logger.warn("Kept an exit record of unsaved session entries: the store does not hold it after its write", {
					sessionFile,
					record: file,
				});
				return false;
			}
		}
		fs.rmSync(file, { force: true });
		logger.warn("Stored the session entries an earlier exit kept", {
			sessionFile,
			sessionId: trailer.sessionId,
			reason: trailer.reason,
			writtenAt: trailer.writtenAt,
			bytes: trailer.bodyBytes,
		});
		return true;
	} finally {
		release();
	}
}

/**
 * Store the records of `sessionFile` in `dir`, oldest first, before the session loads. Never rejects: a record that
 * cannot be stored stays, and the log names it.
 */
export async function storeUnsentRecords(dir: string, sessionFile: string, storage: SessionStorage): Promise<void> {
	let files: string[];
	try {
		files = unsentRecordsOf(dir, sessionFile);
	} catch (error) {
		logger.warn("Could not list the exit records of unsaved session entries", { dir, error: toError(error).message });
		return;
	}
	for (const file of files) {
		try {
			await storeUnsentRecord(file, sessionFile, storage);
		} catch (error) {
			logger.warn("Kept an exit record of unsaved session entries: storing it failed", {
				sessionFile,
				record: file,
				error: toError(error).message,
			});
		}
	}
}

/**
 * Keep each of `sources` as a record in `dir`, then say on stderr where, or which were lost. Runs synchronously as
 * the process exits.
 */
function keepUnsentRecords(dir: string, sources: readonly UnsentRecordSource[]): void {
	let kept = 0;
	let lost = 0;
	for (const source of sources) {
		try {
			const record = writeUnsentRecord(dir, source);
			kept++;
			logger.error("Kept the entries of a session the store had not taken at exit", {
				sessionFile: source.sessionFile,
				sessionId: source.sessionId,
				reason: source.reason,
				record,
			});
		} catch (error) {
			lost++;
			logger.error("Could not keep the entries of a session the store had not taken at exit; they are lost", {
				sessionFile: source.sessionFile,
				sessionId: source.sessionId,
				reason: source.reason,
				error: toError(error).message,
			});
		}
	}
	const files = (n: number): string => `${n} session file${n === 1 ? "" : "s"}`;
	if (kept > 0)
		writeExitStderrLine(
			`${APP_NAME}: kept the last entries of ${files(kept)} the session store had not taken in ${dir}; the next open of each session stores them`,
		);
	if (lost > 0)
		writeExitStderrLine(
			`${APP_NAME}: could not keep the last entries of ${files(lost)} the session store had not taken; they are lost`,
		);
}

let armed = false;

/**
 * Have this process's exit keep, in the folder `dir()` names then, the sessions `collect()` gives. It runs once, on
 * the `exit` event and on postmortem's hard exit (a signal, a fatal error, the cleanup deadline), whichever comes
 * first; only on the main thread. A `dir()` of `undefined` keeps nothing.
 */
export function keepUnsentRecordsAtExit(dir: () => string | undefined, collect: () => UnsentRecordSource[]): void {
	if (armed || !Bun.isMainThread) return;
	armed = true;
	let ran = false;
	const report = (): void => {
		if (ran) return;
		ran = true;
		const target = dir();
		if (target === undefined) return;
		let sources: UnsentRecordSource[];
		try {
			sources = collect();
		} catch (error) {
			logger.error("Could not list the sessions the store had not taken at exit", { error: toError(error).message });
			return;
		}
		if (sources.length > 0) keepUnsentRecords(target, sources);
	};
	process.once("exit", report);
	postmortem.registerExitReport(report);
}
