/**
 * "Clear artifact cache" (debug menu) removes old tool artifacts and nothing
 * else: never a transcript, a subagent transcript, a transcript sidecar (kill
 * tombstone, backup, gc archive) or a session/project directory, whichever
 * storage holds the transcripts. It once removed every project directory whose
 * own mtime was old, transcripts included.
 */
import { SQL } from "bun";
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearArtifactCache, getArtifactCacheStats } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { openTestSqlClient } from "../helpers/sql-session-storage";

const DAY_MS = 24 * 60 * 60 * 1000;
const previousStorage = defaultSessionStorage();
const clients: SQL[] = [];
let tempDir: TempDir | undefined;

afterEach(async () => {
	setDefaultSessionStorage(previousStorage);
	for (const client of clients.splice(0)) await client.end();
	tempDir?.removeSync();
	tempDir = undefined;
});

function transcript(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-09-01T00:00:00.000Z", cwd: "/p" })}\n`;
}

/** Set the mtime of `target` and every path under it to `days` ago. */
async function age(target: string, days: number): Promise<void> {
	const when = new Date(Date.now() - days * DAY_MS);
	const stat = await fs.lstat(target);
	if (stat.isDirectory()) {
		for (const entry of await fs.readdir(target)) await age(path.join(target, entry), days);
	}
	await fs.utimes(target, when, when);
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch {
		return false;
	}
}

test("counts and clears recorded spills without claiming a similarly named local file or a file the copy skipped", async () => {
	tempDir = TempDir.createSync("@omp-artifact-clear-record-");
	const sessionsDir = tempDir.join("sessions");
	const source = path.join(sessionsDir, "--project--", "source");
	const destination = path.join(sessionsDir, "--project--", "destination");
	const storage = new FileSessionStorage();
	setDefaultSessionStorage(storage);
	const manager = new ArtifactManager(path.join(source, "local"), source);
	const copied = await manager.save("copied spill");
	const collision = await manager.save("spill that stays at the source");
	const unrecorded = "0mjlwa3k2-q7z0x4m1p9b2c";
	const sourceNotes = path.join(source, "local", `${unrecorded}.log`);
	const destinationNotes = path.join(destination, "local", `${collision}.log`);
	await Bun.write(sourceNotes, "source notes");
	await Bun.write(destinationNotes, "destination notes");

	await copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`, storage);
	const copiedFile = path.join(destination, "local", `${copied}.log`);
	expect(await Bun.file(copiedFile).text()).toBe("copied spill");
	expect(await Bun.file(destinationNotes).text()).toBe("destination notes");
	await age(sessionsDir, 40);

	expect((await getArtifactCacheStats(sessionsDir, 30)).count).toBe(3);
	expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: 3 });
	expect(await exists(copiedFile)).toBe(false);
	expect(await Bun.file(sourceNotes).text()).toBe("source notes");
	expect(await Bun.file(destinationNotes).text()).toBe("destination notes");
});

test("copies recorded spills without hard links and clears only the file the copy placed", async () => {
	using dir = TempDir.createSync("@omp-artifact-copy-no-links-");
	const sessionsDir = dir.join("sessions");
	const source = path.join(sessionsDir, "--project--", "source");
	const destination = path.join(sessionsDir, "--project--", "destination");
	const storage = new FileSessionStorage();
	setDefaultSessionStorage(storage);
	const manager = new ArtifactManager(path.join(source, "local"), source);
	const copied = await manager.save("copied spill");
	const collision = await manager.save("source spill");
	const copiedFile = path.join(destination, "local", `${copied}.log`);
	const occupiedFile = path.join(destination, "local", `${collision}.log`);
	await Bun.write(occupiedFile, "destination notes");
	await Bun.write(path.join(source, "notes.md"), "sibling file");

	const link = vi
		.spyOn(fs, "link")
		.mockRejectedValue(Object.assign(new Error("Operation not permitted"), { code: "EPERM" }));
	try {
		await copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`, storage);
	} finally {
		link.mockRestore();
	}

	expect(await Bun.file(copiedFile).text()).toBe("copied spill");
	expect(await Bun.file(path.join(destination, "notes.md")).text()).toBe("sibling file");
	await age(destination, 40);
	expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: 1 });
	expect(await exists(copiedFile)).toBe(false);
	expect(await Bun.file(occupiedFile).text()).toBe("destination notes");
});

