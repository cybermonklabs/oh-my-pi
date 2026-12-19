import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectThreads } from "@oh-my-pi/pi-coding-agent/memories";
import { closeMemoryDb, openMemoryDb, upsertThreads } from "@oh-my-pi/pi-coding-agent/memories/storage";

function makeFakeSession(sessionDir: string): AgentSession {
	return {
		sessionManager: {
			getSessionDir: () => sessionDir,
			getCwd: () => sessionDir,
			getSessionId: () => "current-active-session",
			getStorage: () => new FileSessionStorage(),
		},
	} as unknown as AgentSession;
}

describe("collectThreads", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collect-threads-test-"));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("parses header from standard session file", async () => {
		const filePath = path.join(tempDir, "sess-1.jsonl");
		await Bun.write(
			filePath,
			'{"type":"session","id":"custom-id-1","cwd":"/projects/my-app"}\n{"type":"user","message":"hi"}\n',
		);

		const threads = await collectThreads(makeFakeSession(tempDir));
		expect(threads.length).toBe(1);
		expect(threads[0]?.id).toBe("custom-id-1");
		expect(threads[0]?.cwd).toBe("/projects/my-app");
		expect(threads[0]?.sourceKind).toBe("cli");
	});

	it("filters out the current active thread", async () => {
		const activeFile = path.join(tempDir, "active.jsonl");
		await Bun.write(activeFile, '{"type":"session","id":"active-thread","cwd":"/work"}\n');
		const otherFile = path.join(tempDir, "other.jsonl");
		await Bun.write(otherFile, '{"type":"session","id":"other-thread","cwd":"/work"}\n');

		const threads = await collectThreads(makeFakeSession(tempDir), "active-thread");
		expect(threads.length).toBe(1);
		expect(threads[0]?.id).toBe("other-thread");
	});

	it("ignores non-jsonl files and degrades malformed entries gracefully", async () => {
		await Bun.write(path.join(tempDir, "notes.txt"), "not a session");
		await Bun.write(path.join(tempDir, "broken.jsonl"), "{invalid json\n");
		await Bun.write(path.join(tempDir, "empty.jsonl"), "");

		const threads = await collectThreads(makeFakeSession(tempDir));
		// broken.jsonl should degrade to id from filename ("broken") and cwd=""
		const broken = threads.find(t => t.id === "broken");
		expect(broken).toBeDefined();
		expect(broken?.cwd).toBe("");
	});

	it("falls back to full read when header crosses the head-cap boundary", async () => {
		const filePath = path.join(tempDir, "padded-boundary.jsonl");
		// Pad the title line so the session header starts near ~64 KB and crosses the boundary
		const longTitle = '{"type":"title","title":"' + "a".repeat(65530) + '"}\n';
		const sessionHeader = '{"type":"session","id":"boundary-id","cwd":"/boundary/dir"}\n';
		await Bun.write(filePath, longTitle + sessionHeader + "tail\n");

		const threads = await collectThreads(makeFakeSession(tempDir));
		expect(threads.length).toBe(1);
		expect(threads[0]?.id).toBe("boundary-id");
		expect(threads[0]?.cwd).toBe("/boundary/dir");
	});

	it("extracts header from a large session file whose body exceeds the head cap", async () => {
		const filePath = path.join(tempDir, "big-session.jsonl");
		// Session header line (~70 bytes), then 250 KB of conversation lines
		const header = '{"type":"session","id":"big-id","cwd":"/big/project"}\n';
		const bigBody = ('{"type":"assistant","message":"' + "x".repeat(1000) + '"}\n').repeat(250);
		await Bun.write(filePath, header + bigBody);

		let fullTextReads = 0;
		const originalFile = Bun.file.bind(Bun);
		const fileSpy = spyOn(Bun, "file").mockImplementation(
			(arg: string | URL | Uint8Array | ArrayBufferLike | number, options?: BlobPropertyBag) => {
				const file = originalFile(arg as string, options);
				if (arg === filePath) {
					file.text = async () => {
						fullTextReads++;
						throw new Error("full session body read");
					};
				}
				return file;
			},
		);

		try {
			const threads = await collectThreads(makeFakeSession(tempDir));
			expect(fullTextReads).toBe(0);
			expect(threads.length).toBe(1);
			expect(threads[0]?.id).toBe("big-id");
			expect(threads[0]?.cwd).toBe("/big/project");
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
});
