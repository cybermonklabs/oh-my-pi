/**
 * The store of older entries only appends: an entry that a write changed goes
 * back to the store as a new record and leaves its old record behind, so a
 * long session's store grows without bound. Once enough of the store is in
 * records that no entry names, the store is rewritten without them, and the
 * entries name the copies. Readers that hold a copy of an entry, a snapshot
 * taken to roll a switch back, and a rewrite that fails all keep every
 * record readable.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { copyColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import {
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { coldDirIn } from "../helpers/account-id";
import { HAS_PROC_FD } from "../helpers/open-descriptors";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const TURNS = 40;
const EDITED = 10;
const ROUNDS = 20;

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}
const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 });
const message = (id: string, parentId: string | null, body: object) => ({
	type: "message",
	id,
	parentId,
	timestamp: TIMESTAMP,
	message: body,
});

/** A session of {@link TURNS} turns with bodies of `bodyBytes`, then a compaction that keeps the last turn, then one more prompt. */
async function writeSession(dir: string, bodyBytes: number): Promise<string> {
	const body = "x".repeat(bodyBytes);
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	const lines: object[] = [header];
	let parentId: string | null = null;
	for (let turn = 1; turn <= TURNS; turn++) {
		lines.push(message(`u${turn}`, parentId, user(`u${turn} ${body}`)));
		lines.push(message(`a${turn}`, `u${turn}`, assistant(`a${turn} ${body}`)));
		parentId = `a${turn}`;
	}
	lines.push({
		type: "compaction",
		id: "c1",
		parentId,
		timestamp: TIMESTAMP,
		summary: "c1 summary",
		firstKeptEntryId: `u${TURNS}`,
		tokensBefore: 1000,
	});
	lines.push(message("tail", "c1", user("tail")));
	const file = path.join(dir, "session.jsonl");
	await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
	return file;
}

/** Bytes of the distinct records the entries name: a cold entry's record, and the former record of one made whole. */
function namedBytes(entries: readonly object[]): number {
	const seen = new Map<string, number>();
	for (const entry of entries) {
		const symbols = Object.getOwnPropertySymbols(entry);
		const slot = (name: string) => {
			const key = symbols.find(symbol => symbol.description === name);
			return key ? Reflect.get(entry, key) : undefined;
		};
		const store = slot("omp.coldStore");
		if (store) seen.set(`${slot("omp.coldOffset")}`, slot("omp.coldLength"));
		const former = slot("omp.coldFormer") as { offset: number; length: number } | undefined;
		if (former) seen.set(`${former.offset}`, former.length);
	}
	let total = 0;
	for (const length of seen.values()) total += length;
	return total;
}

/**
 * This process's open store files under temporary directory `tmp`, each with its size on disk. Only the store's
 * directory is read: the test logger also writes under the temporary directory.
 */
function openFilesUnder(tmp: string): Array<{ target: string; size: number }> {
	const dir = coldDirIn(tmp);
	const found: Array<{ target: string; size: number }> = [];
	for (const fd of fs.readdirSync("/proc/self/fd")) {
		try {
			const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
			if (target.startsWith(`${dir}${path.sep}`))
				found.push({ target, size: fs.statSync(`/proc/self/fd/${fd}`).size });
		} catch {
			// Closed between the listing and the read.
		}
	}
	return found;
}

/** Run full collections and let the finalizers that close collected stores' files run. */
async function collect(): Promise<void> {
	for (let round = 0; round < 20; round++) {
		await Bun.sleep(0);
		Bun.gc(true);
	}
	await Bun.sleep(5);
}

/** Edit the bodies of the first {@link EDITED} replies, {@link ROUNDS} times, putting them back in the store each round. */
function editRounds(manager: SessionManager, body: string): void {
	for (let round = 0; round < ROUNDS; round++) {
		for (let turn = 1; turn <= EDITED; turn++) {
			manager.updateEntryBody(`a${turn}`, entry => {
				if (entry.type === "message" && entry.message.role === "assistant") {
					entry.message.content = [{ type: "text", text: `a${turn} r${round} ${body}` }];
				}
			});
		}
		manager.recoolEntries();
	}
}

