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
});
