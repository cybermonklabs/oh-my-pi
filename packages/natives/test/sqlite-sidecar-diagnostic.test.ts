import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { link, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeLinuxRecordLocks } from "../../coding-agent/test/fixtures/linux-record-locks";
import { withHeldSqlite } from "../../coding-agent/test/fixtures/with-held-sqlite";
import { HeldFileKind } from "../native/index.js";
import { ensureSqliteOfdLocks, heldFileMutation } from "../native/sqlite-locks.js";

test.skipIf(process.platform !== "linux")(
	"the native SQLite guard names the database when refusing a WAL or SHM write",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-sqlite-sidecar-diagnostic-"));
		try {
			const db = join(cwd, "store.db");
			await withHeldSqlite(db, async () => {
				for (const suffix of ["-wal", "-shm"]) {
					const sidecar = db + suffix;
					expect(await Bun.file(sidecar).exists()).toBe(true);
					expect(heldFileMutation(sidecar)).toMatchObject({ databasePath: db });
				}
			});
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
	30_000,
);

test.skipIf(process.platform !== "linux")(
	"the native SQLite guard names the WAL symlink's locked sibling",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-sqlite-wal-symlink-"));
		try {
			const requested = join(cwd, "requested.db");
			const resolved = join(cwd, "resolved.db");
			const requestedWal = `${requested}-wal`;
			const resolvedWal = `${resolved}-wal`;
			await writeFile(resolvedWal, "not a SQLite file");
			await withHeldSqlite(requested, async () => {
				const saved = join(cwd, "saved-wal");
				await rename(requestedWal, saved);
				try {
					await symlink(resolvedWal, requestedWal);
					expect(heldFileMutation(requestedWal)).toMatchObject({
						kind: HeldFileKind.Wal,
						databasePath: requested,
					});
				} finally {
					await rm(requestedWal, { force: true });
					await rename(saved, requestedWal);
				}
			});
			await rm(requestedWal, { force: true });
			await rm(resolvedWal);
			await withHeldSqlite(resolved, async () => {
				await symlink(resolvedWal, requestedWal);
				expect(heldFileMutation(requestedWal)).toMatchObject({ kind: HeldFileKind.Wal, databasePath: resolved });
			});
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
	30_000,
);

test.skipIf(process.platform !== "linux")(
	"the native SQLite guard does not name a database for an ambiguous SHM alias",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-sqlite-shm-hardlink-"));
		try {
			const database = join(cwd, "real.db");
			const index = `${database}-shm`;
			const alias = join(cwd, "other.db-shm");
			const indirect = join(cwd, "linked-shm");
			expect(ensureSqliteOfdLocks()).toBe(true);
			using db = new Database(database);
			db.run("PRAGMA journal_mode = WAL");
			db.run("CREATE TABLE entries (value TEXT)");
			const locks = await observeLinuxRecordLocks(index);
			expect(locks.length).toBeGreaterThan(0);
			await link(index, alias);
			await symlink(alias, indirect);
			expect(await Bun.file(join(cwd, "other.db")).exists()).toBe(false);
			for (const requested of [alias, indirect]) {
				const refusal = heldFileMutation(requested);
				expect(refusal?.kind).toBe(HeldFileKind.WalIndex);
				expect(refusal?.databasePath).toBeUndefined();
			}
			expect(await observeLinuxRecordLocks(index)).toEqual(locks);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	},
	30_000,
);