/** The first text of entry `id`'s message, read through its accessors when it is cold. */
function textOf(entry: SessionEntry | undefined): string | undefined {
	if (entry?.type !== "message" || !("content" in entry.message)) return undefined;
	const content = entry.message.content;
	return Array.isArray(content) && content[0]?.type === "text" ? content[0].text : undefined;
}

/** Which reply texts differ from what they should hold: the edited ones their last round, the others the original. */
function wrongReplies(entries: readonly SessionEntry[], body: string, edited: boolean): string[] {
	const wrong: string[] = [];
	for (let turn = 1; turn <= TURNS; turn++) {
		const reply = entries.find(entry => entry.id === `a${turn}`);
		const expected = edited && turn <= EDITED ? `a${turn} r${ROUNDS - 1} ${body}` : `a${turn} ${body}`;
		if (textOf(reply) !== expected) wrong.push(`a${turn}`);
		if (textOf(entries.find(entry => entry.id === `u${turn}`)) !== `u${turn} ${body}`) wrong.push(`u${turn}`);
	}
	return wrong;
}

/** Tool result sizes, cycled: 2 KiB to 64 KiB. */
const RESULT_BYTES = [2, 4, 8, 16, 32, 64, 3, 12, 48, 6].map(k => k * 1024);

/**
 * Append `turns` tool-using turns through the manager's API, building the context after each one as a session does,
 * with a compaction every 25 turns that keeps the last 5.
 */
function growSession(manager: SessionManager, turns: number): void {
	const prompts: string[] = [];
	for (let turn = 0; turn < turns; turn++) {
		prompts.push(manager.appendMessage({ role: "user", content: `turn ${turn}`, timestamp: Date.now() }));
		const id = `call-${turn}`;
		manager.appendMessage({
			...assistant(""),
			content: [{ type: "toolCall", id, name: "read", arguments: { path: `/f/${turn}` } }],
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: `result ${turn} `.padEnd(RESULT_BYTES[turn % RESULT_BYTES.length]!, "z") }],
			isError: false,
			timestamp: Date.now(),
		});
		manager.appendMessage({ ...assistant(`reply ${turn} `.padEnd(1500, "y")), timestamp: Date.now() });
		if ((turn + 1) % 25 === 0) {
			manager.appendCompaction(`summary ${turn}`, undefined, prompts[prompts.length - 5]!, 100_000);
		}
		manager.buildSessionContext();
	}
}

