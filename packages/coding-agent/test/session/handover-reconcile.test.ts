/**
 * A write that owes no content change keeps a file another writer renamed over the session when that file holds the
 * session's entries in order (a copy of the same bytes, as a handover clone's first publish of an unchanged journal
 * leaves), and appends after it instead of republishing. Those lines are another writer's bytes: no resume record is
 * built on them until the session's next whole write, so a later open of the session answers as a full read does. A
 * title change made while that write waits for the session's older entries is a change it owes, so it republishes
 * and a reopen shows the title. An open from the newest compaction whose file another writer renamed a file of the
 * same size over before its last stat expects no file it read, so its first write reads the file back and keeps the
 * other writer's entry.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, WRITE_CONFLICT_READ } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type ExpectedFile,
	FileSessionStorage,
	type SessionFileIdentity,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseTitleSlotFromContent } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { deterministic, generateEveryKindSession, openFullReference, pathSince, user } from "./resume-tail-fixture";

/** The options a session manager opens its writer with ({@link FileSessionStorage.openWriter}). */
interface WriterOptions {
	flags?: "a" | "w";
	onError?: (err: Error) => void;
	expected?: () => ExpectedFile | undefined;
	onAppended?: (next: ExpectedFile) => void;
}

/**
 * File storage that counts its whole publishes and the appends its writers landed; with `holdNextRead()`, its next
 * chunked read starts only once `release` resolves.
 */
class CountingStorage extends FileSessionStorage {
	wholePublishes = 0;
	appends = 0;
	#held: { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;

	holdNextRead(): { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } {
		this.#held = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		return this.#held;
	}

	override writeLinesSync(fpath: string, lines: Iterable<string>, options?: SessionStorageWriteOptions): void {
		this.wholePublishes++;
		super.writeLinesSync(fpath, lines, options);
	}

	override async writeLinesAtomic(fpath: string, lines: Iterable<string>, options?: WriteTextAtomicOptions) {
		this.wholePublishes++;
		await super.writeLinesAtomic(fpath, lines, options);
	}

	override openWriter(fpath: string, options?: WriterOptions): SessionStorageWriter {
		const writer = super.openWriter(fpath, options);
		const appendSync = writer.appendSync?.bind(writer);
		if (appendSync) {
			writer.appendSync = line => {
				appendSync(line);
				this.appends++;
			};
		}
		return writer;
	}

	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		const chunks =
			view === "stored" ? super.readChunks(file, fromByte, view, maxBytes) : super.readChunks(file, fromByte);
		const held = this.#held;
		if (!held) return chunks;
		this.#held = undefined;
		return (async function* () {
			held.reached.resolve();
			await held.release.promise;
			yield* chunks;
		})();
	}
}

/** {@link CountingStorage} that runs `replace` once, right before its `at`-th identification of a file. */
class ReplacedBeforeIdentify extends CountingStorage {
	identified = 0;

	constructor(
		readonly at: number,
		readonly replace: () => void,
	) {
		super();
	}

	override identifySync(fpath: string): SessionFileIdentity {
		if (++this.identified === this.at) this.replace();
		return super.identifySync(fpath);
	}
}

function conflictReads(): number {
	return SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0;
}

/** A session of about 1.5 MB with two compactions, which a file storage opens from the newest one on. */
async function generated(dir: TempDir): Promise<string> {
	const undo = deterministic();
	try {
		return (await generateEveryKindSession(dir.path())).file;
	} finally {
		undo();
	}
}

async function openPartially(file: string, storage: FileSessionStorage): Promise<SessionManager> {
	const before = { ...SessionManager.transcriptLoads };
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	if (pathSince(before) !== "partial") throw new Error("Expected the session opened from its newest compaction");
	return manager;
}

/** Whether the compaction `id` is stored with a resume record. */
function storedWithResume(file: string, id: string): boolean {
	const entry = parseSessionContent(fs.readFileSync(file, "utf8")).entries.find(candidate => candidate.id === id);
	if (entry?.type !== "compaction") throw new Error("Expected the stored compaction");
	return entry.resume !== undefined;
}

/** Whether an open of `file` on file storage gives what a full read of it gives. */
async function answersAsFullRead(file: string): Promise<boolean> {
	const opened = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	const full = await openFullReference(file, path.dirname(file), fs.readFileSync(file, "utf8"));
	const same =
		opened.getLeafId() === full.getLeafId() &&
		JSON.stringify(opened.buildSessionContext()) === JSON.stringify(full.buildSessionContext());
	await opened.close();
	await full.close();
	return same;
}

