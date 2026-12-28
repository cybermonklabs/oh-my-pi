import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "../fixtures/bunsql-before-strict.ts");

for (const scheme of ["sqlite", "FILE"]) {
	it.skipIf(process.platform !== "linux")(
		`installs SQLite locks before opening a ${scheme}: session store`,
		async () => {
			using dir = TempDir.createSync("@pi-session-storage-sqlite-locks-");
			const child = Bun.spawn([process.execPath, fixture, dir.path(), scheme], { stderr: "pipe" });
			const [status, stderr] = await Promise.all([child.exited, child.stderr.text()]);
			expect(status, stderr).toBe(0);
		},
	);
}
