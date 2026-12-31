import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import * as sqliteLocks from "@oh-my-pi/pi-natives/sqlite-locks";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Database } from "@oh-my-pi/pi-utils/sqlite-database";
import { observeLinuxRecordLocks } from "../fixtures/linux-record-locks";

const fixture = path.join(import.meta.dir, "../fixtures/bunsql-before-strict.ts");

async function run(scheme: string, mode: "session" | "direct" | "legacy" | "legacy-wal" | "legacy-empty") {
	using dir = TempDir.createSync("@pi-session-storage-sqlite-locks-");
	const child = Bun.spawn([process.execPath, fixture, dir.path(), scheme, mode], { stderr: "pipe" });
	const [status, stderr] = await Promise.all([child.exited, child.stderr.text()]);
	expect(status, stderr).toBe(0);
}

for (const scheme of ["sqlite", "FILE"]) {
	it.skipIf(process.platform !== "linux")(`installs SQLite locks before opening a ${scheme}: session store`, () =>
		run(scheme, "session"),
	);
}

it.skipIf(process.platform !== "linux")("protects a directly opened SQLite DSN padded with whitespace", () =>
	run(" \tsqlite", "direct"),
);

it.skipIf(process.platform !== "linux")(
	"refuses a session store whose rollback connection predates lock protection",
	() => run("sqlite", "legacy"),
);

it.skipIf(process.platform !== "linux")("refuses a session store whose WAL connection predates lock protection", () =>
	run("file", "legacy-wal"),
);

it.skipIf(process.platform !== "linux")(
	"refuses a session store with a pre-shim lock on a headerless SQLite file",
	() => run("sqlite", "legacy-empty"),
);

it.skipIf(process.platform !== "linux")("reports the database path when lock protection is unavailable", async () => {
	using dir = TempDir.createSync("@pi-session-storage-sqlite-locks-");
	const database = dir.join("sessions.db");
	const dsn = dir.join("dsn");
	await Bun.write(dsn, `sqlite://${database}`);
	using _unavailable = spyOn(sqliteLocks, "ensureSqliteOfdLocks").mockReturnValue(false);
	await expect(
		resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsn },
		}),
	).rejects.toMatchObject({
		name: "SessionStorageConfigError",
		code: "ENOTSUP",
		path: database,
		cause: { name: "SqliteLockProtectionError", code: "ENOTSUP", path: database },
	});
	expect(await Bun.file(database).exists()).toBe(false);
});

for (const family of ["posix", "ofd"]) {
	it.skipIf(process.platform !== "linux")(
		`opens an ordinary SQLite reader beside a peer using ${family} locks`,
		async () => {
			using dir = TempDir.createSync("@pi-peer-open-");
			const filename = dir.join("store.db");
			const holder = path.join(import.meta.dir, "../fixtures/sqlite-peer-holder.ts");
			const peer = Bun.spawn([process.execPath, holder, filename, family], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit",
			});
			const ready = peer.stdout.getReader();
			try {
				expect(new TextDecoder().decode((await ready.read()).value)).toBe("ready\n");
				const paths = [filename, `${filename}-shm`];
				const locks = await observeLinuxRecordLocks(...paths);
				expect(new Set(locks.map(lock => lock.file))).toEqual(new Set(paths));
				expect(new Set(locks.map(lock => lock.ownerPid))).toEqual(new Set([family === "posix" ? peer.pid : -1]));
				{
					using guarded = new Database(filename, { readonly: true });
					expect(guarded.query("SELECT value FROM entries").get()).toEqual({ value: "live" });
				}
				expect(await observeLinuxRecordLocks(...paths)).toEqual(locks);
			} finally {
				ready.releaseLock();
				peer.stdin.end();
				await peer.exited;
			}
		},
	);
}
