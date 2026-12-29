/**
 * File storage names the revision of a session (the file's device, inode, size and change time), and that revision
 * binds a whole read: the first read of a switch or an open takes no SHA-256 of the session where the path's stat
 * names one. A read whose revision moved is read again, and that read takes the SHA-256; where its revision moves
 * too, with the same bytes (a change of the change time alone), the adoption's check reads the session once more
 * and adopts it on the same SHA-256. A storage whose stat names no revision takes the SHA-256 at once. A cut read
 * hashes its window once, for the later read of the entries before the cut, and builds no proof of its own where its
 * revision binds it.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { readSessionCut, SESSION_TAIL_FIRST_WINDOW_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorageStat } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const KiB = 1024;
const TIMESTAMP = "2026-12-28T00:00:00.000Z";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-file-revision-digest-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

/** A header and `count` custom entries (ids `<fill>0000000` on) of `bytes` bytes of `fill`, each the last's child. */
function customChain(cwd: string, fill: string, count: number, bytes: number): string {
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "revision-digest",
		timestamp: TIMESTAMP,
		cwd,
	};
	const rows = [JSON.stringify(header)];
	let parentId: string | null = null;
	for (let i = 0; i < count; i++) {
		const id = `${fill}${String(i).padStart(7, "0")}`;
		const entry = {
			type: "custom",
			customType: "revision-digest",
			id,
			parentId,
			timestamp: TIMESTAMP,
			data: fill.repeat(bytes),
		};
		rows.push(JSON.stringify(entry));
		parentId = id;
	}
	return `${rows.join("\n")}\n`;
}

/** A header and `count` user turns of about `bytes` bytes, each the child of the one before, and the last turn's id. */
function userChain(cwd: string, count: number, bytes: number): { text: string; leaf: string } {
	const header = {
		type: "session",
		version: 3,
		id: "0aaa0000-0000-7000-8000-000000000001",
		timestamp: TIMESTAMP,
		cwd,
	};
	const rows = [JSON.stringify(header)];
	let parentId: string | null = null;
	for (let n = 0; n < count; n++) {
		const id = `e${n.toString(16).padStart(7, "0")}`;
		rows.push(
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: TIMESTAMP,
				message: { role: "user", content: `t${n} ${"x".repeat(bytes)}`, timestamp: 1 },
			}),
		);
		parentId = id;
	}
	return { text: `${rows.join("\n")}\n`, leaf: parentId ?? "" };
}

/**
 * Run `run` with every `Bun.CryptoHasher` it makes counted: the bytes each one hashed, in the order they were made.
 * A SHA-256 of a whole read hashes the session's every byte; a cut read's hashes only a window or a head.
 */
async function hashersDuring<T>(run: () => Promise<T>): Promise<{ result: T; hashed: number[] }> {
	const Original = Bun.CryptoHasher;
	const made: { bytes: number }[] = [];
	class Counting extends Original {
		readonly #record = { bytes: 0 };
		constructor(...args: ConstructorParameters<typeof Bun.CryptoHasher>) {
			super(...args);
			made.push(this.#record);
		}
		override update(...args: Parameters<Bun.CryptoHasher["update"]>): this {
			const [input] = args;
			this.#record.bytes +=
				typeof input === "string"
					? Buffer.byteLength(input)
					: ArrayBuffer.isView(input) || input instanceof ArrayBuffer
						? input.byteLength
						: 0;
			super.update(...args);
			return this;
		}
	}
	if (!Reflect.set(Bun, "CryptoHasher", Counting) || Bun.CryptoHasher !== Counting) {
		throw new Error("Bun.CryptoHasher could not be replaced, so no digest can be counted");
	}
	try {
		const result = await run();
		return { result, hashed: made.map(record => record.bytes) };
	} finally {
		Reflect.set(Bun, "CryptoHasher", Original);
	}
}

/**
 * File storage that records each whole read of `file`: a stream from its start with no bound (a load's, or the one
 * an adoption's check makes again), as `"stream"`, or a whole-text read, as `"text"`; and runs `afterFirstBytes`
 * once each has given its first bytes. With `namesRevisions: false` its stat names no revision.
 */
class WatchedFileStorage extends FileSessionStorage {
	readonly reads: string[] = [];
	afterFirstBytes: (() => void) | undefined;

	constructor(
		readonly file: string,
		readonly namesRevisions = true,
	) {
		super();
	}

	override statSync(target: string): SessionStorageStat {
		const stat = super.statSync(target);
		return this.namesRevisions ? stat : { ...stat, revision: undefined };
	}

	override readChunks(target: string, fromByte?: number): AsyncIterable<Uint8Array>;
	override readChunks(target: string, fromByte: number, view: "stored", maxBytes?: number): AsyncIterable<Uint8Array>;
	override readChunks(target: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		const source = view ? super.readChunks(target, fromByte, view, maxBytes) : super.readChunks(target, fromByte);
		if (target !== this.file || fromByte !== 0 || maxBytes !== undefined) return source;
		return this.#watched(source);
	}

	async *#watched(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
		this.reads.push("stream");
		let first = true;
		for await (const chunk of source) {
			yield chunk;
			if (first) {
				first = false;
				this.afterFirstBytes?.();
			}
		}
	}

	override async readText(target: string, view?: "stored"): Promise<string> {
		const text = await super.readText(target, view);
		if (target === this.file) {
			this.reads.push("text");
			this.afterFirstBytes?.();
		}
		return text;
	}
}