describe.skipIf(!HAS_PROC_FD || process.getuid === undefined)("rewriting the store of older entries", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	async function openSession(bodyBytes: number) {
		const dir = TempDir.createSync("@omp-cold-compaction-");
		const tmp = TempDir.createSync("@omp-cold-compaction-tmp-");
		cleanups.push(() => {
			dir.removeSync();
			tmp.removeSync();
		});
		const file = await writeSession(dir.path(), bodyBytes);
		vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
		const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		manager.buildSessionContext();
		return { manager, tmp: tmp.path(), body: "x".repeat(bodyBytes) };
	}

	/**
	 * A session of 300 tool-using turns, written to its file and opened again: the open reads it from its newest
	 * compaction's cut on, and the entries before the cut are read when {@link SessionManager.loadHistory} asks.
	 */
	async function openGrownSession() {
		const dir = TempDir.createSync("@omp-cold-compaction-");
		const tmp = TempDir.createSync("@omp-cold-compaction-tmp-");
		cleanups.push(() => {
			dir.removeSync();
			tmp.removeSync();
		});
		vi.spyOn(os, "tmpdir").mockReturnValue(tmp.path());
		const storage = new FileSessionStorage();
		const cwd = path.join(dir.path(), "project");
		fs.mkdirSync(cwd, { recursive: true });
		const file = path.join(dir.path(), "sessions", "session.jsonl");
		const writer = await SessionManager.open(file, undefined, storage, { initialCwd: cwd, suppressBreadcrumb: true });
		growSession(writer, 300);
		await writer.flush();
		await writer.close();
		const manager = await SessionManager.open(file, undefined, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		cleanups.push(() => manager.close());
		manager.buildSessionContext();
		return { manager, file, tmp: tmp.path() };
	}

	it("rewrites a store that the same entries edited 20 times filled, to about the bytes they name, with one open file", async () => {
		const { manager, tmp, body } = await openSession(16 * 1024);
		const start = manager.coldStoreStats().storeBytes;
		const startFiles = openFilesUnder(tmp);
		editRounds(manager, body);
		await collect();
		const end = manager.coldStoreStats();
		const named = namedBytes(manager.getEntries());
		const files = openFilesUnder(tmp);
		console.log(
			JSON.stringify({
				test: "edit-20",
				start,
				startFiles,
				end: end.storeBytes,
				named,
				ratio: end.storeBytes / named,
				files,
			}),
		);
		expect({
			withinOneAndAHalf: end.storeBytes <= 1.5 * named,
			openFiles: files.length,
			fileWithinOneAndAHalf: (files[0]?.size ?? 0) <= 1.5 * named,
			wrong: wrongReplies(manager.getEntries(), body, true),
		}).toEqual({ withinOneAndAHalf: true, openFiles: 1, fileWithinOneAndAHalf: true, wrong: [] });
	});

	// Control: the leaf moving across the cut and back makes entries whole and cold again, each taking its record
	// back, so nothing is left behind and the store is not rewritten: the same file, the same bytes. The first trip
	// writes the records of the entries kept whole at the start; the trips after it write nothing.
	it("leaves a store alone when the leaf moves across the cut and back", async () => {
		const { manager, tmp, body } = await openSession(64 * 1024);
		const tripAcrossTheCut = () => {
			manager.branch("a5");
			manager.buildSessionContext();
			manager.branch("tail");
			manager.buildSessionContext();
		};
		tripAcrossTheCut();
		const start = manager.coldStoreStats().storeBytes;
		const startFiles = openFilesUnder(tmp).map(file => file.target);
		for (let round = 0; round < 100; round++) tripAcrossTheCut();
		await collect();
		const end = manager.coldStoreStats().storeBytes;
		const named = namedBytes(manager.getEntries());
		const files = openFilesUnder(tmp).map(file => file.target);
		console.log(JSON.stringify({ test: "leaf-moves", start, end, named, startFiles, files }));
		expect({
			storeAboveRewriteSize: start > 4 * 1024 * 1024,
			end,
			named,
			files,
			wrong: wrongReplies(manager.getEntries(), body, false),
		}).toEqual({ storeAboveRewriteSize: true, end: start, named: start, files: startFiles, wrong: [] });
	});

	it("keeps copies of entries readable across a rewrite, and closes the old file once they go", async () => {
		const { manager, tmp, body } = await openSession(16 * 1024);
		const startFiles = openFilesUnder(tmp);
		// A reader that copied the branch before the edits (a deferred reader, an extension) reads it as it was.
		let copies: SessionEntry[] | undefined = manager
			.getEntries()
			.map(entry => (isColdEntry(entry) ? copyColdEntry(entry) : entry));
		editRounds(manager, body);
		await collect();
		const whileHeld = openFilesUnder(tmp);
		const copiesWrong = wrongReplies(copies, body, false);
		copies = undefined;
		await collect();
		const afterRelease = openFilesUnder(tmp);
		console.log(JSON.stringify({ test: "copies", startFiles, whileHeld, afterRelease }));
		expect({
			rewritten: whileHeld.some(file => !startFiles.some(start => start.target === file.target)),
			oldFileHeld: whileHeld.some(file => file.target === startFiles[0]?.target),
			copiesWrong,
			afterRelease: afterRelease.length,
			wrong: wrongReplies(manager.getEntries(), body, true),
		}).toEqual({ rewritten: true, oldFileHeld: true, copiesWrong: [], afterRelease: 1, wrong: [] });
	});

	it("keeps a snapshot taken before a rewrite readable when it is rolled back to", async () => {
		const { manager, tmp, body } = await openSession(16 * 1024);
		const startFiles = openFilesUnder(tmp);
		const snapshot = manager.captureState();
		editRounds(manager, body);
		await collect();
		const rewritten = openFilesUnder(tmp).some(file => !startFiles.some(start => start.target === file.target));
		manager.restoreState(snapshot);
		manager.buildSessionContext();
		const rolledBackWrong = wrongReplies(manager.getEntries(), body, true);
		// The rolled-back manager still writes and reads its entries.
		manager.updateEntryBody("a1", entry => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				entry.message.content = [{ type: "text", text: `a1 r${ROUNDS - 1} ${body}` }];
			}
		});
		manager.recoolEntries();
		await collect();
		console.log(JSON.stringify({ test: "rollback", startFiles, files: openFilesUnder(tmp) }));
		expect({ rewritten, rolledBackWrong, afterWrite: wrongReplies(manager.getEntries(), body, true) }).toEqual({
			rewritten: true,
			rolledBackWrong: [],
			afterWrite: [],
		});
	});

	it("keeps the old file in use when the rewrite cannot copy a record", async () => {
		const { manager, tmp, body } = await openSession(16 * 1024);
		const startFiles = openFilesUnder(tmp);
		const open = ColdEntryStore.open.bind(ColdEntryStore);
		let rewrites = 0;
		vi.spyOn(ColdEntryStore, "open").mockImplementation(blobs => {
			rewrites++;
			const store = open(blobs);
			vi.spyOn(store, "append").mockImplementation(() => {
				throw new Error("EIO: i/o error, read");
			});
			return store;
		});
		editRounds(manager, body);
		await collect();
		const files = openFilesUnder(tmp);
		console.log(
			JSON.stringify({
				test: "rewrite-fails",
				rewrites,
				startFiles,
				files,
				end: manager.coldStoreStats().storeBytes,
			}),
		);
		expect({
			rewriteTried: rewrites > 0,
			sameFile: files.map(file => file.target),
			wrong: wrongReplies(manager.getEntries(), body, true),
		}).toEqual({ rewriteTried: true, sameFile: startFiles.map(file => file.target), wrong: [] });
	});

	// A read of the entries before the cut writes their records to the store before it checks them: a read that
	// fails leaves them all behind, each time it runs.
	it("rewrites the store after reads of the entries before the cut that failed", async () => {
		const { manager, file, tmp } = await openGrownSession();
		const readFromCut = !manager.isHistoryLoaded();
		// Drop the 20th line, far before the cut: the entries before the cut no longer match the compaction's record.
		const bytes = fs.readFileSync(file);
		let at = 0;
		for (let line = 0; at < bytes.length && line < 20; at++) if (bytes[at] === 0x0a) line++;
		fs.writeFileSync(file, Buffer.concat([bytes.subarray(0, at), bytes.subarray(bytes.indexOf(0x0a, at) + 1)]));
		let failures = 0;
		for (let attempt = 0; attempt < 5; attempt++) {
			try {
				await manager.loadHistory("test");
			} catch (error) {
				// Only the check against the compaction's record fails: the store check after a read never throws.
				if (!(error instanceof Error) || !error.message.includes("do not match its resume record")) throw error;
				failures++;
			}
		}
		// A failed read marks nothing stale, so the convert pass of a context build does not check the store.
		manager.buildSessionContext();
		await collect();
		const end = manager.coldStoreStats().storeBytes;
		// The reads failed, so the manager holds only the branch it read from the cut.
		const named = namedBytes(manager.isHistoryLoaded() ? manager.getEntries() : manager.getLoadedBranch());
		const files = openFilesUnder(tmp);
		// The file as it was: the next read succeeds, and writes the records to the store the manager now holds.
		fs.writeFileSync(file, bytes);
		await manager.loadHistory("test");
		manager.buildSessionContext();
		await collect();
		const loaded = manager.isHistoryLoaded();
		const endAfterRead = manager.coldStoreStats().storeBytes;
		const namedAfterRead = loaded ? namedBytes(manager.getEntries()) : 0;
		const filesAfterRead = openFilesUnder(tmp);
		console.log(
			JSON.stringify({
				test: "failed-history-reads",
				jsonl: bytes.length,
				failures,
				end,
				named,
				files,
				endAfterRead,
				namedAfterRead,
				filesAfterRead,
			}),
		);
		expect({
			readFromCut,
			failures,
			withinOneAndAHalf: end <= 1.5 * named,
			openFiles: files.length,
			loaded,
			storeIsNamedAfterRead: namedAfterRead > 0 && endAfterRead === namedAfterRead,
			openFilesAfterRead: filesAfterRead.length,
		}).toEqual({
			readFromCut: true,
			failures: 5,
			withinOneAndAHalf: true,
			openFiles: 1,
			loaded: true,
			storeIsNamedAfterRead: true,
			openFilesAfterRead: 1,
		});
	});

	// Control: a read of the entries before the cut that succeeds names every record it writes, so the store is
	// not rewritten.
	it("leaves the store alone after a read of the entries before the cut that succeeds", async () => {
		const { manager, file, tmp } = await openGrownSession();
		const readFromCut = !manager.isHistoryLoaded();
		const rewrite = vi.spyOn(ColdEntryStore.prototype, "rewrite");
		await manager.loadHistory("test");
		await collect();
		const end = manager.coldStoreStats().storeBytes;
		const named = namedBytes(manager.getEntries());
		const files = openFilesUnder(tmp);
		console.log(
			JSON.stringify({
				test: "history-read",
				jsonl: fs.statSync(file).size,
				end,
				named,
				files,
				rewrites: rewrite.mock.calls.length,
			}),
		);
		expect({
			readFromCut,
			historyLoaded: manager.isHistoryLoaded(),
			rewrites: rewrite.mock.calls.length,
			storeAboveRewriteSize: end > 4 * 1024 * 1024,
			end,
			openFiles: files.length,
		}).toEqual({
			readFromCut: true,
			historyLoaded: true,
			rewrites: 0,
			storeAboveRewriteSize: true,
			end: named,
			openFiles: 1,
		});
	});

	it("rewrites the named records to compressed memory when the new file would cross the free-space floor", async () => {
		const { manager, tmp, body } = await openSession(16 * 1024);
		const statfsSync = fs.statfsSync;
		// A 4 GiB filesystem with 100 MiB free: under the 512 MiB floor, so no store write goes to a file.
		vi.spyOn(fs, "statfsSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
			if (!String(target).startsWith(tmp)) return Reflect.apply(statfsSync, fs, [target, options]);
			const blocks = (4 * 1024 * 1024 * 1024) / 4096;
			const free = (100 * 1024 * 1024) / 4096;
			return { type: 0, bsize: 4096, blocks, bfree: free, bavail: free, files: 0, ffree: 0 };
		}) as typeof fs.statfsSync);
		editRounds(manager, body);
		await collect();
		const end = manager.coldStoreStats();
		const named = namedBytes(manager.getEntries());
		const files = openFilesUnder(tmp);
		console.log(JSON.stringify({ test: "floor", end, named, files }));
		expect({
			inMemory: end.storeInMemory,
			withinOneAndAHalf: end.storeBytes <= 1.5 * named,
			openFiles: files.length,
			bytesOnDisk: files.reduce((sum, file) => sum + file.size, 0),
			wrong: wrongReplies(manager.getEntries(), body, true),
		}).toEqual({ inMemory: true, withinOneAndAHalf: true, openFiles: 1, bytesOnDisk: 0, wrong: [] });
	});
});
