import { expect, it } from "bun:test";
import * as path from "node:path";

const fixture = path.join(import.meta.dir, "../fixtures/sqlite-before-shim-child.ts");

it.skipIf(process.platform !== "linux")("protects SQLite opened and locked before installing the shim", async () => {
	// Bun's file isolation leaves the installed native shim in the process.
	const child = Bun.spawn([process.execPath, "test", "--timeout=120000", fixture], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [status, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	const report = `${stdout}\n${stderr}`;
	expect(status, report).toBe(0);
	expect(report).toMatch(/^\s*1 pass$/m);
});
