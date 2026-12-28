import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { link, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeldFileKind, heldFileKind } from "@oh-my-pi/pi-natives";
import { installSqliteLockShim } from "@oh-my-pi/pi-natives/sqlite-locks";
import { observeLinuxRecordLocks } from "../fixtures/linux-record-locks";

// Each arm uses a different inode. Both connections predate the shim, so
// installing it inside the first test cannot change the second arm's lock order.
it.skipIf(process.platform !== "linux")("protects SQLite opened and locked before installing the shim", async () => {
	const directory = await mkdtemp(join(tmpdir(), "omp-sqlite-before-shim-"));
	const cases = ["overwrite", "raw"] as const;
	const paths = cases.map(name => join(directory, `${name}.db`));
	const connections: Database[] = [];
	try {
		for (const file of paths) {
			const db = new Database(file);
			connections.push(db);
			db.run("PRAGMA journal_mode = WAL");
			db.run("CREATE TABLE entries (value TEXT NOT NULL)");
			db.run("INSERT INTO entries VALUES ('live')");
		}
		const unlockedPath = join(directory, "unlocked.db");
		{
			using unlocked = new Database(unlockedPath);
			unlocked.run("CREATE TABLE entries (value TEXT NOT NULL)");
		}
		const ordinaryPath = join(directory, "ordinary.txt");
		await writeFile(ordinaryPath, "ordinary");
		await using unlockedDescriptor = await open(unlockedPath, "r");
		await using ordinaryDescriptor = await open(ordinaryPath, "r");
		expect((await unlockedDescriptor.stat()).isFile()).toBe(true);
		expect((await ordinaryDescriptor.stat()).isFile()).toBe(true);
		expect(await observeLinuxRecordLocks(unlockedPath)).toEqual([]);
		const observe = (file: string) => observeLinuxRecordLocks(file, `${file}-shm`);
		const before = await Promise.all(paths.map(observe));
		// Bun's file isolation does not reset native process state. An OFD
		// lock would have owner -1 and is not the pre-shim case under test.
		for (const locks of before) expect(locks.map(lock => lock.ownerPid)).toEqual([process.pid, process.pid]);
		expect(installSqliteLockShim()).toBe(true);
		// Load the tools after the legacy SQLite connections exist. Imports may
		// initialize other stores, which must not install the shim first.
		const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
		const { ReadTool } = await import("@oh-my-pi/pi-coding-agent/tools/read");
		const { WriteTool } = await import("@oh-my-pi/pi-coding-agent/tools/write");
		const session = {
			cwd: directory,
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		};
		const [writePath, readPath] = paths as [string, string];
		const write = new WriteTool(session as ConstructorParameters<typeof WriteTool>[0]);
		const read = new ReadTool(session as ConstructorParameters<typeof ReadTool>[0]);
		// Capture both actions before asserting, so the negative control observes
		// failures in both guards instead of stopping after the first one.
		const actual = await Promise.allSettled([
			write.execute("legacy-overwrite", { path: writePath, content: "overwritten" }),
			read.execute("legacy-raw", { path: `${readPath}-shm:raw` }),
		]);
		const after = await Promise.all(paths.map(observe));
		expect(actual).toMatchObject([
			{
				status: "rejected",
				reason: expect.objectContaining({
					message: expect.stringContaining(
						`'${writePath}' is held open by this process outside the SQLite lock guard. Close it first.`,
					),
				}),
			},
			{
				status: "rejected",
				reason: expect.objectContaining({
					message: expect.stringContaining(
						`'${readPath}-shm' is held open by this process outside the SQLite lock guard. Close it first.`,
					),
				}),
			},
		]);
		expect(await stat(writePath)).toMatchObject({ size: 4096 });
		expect(after).toEqual(before);
		const unguarded: ReturnType<typeof heldFileKind> = HeldFileKind.UnguardedSqlite;
		expect(heldFileKind(`${readPath}-shm`, true)).toBe(unguarded);

		// Logical and JSON candidate admission must not inspect an unguarded
		// database through a fresh descriptor before deciding how to read it.
		const heldMessage = `'${readPath}' is held open by this process outside the SQLite lock guard. Close it first.`;
		await expect(read.execute("legacy-table", { path: `${readPath}:entries` })).rejects.toThrow(heldMessage);
		await expect(write.execute("legacy-table-write", { path: `${readPath}:entries`, content: "{}" })).rejects.toThrow(
			heldMessage,
		);
		await expect(read.execute("legacy-json", { path: `${readPath}-shm?q=.name` })).rejects.toThrow(
			`'${readPath}-shm' is held open by this process outside the SQLite lock guard. Close it first.`,
		);
		const archiveAlias = join(directory, "held.zip");
		await link(readPath, archiveAlias);
		const aliasMessage = `'${archiveAlias}' is held open by this process outside the SQLite lock guard. Close it first.`;
		await expect(read.execute("legacy-archive-read", { path: archiveAlias })).rejects.toThrow(aliasMessage);
		await expect(
			write.execute("legacy-archive-write", { path: `${archiveAlias}:member.txt`, content: "changed" }),
		).rejects.toThrow(aliasMessage);
		// M3 tries these archive headers before opening a container. Neither
		// sniff may release the legacy connection's locks through an alias.
		for (const [name, selector] of [
			["held.lib", ":member"],
			["held.docx", ":word/document.xml"],
		] as const) {
			const alias = join(directory, name);
			await link(readPath, alias);
			await expect(read.execute("legacy-archive-sniff", { path: `${alias}${selector}` })).rejects.toThrow(
				`'${alias}' is held open by this process outside the SQLite lock guard. Close it first.`,
			);
		}
		expect(await observe(readPath)).toEqual(before[1]);

		const unlockedMessage = `'${unlockedPath}' is held open by this process outside the SQLite lock guard. Close it first.`;
		await expect(read.execute("unlocked-raw", { path: `${unlockedPath}:raw` })).rejects.toThrow(unlockedMessage);
		await expect(write.execute("unlocked-overwrite", { path: unlockedPath, content: "changed" })).rejects.toThrow(
			unlockedMessage,
		);
		expect(await observeLinuxRecordLocks(unlockedPath)).toEqual([]);

		const ordinary = await read.execute("ordinary-raw", { path: `${ordinaryPath}:raw` });
		expect(ordinary.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("ordinary") }));
		await write.execute("ordinary-overwrite", { path: ordinaryPath, content: "updated" });
		expect(await readFile(ordinaryPath, "utf8")).toBe("updated");
	} finally {
		for (const db of connections) db.close();
		await rm(directory, { recursive: true, force: true });
	}
});
