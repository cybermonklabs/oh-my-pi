import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "../fixtures/bunsql-before-strict.ts");

async function run(scheme: string, mode: "session" | "direct" | "legacy" | "legacy-wal") {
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
