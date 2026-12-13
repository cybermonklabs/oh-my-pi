import { describe, expect, spyOn, test } from "bun:test";
import { evalScript, failureOf, type SpawnTextOptions, spawnText } from "./tnatives1";

/** Runs until killed. The sleep bounds how long a child that spawnText fails to end outlives its test. */
const HANG = [process.execPath, "--eval", "await Bun.sleep(10_000)"];

/**
 * Calls `spawnText` and returns its result with the child it spawned. With `readerFailure`, the first output reader
 * rejects with it at once, while the child still runs.
 */
function start(cmd: string[], options?: SpawnTextOptions, readerFailure?: Error) {
	const spawn = spyOn(Bun, "spawn");
	const text = spyOn(Response.prototype, "text");
	if (readerFailure) text.mockImplementationOnce(() => Promise.reject(readerFailure));
	// spawnText spawns and starts both readers before its first await, so the spies can go once it returns.
	try {
		const pending = spawnText(cmd, options);
		const result = spawn.mock.results[0];
		if (result?.type !== "return") throw new Error("spawnText started no child");
		return { pending, child: result.value };
	} finally {
		spawn.mockRestore();
		text.mockRestore();
	}
}

describe("spawnText", () => {
	test("returns the output and exit code of a child that exits on its own", async () => {
		const script = 'process.stdout.write("out"); process.stderr.write("err");';
		expect(await evalScript(script)).toEqual({ stdout: "out", stderr: "err", exitCode: 0 });
	});

	test("kills a child that outlives killAfterMs and returns its exit", async () => {
		const { pending, child } = start(HANG, { killAfterMs: 1 });
		try {
			expect((await pending).exitCode).not.toBe(0);
			expect(child.signalCode).toBe("SIGKILL");
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await child.exited;
		}
	});

	test("kills and reaps a running child before rethrowing a failure to read its output", async () => {
		const readerFailure = new Error("stdout reader failed");
		const { pending, child } = start(HANG, {}, readerFailure);
		try {
			expect(await failureOf(pending)).toBe(readerFailure);
			// Before the test waits on the child itself: a signal code here means spawnText waited for the exit.
			expect(child.signalCode).toBe("SIGKILL");
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await child.exited;
		}
	});
});
