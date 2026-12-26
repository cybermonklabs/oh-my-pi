import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectThreads } from "@oh-my-pi/pi-coding-agent/memories";
import { closeMemoryDb, openMemoryDb, upsertThreads } from "@oh-my-pi/pi-coding-agent/memories/storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

describe("collectThreads", () => {
	let tempDir: string;
	const collect = (activeThreadId?: string) =>
		collectThreads(
			{
				sessionManager: {
					getSessionDir: () => tempDir,
					getCwd: () => tempDir,
					getSessionId: () => "current",
					getStorage: () => new FileSessionStorage(),
				},
			} as unknown as AgentSession,
			activeThreadId,
		);
	const header = (id: string, cwd: string) => `${JSON.stringify({ type: "session", id, cwd })}\n`;
	const summary = async (activeThreadId?: string) =>
		(await collect(activeThreadId)).map(t => [t.id, t.cwd, t.sourceKind]).sort();

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collect-threads-test-"));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("parses session headers, skips the active thread and non-jsonl files, and degrades malformed entries", async () => {
		await Bun.write(
			path.join(tempDir, "sess-1.jsonl"),
			`${header("custom-id-1", "/projects/my-app")}{"type":"user"}\n`,
		);
		await Bun.write(path.join(tempDir, "active.jsonl"), header("active-thread", "/work"));
		await Bun.write(path.join(tempDir, "notes.txt"), "not a session");
		await Bun.write(path.join(tempDir, "broken.jsonl"), "{invalid json\n");
		// A malformed file degrades to its filename as id and an empty cwd.
		const broken = ["broken", "", "cli"];
		expect(await summary("active-thread")).toEqual([broken, ["custom-id-1", "/projects/my-app", "cli"]]);
	});

	it("falls back to a full read when the header crosses the head-cap boundary", async () => {
		const longTitle = `${JSON.stringify({ type: "title", title: "a".repeat(65530) })}\n`;
		await Bun.write(
			path.join(tempDir, "padded.jsonl"),
			`${longTitle}${header("boundary-id", "/boundary/dir")}tail\n`,
		);
		expect(await summary()).toEqual([["boundary-id", "/boundary/dir", "cli"]]);
	});

	it("extracts the header of a large session without reading its whole body", async () => {
		const filePath = path.join(tempDir, "big-session.jsonl");
		const body = `${JSON.stringify({ type: "assistant", message: "x".repeat(1000) })}\n`.repeat(250);
		await Bun.write(filePath, header("big-id", "/big/project") + body);
		const originalFile = Bun.file.bind(Bun);
		const fileSpy = spyOn(Bun, "file").mockImplementation(((arg: string, options?: BlobPropertyBag) => {
			const file = originalFile(arg, options);
			if (arg === filePath) {
				file.text = async () => {
					throw new Error("full session body read");
				};
			}
			return file;
		}) as typeof Bun.file);
		try {
			expect(await summary()).toEqual([["big-id", "/big/project", "cli"]]);
		} finally {
			fileSpy.mockRestore();
		}
	});

	// If this regresses, every memory startup reads every past session again, or a session first
	// seen before its header was written keeps its file name as id and no project for good.
	it("reads only the sessions the memory store lacks, and again a session stored without a header", async () => {
		const knownFile = path.join(tempDir, "known.jsonl");
		await Bun.write(knownFile, '{"type":"session","id":"known-id","cwd":"/work"}\n');
		const tenSecondsAgo = new Date(Date.now() - 10_000);
		await fs.utimes(knownFile, tenSecondsAgo, tenSecondsAgo);
		const lateFile = path.join(tempDir, "late.jsonl");
		await Bun.write(lateFile, "");
		const storage = new FileSessionStorage();
		const session = {
			sessionManager: { getSessionDir: () => tempDir, getStorage: () => storage },
		} as unknown as AgentSession;
		const db = openMemoryDb(path.join(tempDir, "state.db"));
		try {
			upsertThreads(db, await collectThreads(session, undefined, db));
			await Bun.write(lateFile, '{"type":"session","id":"late-id","cwd":"/late"}\n');
			const textReads = spyOn(storage, "readText");

			const threads = await collectThreads(session, undefined, db);

			expect(textReads.mock.calls.map(call => call[0])).toEqual([lateFile]);
			expect(threads.map(thread => [thread.id, thread.cwd]).sort()).toEqual([
				["known-id", "/work"],
				["late-id", "/late"],
			]);
		} finally {
			closeMemoryDb(db);
		}
	});

	// If this regresses, a session moved to another project in place (its header rewritten at the same
	// path) keeps the old project in memory for good, also when the rewrite lands within the same
	// second and leaves the file's size as it was.
	it("reads again a known session whose file changed since its thread row", async () => {
		const movedFile = path.join(tempDir, "moved.jsonl");
		const second = Math.floor(Date.now() / 1000) * 1000 - 10_000;
		await Bun.write(movedFile, '{"type":"session","id":"moved-id","cwd":"/before"}\n');
		await fs.utimes(movedFile, new Date(second + 100), new Date(second + 100));
		const storage = new FileSessionStorage();
		const session = {
			sessionManager: { getSessionDir: () => tempDir, getStorage: () => storage },
		} as unknown as AgentSession;
		const db = openMemoryDb(path.join(tempDir, "state.db"));
		try {
			upsertThreads(db, await collectThreads(session, undefined, db));
			await Bun.write(movedFile, '{"type":"session","id":"moved-id","cwd":"/after_"}\n');
			await fs.utimes(movedFile, new Date(second + 600), new Date(second + 600));

			const threads = await collectThreads(session, undefined, db);

			expect(threads.map(thread => [thread.id, thread.cwd])).toEqual([["moved-id", "/after_"]]);
		} finally {
			closeMemoryDb(db);
		}
	});

	// If this regresses, a session whose header is rewritten at the same size, within the timestamp
	// step of the moment its stamp was taken, keeps the old project in memory for good.
	it("reads again a session whose stamp was taken within its file's timestamp step", async () => {
		const movedFile = path.join(tempDir, "moved.jsonl");
		// Ahead of the clock, so the stamp is racy however long the steps below take.
		const tick = new Date(Date.now() + 60_000);
		await Bun.write(movedFile, '{"type":"session","id":"moved-id","cwd":"/before"}\n');
		await fs.utimes(movedFile, tick, tick);
		const storage = new FileSessionStorage();
		const session = {
			sessionManager: { getSessionDir: () => tempDir, getStorage: () => storage },
		} as unknown as AgentSession;
		const db = openMemoryDb(path.join(tempDir, "state.db"));
		try {
			upsertThreads(db, await collectThreads(session, undefined, db));
			await Bun.write(movedFile, '{"type":"session","id":"moved-id","cwd":"/after_"}\n');
			await fs.utimes(movedFile, tick, tick);

			const threads = await collectThreads(session, undefined, db);

			expect(threads.map(thread => [thread.id, thread.cwd])).toEqual([["moved-id", "/after_"]]);
		} finally {
			closeMemoryDb(db);
		}
	});

	// If this regresses, a same-size rewrite within the file's timestamp step keeps the old header's project, or
	// every start reads the header again of a session whose stamp was taken past that step.
	it("reads again a session whose stamp was taken within 2 s of its change time", async () => {
		const file = path.join(tempDir, "racy.jsonl");
		await Bun.write(file, header("racy-id", "/work"));
		const { mtimeMs } = await fs.stat(file);
		const storage = new FileSessionStorage();
		const session = {
			sessionManager: { getSessionDir: () => tempDir, getStorage: () => storage },
		} as unknown as AgentSession;
		const db = openMemoryDb(path.join(tempDir, "state.db"));
		try {
			const readsAfterStampAt = async (offsetMs: number) => {
				setSystemTime(new Date(mtimeMs + offsetMs));
				try {
					upsertThreads(db, await collectThreads(session, undefined, db));
				} finally {
					setSystemTime();
				}
				const reads = spyOn(storage, "readText");
				try {
					await collectThreads(session, undefined, db);
					return reads.mock.calls.map(call => call[0]);
				} finally {
					reads.mockRestore();
				}
			};

			expect([await readsAfterStampAt(1_900), await readsAfterStampAt(2_100)]).toEqual([[file], []]);
		} finally {
			closeMemoryDb(db);
		}
	});
});
