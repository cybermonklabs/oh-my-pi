/**
 * Run by test-preload.test.ts as `bun test` in each test root, started without the
 * test-runtime marker, the way a developer's direct `bun test` starts. It spawns a child
 * each way a test does and prints, as one line, the marker each child received. On Linux it
 * also leaves a descendant of the native shell's child and of the terminal's child running,
 * each in a session of its own, and prints them, so the case checks its cleanup ends them.
 */
import { expect, it } from "bun:test";
import { spawnSync as nodeSpawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PtySession, Shell } from "@oh-my-pi/pi-natives";

const READ_MARKER = ["-e", "process.stdout.write(process.env.PI_TEST_RUNTIME ?? 'unset')"];

const shellQuote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** What the child of a native session wrote, without the line ending a terminal adds. */
async function nativeChildOutput(
	run: (onChunk: (error: Error | null, chunk: string) => void) => Promise<unknown>,
): Promise<string> {
	let output = "";
	await run((error, chunk) => {
		if (error) throw error;
		output += chunk;
	});
	return output.trim();
}

/** The markers the children of a Worker received; see test-preload.worker.ts. */
async function workerChildMarkers(): Promise<Record<string, string>> {
	const worker = new Worker(new URL("./test-preload.worker.ts", import.meta.url));
	const report = Promise.withResolvers<Record<string, string>>();
	worker.onmessage = event => report.resolve(event.data);
	worker.onerror = event => report.reject(new Error(event.message));
	try {
		return await report.promise;
	} finally {
		worker.terminate();
	}
}

it("reports the test-runtime marker each kind of child receives", async () => {
	const cmd = [process.execPath, ...READ_MARKER];
	const received = {
		bunSpawn: await new Response(Bun.spawn(cmd, { stdout: "pipe" }).stdout).text(),
		bunSpawnCmd: await new Response(Bun.spawn({ cmd, stdout: "pipe" }).stdout).text(),
		bunSpawnSync: Bun.spawnSync(cmd).stdout.toString(),
		bunSpawnSyncCmd: Bun.spawnSync({ cmd }).stdout.toString(),
		processEnv: Bun.spawnSync(cmd, { env: { ...process.env } }).stdout.toString(),
		nodeChildProcess: nodeSpawnSync(process.execPath, READ_MARKER, { encoding: "utf8" }).stdout,
		bunShell: await Bun.$`${process.execPath} ${READ_MARKER}`.text(),
		nativeShell: await nativeChildOutput(onChunk =>
			new Shell().run({ command: cmd.map(shellQuote).join(" "), timeoutMs: 10_000 }, onChunk),
		),
		nativePty: await nativeChildOutput(onChunk =>
			new PtySession().startArgv({ application: process.execPath, args: READ_MARKER, timeoutMs: 10_000 }, onChunk),
		),
		...(await workerChildMarkers()),
		removedByCaller: Bun.spawnSync(cmd, { env: { ...process.env, PI_TEST_RUNTIME: undefined } }).stdout.toString(),
	};
	console.log(`CHILD_MARKERS ${JSON.stringify(received)}`);
	expect(Object.values(received).every(value => value === "1" || value === "unset")).toBe(true);
});

/** The session and start (in clock ticks since boot) of process `pid`, from `/proc/<pid>/stat`. */
function sessionAndStart(pid: number): { session: number; start: number } {
	const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return { session: Number(fields[3]), start: Number(fields[19]) };
}

/**
 * A shell command that starts a descendant in a session of its own, holding no pipe, and returns once it
 * leads that session: the descendant writes its pid to `file` after `setsid`, then runs for 10 minutes.
 */
const leaveDescendant = (file: string): string =>
	`setsid sh -c 'echo $$ > "$0.tmp" && mv "$0.tmp" "$0" && exec sleep 600' ${shellQuote(file)} >/dev/null 2>&1 < /dev/null &` +
	` while [ ! -s ${shellQuote(file)} ]; do sleep 0.05; done`;

it.if(process.platform === "linux")("leaves a descendant of the native shell and of the terminal", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-preload-descendants-"));
	try {
		const files = { shell: path.join(dir, "shell"), pty: path.join(dir, "pty") };
		await nativeChildOutput(onChunk =>
			new Shell().run({ command: leaveDescendant(files.shell), timeoutMs: 10_000 }, onChunk),
		);
		await nativeChildOutput(onChunk =>
			new PtySession().startArgv(
				{ application: "/bin/sh", args: ["-c", leaveDescendant(files.pty)], timeoutMs: 10_000 },
				onChunk,
			),
		);
		const descendants = Object.fromEntries(
			Object.entries(files).map(([name, file]) => {
				const pid = Number(fs.readFileSync(file, "utf8").trim());
				return [name, { pid, ...sessionAndStart(pid) }];
			}),
		);
		console.log(`CHILD_DESCENDANTS ${JSON.stringify(descendants)}`);
		for (const { pid, session } of Object.values(descendants)) expect(session).toBe(pid);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
