// Integration test — real timers are required (ts-no-test-timers exception): the bug is a daemon that keeps
// its native lock after its runtime dir is deleted, so no replacement daemon can take the dir over. Fake timers
// cannot drive the daemon's own scope check in its child process. The test awaits the child's exit; a regression
// leaves it running, and the test's own timeout reports that.
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TestDaemon } from "../fixtures/daemon-proc-harness";

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
}, 30_000);

describe.skipIf(process.platform === "win32")("daemon runtime dir loss", () => {
	it("gives the dir up to a new daemon after the dir is deleted under it", async () => {
		const started = await TestDaemon.start();
		daemon = started.daemon;
		const firstPid = daemon.pid;
		expect((await started.conn.request({ op: "ping" })).pid).toBe(firstPid);

		// A sweep or cleaner removes the dir, socket and token included, while the daemon still runs with a
		// connected client. The daemon must give the dir up rather than keep its lock.
		await fs.rm(daemon.dir, { recursive: true, force: true });
		await daemon.exited;

		// A new daemon recreates the dir and its token on the same path, and serves.
		const conn = await daemon.spawn();
		const ping = await conn.request({ op: "ping" });
		expect(ping.pid).toBe(daemon.pid);
		expect(ping.pid).not.toBe(firstPid);
	}, 30_000);
});
