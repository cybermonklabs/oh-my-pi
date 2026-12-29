import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
	addFileDeleteFallback,
	addFileWriteFallback,
	deleteFileWithFallback,
	writeFileWithFallback,
} from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { withHeldSqlite } from "../fixtures/with-held-sqlite";

for (const useBunFile of [false, true]) {
	test.skipIf(process.platform !== "linux")(
		`unlink via ${useBunFile ? "BunFile" : "node:fs"} refuses a peer's SQLite file but removes a symlink to it`,
		async () => {
			using dir = TempDir.createSync("@sqlite-unlink-");
			const db = dir.join("store.db");
			const alias = dir.join("link");
			await withHeldSqlite(db, async () => {
				await fs.symlink(db, alias);
				await expect(deleteFileWithFallback(db, useBunFile ? Bun.file(db) : undefined)).rejects.toMatchObject({
					code: "EBUSY",
				});
				await deleteFileWithFallback(alias, useBunFile ? Bun.file(alias) : undefined);
				await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
			});
		},
	);
}

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
	"an uninspectable peer database cannot be unlinked locally or via a broker without a clear lock check",
	async () => {
		using dir = TempDir.createSync("@sqlite-unlink-denied-");
		const db = dir.join("store.db");
		await withHeldSqlite(db, async () => {
			await fs.chmod(db, 0);
			const unchecked = addFileDeleteFallback(async req => {
				await fs.unlink(req.dst);
				return true;
			});
			try {
				await expect(deleteFileWithFallback(db)).rejects.toMatchObject({ code: "EACCES" });
				const checked = addFileDeleteFallback(
					async req => {
						await fs.unlink(req.dst);
						return true;
					},
					async dst => {
						await fs.chmod(dst, 0o600);
						try {
							assertNotHeldOpen(dst);
							return true;
						} catch (error) {
							if (typeof error === "object" && error && "code" in error && error.code === "EBUSY") return false;
							throw error;
						} finally {
							await fs.chmod(dst, 0);
						}
					},
				);
				try {
					await expect(deleteFileWithFallback(db)).rejects.toMatchObject({ code: "EBUSY" });
				} finally {
					checked();
				}
			} finally {
				unchecked();
				await fs.chmod(db, 0o600).catch(() => {});
			}
		});
	},
);

test.skipIf(process.platform !== "linux")(
	"an ambiguous SQLite hard link named EACCES cannot reach a write broker",
	async () => {
		using dir = TempDir.createSync("@sqlite-fallback-hard-link-");
		const db = dir.join("store.db");
		const alias = dir.join("EACCES");
		const connection = new Database(db);
		try {
			connection.run("CREATE TABLE entries (value TEXT)");
		} finally {
			connection.close();
		}
		await fs.link(db, alias);
		const before = await fs.readFile(db);
		let brokerCalled = false;
		const dispose = addFileWriteFallback(async req => {
			brokerCalled = true;
			await fs.writeFile(req.dst, req.content);
			return true;
		});
		try {
			await expect(writeFileWithFallback(alias, "replacement")).rejects.toMatchObject({
				code: "EBUSY",
				path: alias,
				reason: "hard-linked-sqlite",
			});
			expect(brokerCalled).toBe(false);
			expect((await fs.stat(alias)).ino).toBe((await fs.stat(db)).ino);
			expect(await fs.readFile(db)).toEqual(before);
		} finally {
			dispose();
		}
	},
);
