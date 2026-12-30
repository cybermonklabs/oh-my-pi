/**
 * Run by test-preload.test.ts as `bun test` in each test root, started without the
 * test-runtime marker and with names the preload removes, the way a developer's direct
 * `bun test` starts. It reads its own environment and spawns a child each way a test does, and
 * prints, as one line, what each read and each child saw (test-preload.report.ts).
 */
import { expect, it } from "bun:test";
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { Worker as NodeWorker } from "node:worker_threads";
import { PtySession, Shell } from "@oh-my-pi/pi-natives";
import { REPORT_ARGS, seen } from "./test-preload.report";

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

/** What a Worker and its children saw (test-preload.worker.ts), each key prefixed with `prefix`. */
async function workerReport(prefix: "worker" | "nodeWorker"): Promise<Record<string, string>> {
	const url = new URL("./test-preload.worker.ts", import.meta.url);
	const report = Promise.withResolvers<Record<string, string>>();
	let stop: () => unknown;
	if (prefix === "worker") {
		const worker = new Worker(url);
		worker.onmessage = event => report.resolve(event.data);
		worker.onerror = event => report.reject(new Error(event.message));
		stop = () => worker.terminate();
	} else {
		const worker = new NodeWorker(url);
		worker.once("message", report.resolve);
		worker.once("error", report.reject);
		stop = () => worker.terminate();
	}
	try {
		const entries = Object.entries(await report.promise);
		return Object.fromEntries(
			entries.map(([key, value]) => [`${prefix}${key[0].toUpperCase()}${key.slice(1)}`, value]),
		);
	} finally {
		await stop();
	}
}

it("reports the test-runtime marker each kind of child receives, and no name the preload removes", async () => {
	const cmd = [process.execPath, ...REPORT_ARGS];
	const received = {
		ownProcessEnv: seen(process.env),
		ownBunEnv: seen(Bun.env),
		bunSpawn: await new Response(Bun.spawn(cmd, { stdout: "pipe" }).stdout).text(),
		bunSpawnCmd: await new Response(Bun.spawn({ cmd, stdout: "pipe" }).stdout).text(),
		bunSpawnSync: Bun.spawnSync(cmd).stdout.toString(),
		bunSpawnSyncCmd: Bun.spawnSync({ cmd }).stdout.toString(),
		processEnv: Bun.spawnSync(cmd, { env: { ...process.env } }).stdout.toString(),
		nodeChildProcess: nodeSpawnSync(process.execPath, REPORT_ARGS, { encoding: "utf8" }).stdout,
		bunShell: await Bun.$`${process.execPath} ${REPORT_ARGS}`.text(),
		nativeShell: await nativeChildOutput(onChunk =>
			new Shell().run({ command: cmd.map(shellQuote).join(" "), timeoutMs: 10_000 }, onChunk),
		),
		nativePty: await nativeChildOutput(onChunk =>
			new PtySession().startArgv({ application: process.execPath, args: REPORT_ARGS, timeoutMs: 10_000 }, onChunk),
		),
		...(await workerReport("worker")),
		...(await workerReport("nodeWorker")),
		removedByCaller: Bun.spawnSync(cmd, { env: { ...process.env, PI_TEST_RUNTIME: undefined } }).stdout.toString(),
	};
	console.log(`CHILD_MARKERS ${JSON.stringify(received)}`);
	expect(Object.values(received).every(value => value === "1" || value === "unset")).toBe(true);
});
