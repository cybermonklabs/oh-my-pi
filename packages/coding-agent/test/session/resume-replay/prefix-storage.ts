// File session storage whose view of one transcript ends at a byte offset: the session as a pod held it at that point,
// without copying the prefix. Reads of other paths go to the files themselves. What a resumed session writes to the
// transcript (appends, a title, a full rewrite) stays in this process, so the working copy on disk never changes and
// the next resume reads the same bytes. It extends FileSessionStorage because the product takes file-storage-only
// paths (header adoption, artifact keys) for such an instance, as a pod's storage takes them.
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionStorageReadTitle } from "../../../src/session/indexed-session-storage";
import {
	byteLimit,
	byteWindow,
	FileSessionStorage,
	type SessionClaimOptions,
	type SessionStorageStat,
	type SessionStorageMoveOptions,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "../../../src/session/session-storage";
import type { SessionTitleUpdate } from "../../../src/session/session-title-slot";
import type { FileEntry, SessionEntry } from "../../../src/session/session-entries";
import type { ReplayLine } from "./contracts";

const CHUNK = 1 << 20;
const decoder = new TextDecoder("utf-8");
const decoderKeepingBom = new TextDecoder("utf-8", { ignoreBOM: true });

/** The stored bytes the view handed out, by how they were asked for. */
export interface ViewReads {
	/** `readBytesRange` calls and the bytes they returned: the exact-range reads of older bodies. */
	ranges: number;
	rangeBytes: number;
	/** `readChunks` streams and the bytes they yielded: suffix windows, history loads, whole reads. */
	streams: number;
	streamBytes: number;
	/** Whole-text, slice, line-scan and synchronous reads. */
	texts: number;
	textBytes: number;
}

/** One read of stored bytes before the record's cut: how it was asked for, where it starts and how many bytes it took. */
export interface PreCutRead {
	/** `slices` is a head-and-tail read (`readTextSlices`), numbered by `call` from 1 in each view. */
	how: "text" | "slices" | "range" | "stream" | "scan";
	call: number;
	start: number;
	/** The read's bytes before the cut. */
	bytes: number;
	/** Every byte the read returned. */
	data: Uint8Array;
}

export class PrefixStorage extends FileSessionStorage {
	readonly file: string;
	readonly end: number;
	readonly reads: ViewReads = { ranges: 0, rangeBytes: 0, streams: 0, streamBytes: 0, texts: 0, textBytes: 0 };
	/** Where the session's record cuts (the line of its cut entry): reads before it are reads of the older session. */
	cut = 0;
	/** Told of each read of bytes before {@link cut}. */
	onPreCut: ((read: PreCutRead) => void) | undefined;
	#sliceCalls = 0;
	/** Lines the session appended to the transcript, in order. */
	readonly appended: string[] = [];
	/** Writes that would have replaced the transcript or its title in place. */
	readonly rewrites = { whole: 0, title: 0 };
	readonly #stat: fs.Stats;
	#tail: Buffer[] = [];
	#tailBytes = 0;
	#tailJoined: Buffer | undefined;
	#replaced: Buffer | undefined;
	#fd: number;
	/** Stored lines the view serves with other bytes of the same length, by where they start. */
	readonly #overlays: readonly { start: number; bytes: Buffer }[];

	constructor(file: string, end: number, overlays: readonly { start: number; bytes: Buffer }[] = []) {
		super();
		this.file = path.resolve(file);
		this.#stat = fs.statSync(this.file);
		if (end > this.#stat.size) throw new Error(`view end ${end} is past ${this.file}'s ${this.#stat.size} bytes`);
		if (overlays.some(line => line.start + line.bytes.length > end))
			throw new Error("an overlay passes the view's end");
		this.end = end;
		this.#overlays = overlays;
		this.#fd = fs.openSync(this.file, "r");
	}

	/** Gives back the descriptor the view reads through. */
	release(): void {
		fs.closeSync(this.#fd);
	}

	#owns(file: string): boolean {
		return path.resolve(file) === this.file;
	}

	get size(): number {
		return this.#replaced ? this.#replaced.length : this.end + this.#tailBytes;
	}

	#tailBuffer(): Buffer {
		this.#tailJoined ??= Buffer.concat(this.#tail);
		return this.#tailJoined;
	}

	/** The view's bytes `[start, start + length)`, cut at its end. */
	#bytes(start: number, length: number, how: PreCutRead["how"], call = 0): Buffer {
		const size = this.size;
		const from = Math.max(0, Math.min(start, size));
		const to = Math.max(from, Math.min(start + length, size));
		if (this.#replaced) return this.#replaced.subarray(from, to);
		const out = Buffer.allocUnsafe(to - from);
		let filled = 0;
		const fromFile = Math.min(to, this.end);
		while (from + filled < fromFile) {
			const n = fs.readSync(this.#fd, out, filled, fromFile - from - filled, from + filled);
			if (n === 0) throw new Error(`${this.file} ended before the view's ${this.end} bytes`);
			filled += n;
		}
		for (const line of this.#overlays) {
			const at = Math.max(from, line.start);
			const until = Math.min(fromFile, line.start + line.bytes.length);
			if (at < until) line.bytes.copy(out, at - from, at - line.start, until - line.start);
		}
		if (to > this.end) {
			const tail = this.#tailBuffer();
			const tailFrom = Math.max(0, from - this.end);
			tail.copy(out, filled, tailFrom, to - this.end);
		}
		if (from < this.cut && to > from) {
			this.onPreCut?.({ how, call, start: from, bytes: Math.min(to, this.cut) - from, data: out });
		}
		return out;
	}

	#text(start: number, length: number, keepBom = true, how: PreCutRead["how"] = "text", call = 0): string {
		const bytes = this.#bytes(start, length, how, call);
		this.reads.texts++;
		this.reads.textBytes += bytes.length;
		return (keepBom ? decoderKeepingBom : decoder).decode(bytes);
	}

	#append(line: string): void {
		const bytes = Buffer.from(line, "utf8");
		if (this.#replaced) {
			this.#replaced = Buffer.concat([this.#replaced, bytes]);
		} else {
			this.#tail.push(bytes);
			this.#tailBytes += bytes.length;
			this.#tailJoined = undefined;
		}
		this.appended.push(line);
	}

	#replace(content: string): void {
		this.rewrites.whole++;
		this.#replaced = Buffer.from(content, "utf8");
	}

	override existsSync(file: string): boolean {
		return this.#owns(file) || super.existsSync(file);
	}

	override async exists(file: string): Promise<boolean> {
		return this.#owns(file) || super.exists(file);
	}

	override statSync(file: string): SessionStorageStat {
		if (!this.#owns(file)) return super.statSync(file);
		return {
			size: this.size,
			mtimeMs: this.#stat.mtimeMs,
			mtime: this.#stat.mtime,
			birthtimeMs: this.#stat.birthtimeMs,
		} as SessionStorageStat;
	}

	override async readText(file: string, view?: "stored"): Promise<string> {
		if (!this.#owns(file)) return view === "stored" ? super.readText(file, view) : super.readText(file);
		return this.#text(0, this.size, false);
	}

	override readTextSync(file: string): string {
		if (!this.#owns(file)) return super.readTextSync(file);
		return this.#text(0, this.size, false);
	}

	override readTextRangeSync(file: string, start: number, end: number): string {
		if (!this.#owns(file)) return super.readTextRangeSync(file, start, end);
		return this.#text(start, Math.max(0, end - start), false);
	}

	override async readTextFrom(
		file: string,
		offset: number,
		maxBytes?: number,
	): Promise<{ text: string; size: number }> {
		if (!this.#owns(file)) return super.readTextFrom(file, offset, maxBytes);
		const size = this.size;
		const { start, end } = byteWindow(offset, maxBytes, size, "empty");
		if (start >= end) return { text: "", size };
		return { text: this.#text(start, end - start), size };
	}

	override async readBytesRange(file: string, start: number, bytes: number): Promise<Uint8Array> {
		if (!this.#owns(file)) return super.readBytesRange(file, start, bytes);
		const out = this.#bytes(start, bytes, "range");
		this.reads.ranges++;
		this.reads.rangeBytes += out.length;
		return new Uint8Array(out);
	}

	override readChunks(file: string, fromByte?: number): AsyncIterable<Uint8Array>;
	override readChunks(file: string, fromByte: number, view: "stored", maxBytes?: number): AsyncIterable<Uint8Array>;
	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		if (!this.#owns(file)) {
			return view === "stored" ? super.readChunks(file, fromByte, view, maxBytes) : super.readChunks(file, fromByte);
		}
		const limit = view === "stored" && maxBytes !== undefined ? byteLimit(maxBytes) : Number.POSITIVE_INFINITY;
		return this.#chunks(Math.max(0, fromByte), limit);
	}

	async *#chunks(from: number, limit: number): AsyncGenerator<Uint8Array> {
		this.reads.streams++;
		const stop = Math.min(this.size, from + limit);
		for (let at = from; at < stop; at += CHUNK) {
			const chunk = this.#bytes(at, Math.min(CHUNK, stop - at), "stream");
			this.reads.streamBytes += chunk.length;
			yield new Uint8Array(chunk);
		}
	}

	override async readTextSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
		keepBom = false,
	): Promise<[string, string]> {
		if (!this.#owns(file)) return super.readTextSlices(file, prefixBytes, suffixBytes, keepBom);
		const size = this.size;
		const call = ++this.#sliceCalls;
		const head = this.#text(0, Math.min(prefixBytes, size), keepBom, "slices", call);
		const tail =
			suffixBytes > 0
				? this.#text(Math.max(0, size - suffixBytes), Math.min(suffixBytes, size), true, "slices", call)
				: "";
		return [head, tail];
	}

	override async readStoredSlices(
		file: string,
		prefixBytes: number,
		suffixBytes: number,
	): Promise<[head: string, tail: string, title: SessionStorageReadTitle]> {
		if (!this.#owns(file)) return super.readStoredSlices(file, prefixBytes, suffixBytes);
		const [head, tail] = await this.readTextSlices(file, prefixBytes, suffixBytes, true);
		return [head, tail, undefined];
	}

	override async scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
		if (!this.#owns(file)) return super.scanLines(file, visit);
		let rest = "";
		const size = this.size;
		const streaming = new TextDecoder("utf-8");
		for (let at = 0; at < size; at += CHUNK) {
			const chunk = this.#bytes(at, Math.min(CHUNK, size - at), "scan");
			this.reads.texts++;
			this.reads.textBytes += chunk.length;
			rest += streaming.decode(chunk, { stream: true });
			let newline = rest.indexOf("\n");
			while (newline !== -1) {
				if (visit(rest.slice(0, newline))) return;
				rest = rest.slice(newline + 1);
				newline = rest.indexOf("\n");
			}
		}
		rest += streaming.decode();
		if (rest) visit(rest);
	}

	override writeTextSync(file: string, content: string, options?: SessionStorageWriteOptions): void {
		if (!this.#owns(file)) return super.writeTextSync(file, content, options);
		this.#replace(content);
	}

	override writeLinesSync(file: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		if (!this.#owns(file)) return super.writeLinesSync(file, lines, options);
		this.#replace(Array.from(lines).join(""));
	}

	override async writeText(file: string, content: string): Promise<void> {
		if (!this.#owns(file)) return super.writeText(file, content);
		this.#replace(content);
	}

	override async writeTextAtomic(file: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (!this.#owns(file)) return super.writeTextAtomic(file, content, options);
		if (options?.commitGuard && !options.commitGuard()) return;
		this.#replace(content);
	}

	override async writeLinesAtomic(
		file: string,
		lines: Iterable<string>,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		if (!this.#owns(file)) return super.writeLinesAtomic(file, lines, options);
		if (options?.commitGuard && !options.commitGuard()) return;
		this.#replace(Array.from(lines).join(""));
	}

	override async updateSessionTitle(file: string, update: SessionTitleUpdate): Promise<void> {
		if (!this.#owns(file)) return super.updateSessionTitle(file, update);
		this.rewrites.title++;
	}

	override openWriter(
		file: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		if (!this.#owns(file)) return super.openWriter(file, options);
		if (options?.flags === "w") this.#replace("");
		let open = true;
		return {
			append: async line => {
				this.#append(line);
			},
			appendSync: line => {
				this.#append(line);
			},
			flush: async () => {},
			flushSync: () => {},
			isOpen: () => open,
			close: async () => {
				open = false;
			},
			getError: () => undefined,
		};
	}

	override withSessionFileLockSync<T>(file: string, operation: () => T): T {
		if (!this.#owns(file)) return super.withSessionFileLockSync(file, operation);
		return operation();
	}

	override claimSession(sessionId: string, file: string, options?: SessionClaimOptions): (() => void) | null {
		if (!this.#owns(file)) return super.claimSession(sessionId, file, options);
		return () => {};
	}

	override replaceSessionFileSync(file: string, replacement: string, unchanged: () => boolean): boolean {
		if (!this.#owns(file)) return super.replaceSessionFileSync(file, replacement, unchanged);
		if (!unchanged()) return false;
		this.#replace(fs.readFileSync(replacement, "utf8"));
		return true;
	}

	override async rename(file: string, nextPath: string, options?: SessionStorageMoveOptions): Promise<void> {
		if (this.#owns(file) || this.#owns(nextPath)) throw new Error("the replay view refuses to move its transcript");
		return super.rename(file, nextPath, options);
	}

	override renameSync(source: string, target: string): void {
		if (this.#owns(source) || this.#owns(target)) throw new Error("the replay view refuses to move its transcript");
		super.renameSync(source, target);
	}

	override unlink(file: string): Promise<void> {
		if (this.#owns(file)) return Promise.reject(new Error("the replay view refuses to delete its transcript"));
		return super.unlink(file);
	}

	override async deleteSessionWithArtifacts(file: string): Promise<void> {
		if (this.#owns(file)) throw new Error("the replay view refuses to delete its transcript");
		return super.deleteSessionWithArtifacts(file);
	}

	override deleteSessionWithArtifactsIf(file: string, shouldDelete: (content: string) => boolean): Promise<boolean> {
		if (this.#owns(file)) return Promise.resolve(false);
		return super.deleteSessionWithArtifactsIf(file, shouldDelete);
	}
}

export interface ReplayPhysicalLine {
	line: ReplayLine;
	entry: FileEntry | { type: "title" };
	raw: Buffer;
}

export function* scanReplayFile(file: string): Generator<ReplayPhysicalLine> {
	const descriptor = fs.openSync(file, "r");
	const chunk = Buffer.allocUnsafe(1024 * 1024);
	let rest = Buffer.alloc(0);
	let start = 0;
	let index = 0;
	try {
		for (;;) {
			const bytes = fs.readSync(descriptor, chunk, 0, chunk.length, null);
			if (bytes === 0) break;
			const input = rest.length > 0 ? Buffer.concat([rest, chunk.subarray(0, bytes)]) : chunk.subarray(0, bytes);
			let from = 0;
			for (let newline = input.indexOf(10); newline !== -1; newline = input.indexOf(10, from)) {
				const raw = Buffer.from(input.subarray(from, newline + 1));
				let entry: FileEntry | { type: "title" };
				try {
					entry = JSON.parse(raw.toString("utf8"));
				} catch {
					throw new Error(`Invalid replay JSON line at byte ${start}`);
				}
				if (typeof entry !== "object" || entry === null || typeof entry.type !== "string")
					throw new Error(`Invalid replay record at byte ${start}`);
				const id = entry.type === "title" ? "" : "id" in entry && typeof entry.id === "string" ? entry.id : "";
				if (entry.type !== "title" && id === "") throw new Error(`Replay record lacks identity at byte ${start}`);
				yield {
					line: {
						id,
						index: entry.type === "session" || entry.type === "title" ? -1 : index++,
						start,
						bytes: raw.length,
						digest: new Bun.CryptoHasher("sha256").update(raw).digest("hex"),
					},
					entry,
					raw,
				};
				start += raw.length;
				from = newline + 1;
			}
			rest = Buffer.from(input.subarray(from));
		}
		if (rest.length !== 0) throw new Error(`Replay prefix ends within a physical line at byte ${start}`);
	} finally {
		fs.closeSync(descriptor);
	}
}

/** `visit` sees each entry line in file order during the one validating pass, so a caller needs no second scan. */
export function validateReplayPrefix(
	file: string,
	expected: { bytes: number; entries: number; sha256: string },
	visit?: (entry: SessionEntry) => void,
): void {
	if (
		!Number.isSafeInteger(expected.bytes) ||
		expected.bytes <= 0 ||
		!Number.isSafeInteger(expected.entries) ||
		expected.entries <= 0 ||
		!/^[0-9a-f]{64}$/.test(expected.sha256)
	)
		throw new Error("Invalid replay prefix declaration");
	const hash = new Bun.CryptoHasher("sha256");
	let bytes = 0;
	let entries = 0;
	let headers = 0;
	const ids = new Set<string>();
	for (const record of scanReplayFile(file)) {
		hash.update(record.raw);
		bytes += record.raw.length;
		if (record.entry.type === "session") headers++;
		else if (record.entry.type !== "title") {
			entries++;
			if (ids.has(record.line.id)) throw new Error("Replay prefix contains duplicate entry identities");
			ids.add(record.line.id);
			visit?.(record.entry);
		}
	}
	const sha256 = hash.digest("hex");
	if (headers !== 1 || bytes !== expected.bytes || entries !== expected.entries || sha256 !== expected.sha256)
		throw new Error(`Replay prefix mismatch: bytes=${bytes} entries=${entries} sha256=${sha256}`);
}