/** Another writer's copy of the bytes at `file`, renamed over it. */
function renameCopyOver(file: string): void {
	const staged = `${file}.another-writer`;
	fs.writeFileSync(staged, fs.readFileSync(file));
	fs.renameSync(staged, file);
}

describe("a write after another writer renamed a copy of the same bytes over the session file", () => {
	for (const loaded of [true, false]) {
		it(`appends with no whole publish, stores the next compaction without a resume record, and a later open answers as a full read (${loaded ? "every entry loaded" : "read from the newest compaction"})`, async () => {
			using dir = TempDir.createSync("@omp-handover-reconcile-");
			const file = await generated(dir);
			const storage = new CountingStorage();
			const manager = await openPartially(file, storage);
			if (loaded) await manager.loadHistory();
			renameCopyOver(file);
			const published = storage.wholePublishes;
			const appends = storage.appends;
			const reads = conflictReads();

			const kept = manager.appendMessage(user("after the other writer's copy"));
			await manager.flush();
			const compaction = manager.appendCompaction("summary after the other writer's copy", undefined, kept, 1000);
			await manager.flush();
			const counted = {
				wholePublishes: storage.wholePublishes - published,
				appended: storage.appends > appends,
				reads: conflictReads() - reads,
			};
			await manager.close();

			expect({
				...counted,
				resume: storedWithResume(file, compaction),
				fullRead: await answersAsFullRead(file),
			}).toEqual({ wholePublishes: 0, appended: true, reads: 1, resume: false, fullRead: true });
		}, 60_000);
	}

	it("writes a title changed while that write waits for the older entries into the title slot, and a reopen shows it", async () => {
		using dir = TempDir.createSync("@omp-handover-reconcile-");
		const file = await generated(dir);
		const storage = new CountingStorage();
		const manager = await openPartially(file, storage);
		renameCopyOver(file);
		const held = storage.holdNextRead();

		manager.appendMessage(user("after the other writer's copy"));
		await held.reached.promise;
		const naming = manager.setSessionName("renamed while the write waits", "user");
		held.release.resolve();
		await naming;
		await manager.flush();
		const slot = parseTitleSlotFromContent(fs.readFileSync(file, "utf8"))?.title;
		await manager.close();
		const reopened = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const name = reopened.getSessionName();
		await reopened.close();

		expect({ slot, name }).toEqual({ slot: "renamed while the write waits", name: "renamed while the write waits" });
	}, 60_000);
});

describe("an open from the newest compaction whose file another writer renamed a file of the same size over before its last stat", () => {
	it("reads the file back at the first write and keeps the other writer's entry", async () => {
		using dir = TempDir.createSync("@omp-handover-reconcile-");
		const file = await generated(dir);
		const original = fs.readFileSync(file, "utf8");
		// Their file is the session with its last entry replaced by one of theirs, whose id has the same length.
		const lastId = parseSessionContent(original).entries.at(-1)!.id;
		const theirId = "f".repeat(lastId.length);
		const theirs = original.replace(`"id":"${lastId}"`, `"id":"${theirId}"`);
		// The open identifies the file before it reads it and once after: their file lands between the reads and the
		// second.
		const storage = new ReplacedBeforeIdentify(2, () => {
			const staged = `${file}.another-writer`;
			fs.writeFileSync(staged, theirs);
			fs.renameSync(staged, file);
		});
		const manager = await openPartially(file, storage);
		const opened = { identified: storage.identified, held: manager.getEntry(theirId) !== undefined };
		const reads = conflictReads();

		const ours = manager.appendMessage(user("after the other writer's file"));
		await manager.flush();
		const atWrite = { reads: conflictReads() - reads, held: manager.getEntry(theirId) !== undefined };
		await manager.close();
		const stored = parseSessionContent(fs.readFileSync(file, "utf8")).entries.map(entry => entry.id);

		expect({ opened, atWrite, stored: [theirId, ours].map(id => stored.includes(id)) }).toEqual({
			opened: { identified: 2, held: false },
			atWrite: { reads: 1, held: true },
			stored: [true, true],
		});
	}, 60_000);
});
