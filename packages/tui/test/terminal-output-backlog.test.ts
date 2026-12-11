/** The replacement terminal sink must report its live backlog reaching zero after its final write. */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { PtySession } from "@oh-my-pi/pi-natives";
import { filterProcessEnv } from "@oh-my-pi/pi-utils";

const PROBE = path.join(import.meta.dir, "fixtures/tty-backlog-probe.ts");

describe.skipIf(process.platform === "win32")("terminal output backlog", () => {
	it("reports no backlog once its asynchronous fd writes have drained", async () => {
		const session = new PtySession();
		let output = "";
		const result = await session.startArgv(
			{
				application: process.execPath,
				args: [PROBE],
				cwd: import.meta.dir,
				// The PTY takes string values only; this keeps every inherited variable a spawn can take.
				env: filterProcessEnv(process.env),
				cols: 100,
				rows: 30,
			},
			(error, chunk) => {
				if (!error) output += chunk;
			},
		);

		expect(result.exitCode).toBe(0);
		const probe = output.match(/PROBE enqueued=(\d+) pending=(\d+) ms=(\d+)/);
		if (!probe) throw new Error(`probe reported nothing: ${JSON.stringify(output.slice(-200))}`);
		// A real POSIX TTY queued the frame, then drained without another write.
		expect(Number(probe[1])).toBeGreaterThan(0);
		expect(Number(probe[1])).toBeLessThanOrEqual(256 * 1024);
		expect(Number(probe[2])).toBe(0);
	});
});