/** File storage whose stat and cut reads name no revision, as a storage that names none. */
class UnrevisedFileStorage extends FileSessionStorage {
	override statSync(target: string): SessionStorageStat {
		return { ...super.statSync(target), revision: undefined };
	}

	override async *readChunksWithHead(target: string, fromByte: number, headBytes: number) {
		for await (const item of super.readChunksWithHead(target, fromByte, headBytes)) {
			yield item instanceof Uint8Array ? item : { ...item, revision: undefined };
		}
	}
}

/** Move the change time of `file` alone (its times set to what they are), and say whether it moved. */
function touchChangeTime(file: string): boolean {
	for (let attempt = 0; attempt < 50; attempt++) {
		const before = fs.statSync(file);
		fs.utimesSync(file, before.atime, before.mtime);
		if (fs.statSync(file).ctimeMs !== before.ctimeMs) return true;
		Bun.sleepSync(2);
	}
	return false;
}

/** What a streamed default open reads, adopts and hashes in each case. */
const OPEN_CASES: { scenario: string; says: string; reads: string[]; leaf: string; wholeDigests: number }[] = [
	{ scenario: "stable", says: "one stream, no SHA-256", reads: ["stream"], leaf: "a0000019", wholeDigests: 0 },
	{
		scenario: "replaced mid-read",
		says: "the replacement read again with a SHA-256 and adopted",
		reads: ["stream", "renamed", "stream"],
		leaf: "b0000019",
		wholeDigests: 1,
	},
	{
		scenario: "revision unavailable",
		says: "the SHA-256 taken at once and checked by one more read",
		reads: ["stream", "stream"],
		leaf: "a0000019",
		wholeDigests: 2,
	},
];

describe("a streamed default open on file storage", () => {
	for (const { scenario, says, ...expected } of OPEN_CASES) {
		it(`${scenario}: ${says}`, async () => {
			using dir = TempDir.createSync("@omp-file-digest-open-");
			const file = dir.join("body.jsonl");
			// Past the 8 MiB from which a load streams; two bodies of one size.
			const a = customChain(dir.path(), "a", 20, 525_000);
			const b = customChain(dir.path(), "b", 20, 525_000);
			fs.writeFileSync(file, a);
			const storage = new WatchedFileStorage(file, scenario !== "revision unavailable");
			if (scenario === "replaced mid-read") {
				storage.afterFirstBytes = () => {
					if (storage.reads.length !== 1) return;
					fs.writeFileSync(`${file}.next`, b);
					fs.renameSync(`${file}.next`, file);
					storage.reads.push("renamed");
				};
			}
			const { result: manager, hashed } = await hashersDuring(() =>
				SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }),
			);
			try {
				expect({
					reads: storage.reads,
					leaf: manager.getLeafId(),
					wholeDigests: hashed.filter(bytes => bytes >= a.length).length,
				}).toEqual(expected);
			} finally {
				await manager.close();
			}
		}, 60_000);
	}
});

