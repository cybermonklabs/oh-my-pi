/**
 * A real exit (a quit, a termination signal) that lands while a keep-alive cleanup pass runs (an interactive
 * restart's) waits for that pass and then runs a pass of its own, as if it had come after it: the keep-alive pass
 * skips exit-only callbacks, which hold what the process still uses until it exits (a SQL store's leases, open
 * databases, a removal the exit waits for). Before, the exit joined the keep-alive pass and ended the process when it
 * ended: a signal ran no exit-only callback, and a quit started them only in the `exit` event, where nothing waits.
 * Each case runs in a process of its own, since postmortem's state is process-wide.
 */
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const postmortemModuleUrl = pathToFileURL(join(import.meta.dir, "../src/index.ts")).href;

/** Run `source` with postmortem's process handlers installed; its exit code and output. */
async function runProbe(source: string): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
	const root = await mkdtemp(join(tmpdir(), "omp-postmortem-keep-alive-"));
	const probePath = join(root, "probe.ts");
	try {
		await Bun.write(
			probePath,
			`import * as fs from "node:fs";\nimport { postmortem } from "${postmortemModuleUrl}";\npostmortem.installProcessHandlers();\nconst note = (line: string) => fs.writeSync(1, line + "\\n");\n${source}`,
		);
		const proc = Bun.spawn([process.execPath, probePath], {
			cwd: process.cwd(),
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, OMP_AGENT_DIR: join(root, "agent") },
		});
		// A regression can hang the child; the watchdog bounds it without slowing green runs.
		const watchdog = Bun.sleep(20_000).then(() => {
			proc.kill("SIGKILL");
			return -999;
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			Promise.race([proc.exited, watchdog]),
		]);
		return { exitCode, stdout, stderr };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/** The lines the probe noted, in order. */
function notes(stdout: string): string[] {
	return stdout.split("\n").filter(line => line !== "");
}

// A normal callback that keeps the keep-alive pass running for a while, and an exit-only one whose work takes a turn
// of the timer: the exit must wait for it, not merely start it.
const CALLBACKS = `
postmortem.register("slow", async reason => {
	note("slow start " + reason);
	await Bun.sleep(200);
	note("slow end " + reason);
});
postmortem.register("exit-only", async reason => {
	note("exit-only start " + reason);
	await Bun.sleep(50);
	note("exit-only end " + reason);
}, { exitOnly: true });
`;

