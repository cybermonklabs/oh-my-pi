import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Shell } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assertSqliteRawReadSafe } from "@oh-my-pi/pi-utils/held-file";
import { createHelpers } from "../../src/eval/js/shared/helpers";
import { observeLinuxRecordLocks } from "../fixtures/linux-record-locks";

const fixture = path.join(import.meta.dir, "../fixtures/sqlite-sidecar-holder.ts");
const checkpointed = [{ value: "checkpointed" }];
const committed = [...checkpointed, { value: "committed in WAL" }];

for (const mode of ["wal", "journal"] as const) {
	for (const route of ["eval write()", "embedded shell redirection"] as const) {
		test.skipIf(process.platform !== "linux")(`${route} protects a peer SQLite ${mode} sidecar`, async () => {
			using dir = TempDir.createSync("@sqlite-sidecar-write-");
			const db = path.join(dir.path(), "peer.db");
			const sidecar = `${db}-${mode}`;
			const holder = Bun.spawn([process.execPath, fixture, db, mode], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			});
			const reader = holder.stdout.getReader();
			const decoder = new TextDecoder();
			let ready = "";
			let stopped = false;
			let report = "";
			try {
				while (!ready.endsWith("\n")) {
					const chunk = await reader.read();
					if (chunk.done) throw new Error("SQLite holder exited before creating the sidecar");
					ready += decoder.decode(chunk.value, { stream: true });
				}
				const watched = mode === "wal" ? [db, `${db}-shm`] : [db];
				const locks = await observeLinuxRecordLocks(...watched, sidecar);
				expect([...new Set(locks.map(lock => lock.file))]).toEqual(watched);
				expect(JSON.parse(ready)).toEqual(mode === "wal" ? committed : [{ value: "uncommitted" }]);
				const before = await fs.readFile(sidecar);
				expect(before.length).toBeGreaterThan(0);
				assertSqliteRawReadSafe(sidecar);
				if (mode === "wal") {
					// Copy only the database, not its sidecars: the new committed row must be in the WAL.
					const snapshotPath = path.join(dir.path(), "main-only.db");
					await fs.copyFile(db, snapshotPath);
					using snapshot = new Database(snapshotPath, { readonly: true });
					expect(snapshot.query("SELECT value FROM entries").all()).toEqual(checkpointed);
				}

				const alias = path.join(dir.path(), "alias");
				await fs.symlink(sidecar, alias);
				const hardLink = path.join(dir.path(), "hard-link");
				await fs.link(sidecar, hardLink);
				const [original, linked] = await Promise.all([fs.stat(sidecar), fs.stat(hardLink)]);
				expect([linked.dev, linked.ino, linked.nlink]).toEqual([original.dev, original.ino, 2]);
				assertSqliteRawReadSafe(hardLink);
				const ordinaryBase = path.join(dir.path(), "ordinary");
				await fs.writeFile(ordinaryBase, "not a database");
				const ordinary = `${ordinaryBase}-${mode}`;
				// Stripping a second suffix would incorrectly reach the held database.
				const nested = `${sidecar}-journal`;
				if (route === "eval write()") {
					const helpers = createHelpers({
						cwd: () => dir.path(),
						env: new Map(),
						localRoots: () => ({}),
						writeText: async (file, text) => {
							await Bun.write(file, text);
						},
						emitStatus: () => {},
					});
					for (const target of [ordinary, nested]) {
						await fs.writeFile(target, "before");
						await helpers.writeFile(target, "replaced");
					}
					for (const target of [sidecar, alias, hardLink]) {
						await expect(helpers.writeFile(target, "replaced")).rejects.toMatchObject({ code: "EBUSY" });
					}
				} else {
					const shell = new Shell();
					for (const target of [ordinary, nested]) {
						await fs.writeFile(target, "before");
						const result = await shell.run({
							command: `printf replaced > ${path.basename(target)}`,
							cwd: dir.path(),
						});
						expect(result.exitCode).toBe(0);
					}
					for (const target of [sidecar, alias, hardLink]) {
						const result = await shell.run({
							command: `printf replaced > ${path.basename(target)}`,
							cwd: dir.path(),
						});
						expect(result.exitCode).toBeDefined();
						expect(result.exitCode).not.toBe(0);
					}
				}
				for (const target of [ordinary, nested]) expect(await fs.readFile(target, "utf8")).toBe("replaced");
				expect(await fs.readFile(sidecar)).toEqual(before);
				expect(await observeLinuxRecordLocks(...watched, sidecar)).toEqual(locks);
				holder.stdin.end();
				stopped = true;
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) break;
					report += decoder.decode(chunk.value, { stream: true });
				}
				report += decoder.decode();
			} finally {
				reader.releaseLock();
				if (!stopped) holder.stdin.end();
				await holder.exited;
			}
			expect(holder.exitCode).toBe(0);
			const after = JSON.parse(report);
			expect(after).toEqual(mode === "wal" ? committed : checkpointed);
			using reopened = new Database(db, { readonly: true });
			expect(reopened.query("SELECT value FROM entries ORDER BY rowid").all()).toEqual(after);
		});
	}
}

test.skipIf(process.platform !== "linux")(
	"sidecar checks preserve a local rollback writer's legacy SQLite locks",
	async () => {
		using dir = TempDir.createSync("@sqlite-sidecar-local-");
		const file = path.join(dir.path(), "local.db");
		const child = Bun.spawn([process.execPath, fixture, file, "journal", "local"], { stderr: "pipe" });
		const [status, stderr] = await Promise.all([child.exited, child.stderr.text()]);
		expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
	},
);