describe("a change of the change time alone during a whole read on file storage", () => {
	for (const size of ["small", "streamed"] as const) {
		for (const how of ["a switch", "a default open"] as const) {
			for (const mode of ["no", "one", "every"] as const) {
				it(`${size}, ${how}: ${mode} change, adopted`, async () => {
					using dir = TempDir.createSync("@omp-file-digest-ctime-");
					const sessions = dir.join("sessions");
					fs.mkdirSync(sessions, { recursive: true });
					const root = dir.join("sessions", "root.jsonl");
					// 50 turns of 4 KiB are read whole; 150 of 64 KiB are streamed.
					const session =
						size === "small" ? userChain(dir.path(), 50, 4 * KiB) : userChain(dir.path(), 150, 64 * KiB);
					fs.writeFileSync(root, session.text);
					const storage = new WatchedFileStorage(root);
					const cap = mode === "no" ? 0 : mode === "one" ? 1 : Number.POSITIVE_INFINITY;
					const seen = { changes: 0, moved: 0 };
					storage.afterFirstBytes = () => {
						if (seen.changes >= cap) return;
						seen.changes++;
						if (touchChangeTime(root)) seen.moved++;
					};
					const held: { manager?: SessionManager } = {};
					const { result: outcome, hashed } = await hashersDuring(async () => {
						try {
							if (how === "a switch") {
								held.manager = SessionManager.create(dir.path(), sessions, storage, {
									suppressBreadcrumb: true,
								});
								await held.manager.setSessionFile(root, { admit: true });
							} else {
								held.manager = await SessionManager.open(root, undefined, storage, {
									suppressBreadcrumb: true,
								});
							}
							return "resolved";
						} catch (error) {
							return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
						}
					});
					try {
						// The first read takes no SHA-256; a read made again after it takes one; where that one's revision
						// moved too, the adoption's check reads the session once more, with a SHA-256 of its own.
						expect({
							outcome,
							leaf: outcome === "resolved" ? held.manager?.getLeafId() : undefined,
							changed: seen.changes > 0,
							everyChangeMoved: seen.moved === seen.changes,
							reads: storage.reads.length,
							wholeDigests: hashed.filter(bytes => bytes >= session.text.length).length,
						}).toEqual({
							outcome: "resolved",
							leaf: session.leaf,
							changed: mode !== "no",
							everyChangeMoved: true,
							reads: mode === "no" ? 1 : mode === "one" ? 2 : 3,
							wholeDigests: mode === "no" ? 0 : mode === "one" ? 1 : 2,
						});
					} finally {
						await held.manager?.close();
					}
				}, 120_000);
			}
		}
	}
});

describe("a cut read on file storage", () => {
	for (const namesRevisions of [true, false]) {
		const says = namesRevisions
			? "names a revision: one SHA-256, of its window, and no proof"
			: "names no revision: the SHA-256 of its window and of its head, in its proof";
		it(
			says,
			async () => {
				using dir = TempDir.createSync("@omp-file-digest-cut-");
				const file = dir.join("cut.jsonl");
				fs.writeFileSync(file, customChain(dir.path(), "c", 8, 300_000));
				const bytes = fs.readFileSync(file);
				const storage = namesRevisions ? new FileSessionStorage() : new UnrevisedFileStorage();
				const from = bytes.length - SESSION_TAIL_FIRST_WINDOW_BYTES;
				const { result: cut, hashed } = await hashersDuring(() => readSessionCut(file, storage, from, () => {}));
				if (!cut) throw new Error("Expected the cut read to give the session's head");
				const window = new Bun.CryptoHasher("sha256").update(bytes.subarray(cut.from)).digest("hex");
				expect({
					named: cut.revision !== undefined,
					size: cut.size,
					sha256: cut.sha256,
					proof: cut.proof?.kind,
					hashers: hashed.length,
					windowHashed: hashed.includes(bytes.length - cut.from),
				}).toEqual({
					named: namesRevisions,
					size: bytes.length,
					sha256: window,
					proof: namesRevisions ? undefined : "cut",
					hashers: namesRevisions ? 1 : 2,
					windowHashed: true,
				});
			},
			60_000,
		);
	}
});