test("keeps an old ordinary file that took a swept spill's name and won a copy collision", async () => {
	tempDir = TempDir.createSync("@omp-artifact-stale-record-");
	const sessionsDir = tempDir.join("sessions");
	const destination = path.join(sessionsDir, "--project--", "destination");
	const source = path.join(sessionsDir, "--project--", "source");
	const storage = new FileSessionStorage();
	setDefaultSessionStorage(storage);
	const destManager = new ArtifactManager(path.join(destination, "local"), destination);
	const id = await destManager.save("old spill");
	const destFile = (await destManager.getPath(id))!;
	await age(destFile, 40);
	expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: 1 });
	await Bun.write(`${destFile}.new`, "ordinary file");
	await fs.rename(`${destFile}.new`, destFile);
	const sourceManager = new ArtifactManager(path.join(source, "local"), source, undefined, () => id);
	await sourceManager.save("source spill");
	await copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`, storage);
	expect(await Bun.file(destFile).text()).toBe("ordinary file");
	await age(sessionsDir, 40);
	expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: 1 });
	expect(await Bun.file(destFile).text()).toBe("ordinary file");
});

test.each(["partial", "complete"] as const)(
	"keeps a spill appended after a %s record with no newline eligible for clearing",
	async last => {
		tempDir = TempDir.createSync("@omp-artifact-torn-record-");
		const sessionsDir = tempDir.join("sessions");
		const session = path.join(sessionsDir, "--project--", "session");
		const local = path.join(session, "local");
		const manager = new ArtifactManager(local, session);
		setDefaultSessionStorage(new FileSessionStorage());
		const record = path.join(local, ".spills");
		if (last === "partial") {
			await Bun.write(record, "0mjlwa3k2-q7z0x4m1p9b2");
		} else {
			await manager.save("first spill");
			await Bun.write(record, (await Bun.file(record).text()).trimEnd());
		}
		const id = await manager.save("next spill");
		await age(sessionsDir, 40);
		expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: last === "partial" ? 1 : 2 });
		expect(await manager.getPath(id)).toBeNull();
	},
);

test("copies ordinary .spills notes inside a nested folder named local", async () => {
	using dir = TempDir.createSync("@omp-artifact-copy-nested-local-");
	const source = dir.join("source");
	const destination = dir.join("destination");
	const notes = path.join("local", "research", "local", ".spills");
	await Bun.write(path.join(source, notes), "ordinary notes");
	await copySessionArtifacts(`${source}.jsonl`, `${destination}.jsonl`, new FileSessionStorage());
	expect(await Bun.file(path.join(destination, notes)).text()).toBe("ordinary notes");
});

for (const kind of ["file", "sql"] as const) {
	describe(`clear artifact cache on ${kind} storage`, () => {
		test("filters each spill by age, keeping fresh outputs in old sessions and clearing old outputs in fresh sessions", async () => {
			tempDir = TempDir.createSync(`@omp-artifact-clear-${kind}-`);
			const sessionsDir = tempDir.join("sessions");
			const projectDir = path.join(sessionsDir, "--project--");
			const session = path.join(projectDir, "2026-09-01_root.jsonl");
			const artifactsDir = session.slice(0, -".jsonl".length);
			const child = path.join(artifactsDir, "Worker.jsonl");
			const grandchild = path.join(artifactsDir, "Worker", "Worker.Helper.jsonl");
			const tombstone = `${child}.tombstone`;
			const backup = `${session}.bak`;
			const archive = path.join(artifactsDir, "Worker", "Old.jsonl.gz");
			const rootLog = path.join(artifactsDir, "1.bash.log");
			const nestedLog = path.join(artifactsDir, "Worker", "2.read.log");
			const freshSession = path.join(projectDir, "2026-10-01_fresh.jsonl");
			const freshArtifactsDir = freshSession.slice(0, -".jsonl".length);
			const freshLog = path.join(artifactsDir, "3.bash.log");
			const oldLogInFreshSession = path.join(freshArtifactsDir, "4.bash.log");

			let storage: SessionStorage;
			let client: SQL | undefined;
			if (kind === "file") {
				storage = new FileSessionStorage();
			} else {
				client = openTestSqlClient(`sqlite:${tempDir.join("sessions.db")}`);
				clients.push(client);
				storage = await SqlSessionStorage.create({ client });
			}
			setDefaultSessionStorage(storage);
			for (const [file, id] of [
				[session, "root"],
				[child, "worker"],
				[grandchild, "helper"],
				[freshSession, "fresh"],
			] as const) {
				await storage.writeText(file, transcript(id));
			}
			await storage.drain();
			if (client) {
				const oldMs = Date.now() - 40 * DAY_MS;
				await client.unsafe(`UPDATE omp_session_files SET mtime_ms = ? WHERE path != ?`, [oldMs, freshSession]);
				await storage.refresh?.();
			}
			await fs.mkdir(path.join(artifactsDir, "Worker"), { recursive: true });
			await Bun.write(tombstone, "");
			await Bun.write(backup, transcript("root"));
			await Bun.write(archive, "gz");
			await Bun.write(rootLog, "old tool output");
			await Bun.write(nestedLog, "old nested tool output");
			await Bun.write(freshLog, "previous tool output");
			await Bun.write(oldLogInFreshSession, "old output in fresh session");
			// User data that lives beside the tool artifacts: never a cache.
			const draft = path.join(artifactsDir, "draft.txt");
			const btw = path.join(artifactsDir, "btw", "conversation.json");
			const notArtifact = path.join(artifactsDir, "notes.log");
			await Bun.write(draft, "unsent prompt");
			await Bun.write(btw, "{}");
			await Bun.write(notArtifact, "kept");
			await age(sessionsDir, 40);
			await Bun.write(freshLog, "new tool output");
			const now = new Date();
			await fs.utimes(freshArtifactsDir, now, now);
			if (kind === "file") await fs.utimes(freshSession, now, now);

			const stats = await getArtifactCacheStats(sessionsDir, 30);
			const cleared = await clearArtifactCache(sessionsDir, 30);

			// Transcripts first: losing one is the data-loss failure this guards.
			for (const [file, id] of [
				[session, "root"],
				[child, "worker"],
				[grandchild, "helper"],
				[freshSession, "fresh"],
			] as const) {
				expect(await storage.readText(file)).toBe(transcript(id));
			}
			for (const kept of [tombstone, backup, archive, freshLog, artifactsDir, projectDir, draft, btw, notArtifact]) {
				expect(await exists(kept)).toBe(true);
			}
			expect(await exists(rootLog)).toBe(false);
			expect(await exists(nestedLog)).toBe(false);
			expect(await exists(oldLogInFreshSession)).toBe(false);
			expect(stats.count).toBe(3);
			expect(stats.totalSize).toBe(
				"old tool output".length + "old nested tool output".length + "old output in fresh session".length,
			);
			expect(cleared).toEqual({ removed: stats.count });
		});

		test("removes the subagent spill-root directory it emptied, not the session directory", async () => {
			tempDir = TempDir.createSync(`@omp-artifact-clear-dirs-${kind}-`);
			const sessionsDir = tempDir.join("sessions");
			const session = path.join(sessionsDir, "--project--", "2026-09-01_root.jsonl");
			const artifactsDir = session.slice(0, -".jsonl".length);
			const workerTranscript = path.join(artifactsDir, "Worker.jsonl");
			let storage: SessionStorage;
			let client: SQL | undefined;
			if (kind === "file") {
				storage = new FileSessionStorage();
			} else {
				client = openTestSqlClient(`sqlite:${tempDir.join("sessions.db")}`);
				clients.push(client);
				storage = await SqlSessionStorage.create({ client });
			}
			setDefaultSessionStorage(storage);
			await storage.writeText(session, transcript("root"));
			await storage.writeText(workerTranscript, transcript("worker"));
			await storage.drain();
			if (client) {
				await client.unsafe(`UPDATE omp_session_files SET mtime_ms = ?`, [Date.now() - 40 * DAY_MS]);
				await storage.refresh?.();
			}
			await Bun.write(path.join(artifactsDir, "Worker", "1.bash.log"), "old");
			await Bun.write(path.join(artifactsDir, "2.read.log"), "old");
			await age(sessionsDir, 40);

			expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: 2 });
			expect(await exists(path.join(artifactsDir, "Worker"))).toBe(false);
			expect(await exists(artifactsDir)).toBe(true);
			expect(await fs.readdir(artifactsDir)).toEqual(kind === "file" ? ["Worker.jsonl"] : []);
		});
	});
}

describe("clear artifact cache against a tree that changes under it", () => {
	test("leaves a directory swapped for a symlink after the walk listed it", async () => {
		tempDir = TempDir.createSync("@omp-artifact-clear-swap-");
		const sessionsDir = tempDir.join("sessions");
		const artifactsDir = path.join(sessionsDir, "--project--", "2026-09-01_root");
		const worker = path.join(artifactsDir, "Worker");
		const outside = tempDir.join("outside");
		await Bun.write(`${artifactsDir}.jsonl`, transcript("root"));
		await Bun.write(`${worker}.jsonl`, transcript("worker"));
		await Bun.write(path.join(worker, "1.bash.log"), "old");
		await Bun.write(path.join(outside, "1.bash.log"), "someone else's file");
		await age(tempDir.path(), 40);
		const realReaddir = fs.readdir.bind(fs);
		const spy = vi.spyOn(fs, "readdir").mockImplementation((async (dir: string, options: never) => {
			const entries = await realReaddir(dir, options);
			if (dir === worker) {
				await fs.rename(worker, `${worker}.moved`);
				await fs.symlink(outside, worker);
			}
			return entries;
		}) as never);
		try {
			expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: 0 });
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(path.join(outside, "1.bash.log")).text()).toBe("someone else's file");
	});

	test("leaves an artifact replaced by a new file after the walk saw it", async () => {
		tempDir = TempDir.createSync("@omp-artifact-clear-replace-");
		const sessionsDir = tempDir.join("sessions");
		const artifactsDir = path.join(sessionsDir, "--project--", "2026-09-01_root");
		const log = path.join(artifactsDir, "1.bash.log");
		await Bun.write(log, "old");
		await age(sessionsDir, 40);
		const realLstat = fs.lstat.bind(fs);
		let seen = false;
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (file: string) => {
			const stat = await realLstat(file);
			if (file === log && !seen) {
				seen = true;
				// The walk has its stat; replace the file before the removal re-checks
				// it, with the same age, so only its identity differs.
				// Created before the old one goes, so it cannot reuse its inode.
				await Bun.write(`${log}.new`, "newest");
				await fs.utimes(`${log}.new`, stat.atime, stat.mtime);
				await fs.rename(`${log}.new`, log);
			}
			return stat;
		}) as never);
		try {
			expect(await clearArtifactCache(sessionsDir, 30)).toEqual({ removed: 0 });
		} finally {
			lstatSpy.mockRestore();
		}
		expect(await Bun.file(log).text()).toBe("newest");
	});
});