describe("postmortem real exit during a keep-alive cleanup pass", () => {
	it("a quit runs the exit-only callbacks in a pass of its own once the keep-alive pass ends", async () => {
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}
void postmortem.cleanup();
await postmortem.quit(0);
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 0,
			notes: [
				"slow start manual",
				"slow end manual",
				"exit-only start manual",
				"slow start manual",
				"exit-only end manual",
				"slow end manual",
			],
		});
	});

	it("a termination signal runs the exit-only callbacks in a pass of its own once the keep-alive pass ends", async () => {
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}
void postmortem.cleanup();
process.kill(process.pid, "SIGTERM");
await new Promise(() => {});
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 143,
			notes: [
				"slow start manual",
				"slow end manual",
				"exit-only start sigterm",
				"slow start sigterm",
				"exit-only end sigterm",
				"slow end sigterm",
			],
		});
	});

	it("exits that land during one keep-alive pass share one pass of their own", async () => {
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}
void postmortem.cleanup();
void postmortem.quit(3);
process.kill(process.pid, "SIGTERM");
await postmortem.quit(3);
`);
		expect(exitCode).not.toBe(-999);
		expect(notes(stdout).filter(line => line.startsWith("exit-only "))).toHaveLength(2);
		expect(notes(stdout).filter(line => line.startsWith("slow start "))).toHaveLength(2);
	});

	it("a keep-alive cleanup that lands during a real exit joins that exit's pass", async () => {
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}
const exiting = postmortem.quit(0);
void postmortem.cleanup();
await exiting;
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 0,
			notes: ["exit-only start manual", "slow start manual", "exit-only end manual", "slow end manual"],
		});
	});

	it("a keep-alive cleanup that a real exit overtook does not return: a restart does not replace the exiting process", async () => {
		// An interactive restart awaits its keep-alive cleanup, then replaces the process image. Once a signal's exit
		// has queued behind that cleanup, the restart must not go on while the exit's own pass runs.
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}
void (async () => {
	await postmortem.cleanup();
	await postmortem.drainStdout();
	note("restarted");
})();
process.kill(process.pid, "SIGTERM");
await new Promise(() => {});
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 143,
			notes: [
				"slow start manual",
				"slow end manual",
				"exit-only start sigterm",
				"slow start sigterm",
				"exit-only end sigterm",
				"slow end sigterm",
			],
		});
	});

	it("a keep-alive cleanup that lands during a real exit does not return", async () => {
		// The process ends 200 ms after the quit calls process.exit, so a caller that went on would get to note it.
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}
const exit = process.exit.bind(process);
process.exit = ((code?: number) => {
	note("process.exit " + code);
	setTimeout(() => exit(code), 200);
}) as typeof process.exit;
const exiting = postmortem.quit(0);
void postmortem.cleanup().then(() => note("returned"));
await exiting;
await new Promise(() => {});
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 0,
			notes: [
				"exit-only start manual",
				"slow start manual",
				"exit-only end manual",
				"slow end manual",
				"process.exit 0",
			],
		});
	});

	it("a fatal error during a keep-alive pass gives the exit's own pass its whole deadline", async () => {
		// The keep-alive pass runs for 9 s of the 10 s deadline; the exit's pass then needs 2 s. The forced exit that
		// backs up the deadline must count from the start of the exit's pass, not from the fatal error.
		const { exitCode, stdout } = await runProbe(`
postmortem.register("slow", async reason => {
	if (reason !== "manual") return;
	await Bun.sleep(9_000);
	note("keep-alive pass done");
});
postmortem.register("exit-only", async reason => {
	note("exit-only start " + reason);
	await Bun.sleep(2_000);
	note("exit-only end " + reason);
}, { exitOnly: true });
void postmortem.cleanup();
await Bun.sleep(100);
void postmortem.fatal(new Error("probe fatal error"));
await new Promise(() => {});
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 1,
			notes: ["keep-alive pass done", "exit-only start unhandled_rejection", "exit-only end unhandled_rejection"],
		});
	}, 30_000);

	// `process.exit` ends the process in its `exit` event, before any later pass can start: the exit-only callbacks
	// start there, synchronously, as they do for an exit from idle. `afterOthers` callbacks start only once the others
	// settle, which an `exit` event never waits for, so neither exit starts them.
	const EXIT_EVENT_CALLBACKS = `
postmortem.register("exit-only", reason => note("exit-only " + reason), { exitOnly: true });
postmortem.register("exit-only after others", reason => note("after others " + reason), { exitOnly: true, afterOthers: true });
`;

	it("an exit through process.exit during a keep-alive pass starts the exit-only callbacks", async () => {
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}${EXIT_EVENT_CALLBACKS}
void postmortem.cleanup();
process.exit(23);
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 23,
			notes: ["slow start manual", "exit-only exit", "exit-only start exit"],
		});
	});

	it("an exit through process.exit from idle starts the same callbacks", async () => {
		const { exitCode, stdout } = await runProbe(`${CALLBACKS}${EXIT_EVENT_CALLBACKS}
process.exit(23);
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 23,
			notes: ["exit-only exit", "exit-only start exit", "slow start exit"],
		});
	});
	// A quit that does not end the process: a refused `process.exit` (an extension-load guard throws) and a worker's
	// quit, which returns after its cleanup. A later keep-alive cleanup returns, as one did before any exit.
	it("a keep-alive cleanup after a quit whose process.exit was refused returns", async () => {
		const { exitCode, stdout } = await runProbe(`
postmortem.register("plain", reason => note("plain " + reason));
const exit = process.exit.bind(process);
process.exit = ((code?: number) => {
	throw new Error("exit refused " + code);
}) as typeof process.exit;
await postmortem.quit(5).catch((error: Error) => note("quit threw " + error.message));
process.exit = exit;
note(await Promise.race([postmortem.cleanup().then(() => "cleanup settled"), Bun.sleep(1_000).then(() => "cleanup pending")]));
process.exit(0);
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 0,
			notes: ["plain manual", "quit threw exit refused 5", "cleanup settled"],
		});
	});

	it("a keep-alive cleanup after a worker's quit returns", async () => {
		const { exitCode, stdout } = await runProbe(`
const workerPath = new URL("./worker.ts", import.meta.url).pathname;
await Bun.write(workerPath, \`import { postmortem } from "${postmortemModuleUrl}";
postmortem.register("plain", reason => self.postMessage("plain " + reason));
await postmortem.quit(0);
self.postMessage("quit returned");
self.postMessage(await Promise.race([postmortem.cleanup().then(() => "cleanup settled"), Bun.sleep(1_000).then(() => "cleanup pending")]));
\`);
const worker = new Worker(workerPath);
worker.onmessage = (event: MessageEvent) => {
	note(String(event.data));
	if (String(event.data).startsWith("cleanup")) process.exit(0);
};
await new Promise(() => {});
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 0,
			notes: ["plain manual", "quit returned", "cleanup settled"],
		});
	});

	it("a fatal error raised synchronously by a keep-alive callback gives the exit's own pass its whole deadline", async () => {
		// The callbacks of a pass start synchronously; one that raises a fatal error at once does so before the pass's
		// own start is over. The forced exit must still count from the start of the exit's pass.
		const { exitCode, stdout } = await runProbe(`
postmortem.register("fatal at once", reason => {
	if (reason === "manual") void postmortem.fatal(new Error("probe fatal error"));
});
postmortem.register("slow", async reason => {
	if (reason !== "manual") return;
	await Bun.sleep(9_000);
	note("keep-alive pass done");
});
postmortem.register("exit-only", async reason => {
	note("exit-only start " + reason);
	await Bun.sleep(2_000);
	note("exit-only end " + reason);
}, { exitOnly: true });
void postmortem.cleanup();
await new Promise(() => {});
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 1,
			notes: ["keep-alive pass done", "exit-only start unhandled_rejection", "exit-only end unhandled_rejection"],
		});
	}, 30_000);

	// A callback that an exit through process.exit starts, which registers another: as in a real exit's pass, the new
	// one runs at once, exit-only or not.
	const NESTED_EXIT_CALLBACKS = `
postmortem.register("slow", async reason => {
	note("slow start " + reason);
	await Bun.sleep(200);
});
postmortem.register("outer", reason => {
	note("outer exit-only " + reason);
	postmortem.register("inner exit-only", r => note("inner exit-only " + r), { exitOnly: true });
	postmortem.register("inner", r => note("inner " + r));
}, { exitOnly: true });
`;

	it("an exit through process.exit during a keep-alive pass runs the callbacks an exit-only callback registers", async () => {
		const { exitCode, stdout } = await runProbe(`${NESTED_EXIT_CALLBACKS}
void postmortem.cleanup();
process.exit(23);
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 23,
			notes: ["slow start manual", "outer exit-only exit", "inner exit-only exit", "inner exit"],
		});
	});

	it("an exit through process.exit from idle runs them the same way", async () => {
		const { exitCode, stdout } = await runProbe(`${NESTED_EXIT_CALLBACKS}
process.exit(23);
`);
		expect({ exitCode, notes: notes(stdout) }).toEqual({
			exitCode: 23,
			notes: ["outer exit-only exit", "inner exit-only exit", "inner exit", "slow start exit"],
		});
	});
});
