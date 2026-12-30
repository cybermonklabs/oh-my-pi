// A worker helper that serves more than one session names its own process (`omp lsp mux`, `omp daemon broker`):
// tools that walk the process tree up to the nearest `omp` stop at such a name, since the helper belongs to no one
// session. The worker dispatcher also gives the process the generic name `omp`, at the same time as the helper
// starts; the generic name must never replace the helper's own.
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { daemonRuntimeDir } from "../src/launch/paths";
import { PARENT_WATCHDOG_WORKER_ARG } from "../src/cli/worker-selectors";
import { LSP_MUX_PROJECT_DIR_ENV, LSP_MUX_SOCKET_ENV, LSP_MUX_WORKER_ARG } from "../src/lsp/mux/protocol";
import { managedDaemonEnv, ompDaemonSpecEnv, resolveWorkerSpawnCmd } from "../src/subprocess/worker-client";

async function waitForBanner(stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const timer = setTimeout(() => void reader.cancel("no mux banner"), timeoutMs);
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`the mux exited before it listened: ${text}`);
			text += decoder.decode(value, { stream: true });
			if (/omp lsp mux listening on \S+/.test(text)) return;
		}
	} finally {
		clearTimeout(timer);
		reader.releaseLock();
	}
}

async function comm(pid: number): Promise<string> {
	return (await fs.readFile(`/proc/${pid}/comm`, "utf8")).trimEnd();
}

const delayGenericName = path.join(import.meta.dir, "fixtures", "delay-generic-process-name.ts");

/** How long the preload waits for the helper's own name (PI_TEST_HELPER_NAME_WAIT_MS); tests wait longer. */
const HELPER_NAME_WAIT_MS = 15_000;

interface GenericWrite {
	/** "named" when the process had a helper's name before the dispatcher's import settled. */
	waited: string;
	/** The setter the dispatcher called, and with what. */
	setter: string;
	name: string;
	/** False when the dispatcher called a setter the module does not have: the write never happened. */
	wrote: boolean;
	/** The kernel name of the thread that made the generic write, read after it. */
	thread: string;
}

/** The dispatcher's generic write, published whole by the preload once the real setter returned. */
async function genericWrite(marker: string, timeoutMs: number): Promise<GenericWrite> {
	const deadline = Date.now() + timeoutMs;
	while (!(await fs.exists(marker))) {
		if (Date.now() > deadline) throw new Error(`the worker dispatcher wrote no generic name in ${timeoutMs} ms`);
		await Bun.sleep(20);
	}
	return JSON.parse(await fs.readFile(marker, "utf8")) as GenericWrite;
}

interface MuxNames {
	/** The dispatcher's generic write, when the test forced it to come after the mux's own. */
	generic?: GenericWrite;
	/** The mux's kernel name once it listens (and, when forced, once the generic write returned). */
	atReady: string;
	/** The same, 1.5 s later. */
	later: string;
}

/**
 * Starts an LSP mux as the launch broker would and waits until it listens. With `genericNameLast`, the dispatcher's
 * generic write is held until the mux has named itself, and the names are read only after that write returned.
 */
async function muxNames(genericNameLast: boolean): Promise<MuxNames> {
	const tempDir = TempDir.createSync("@omp-helper-process-name-");
	const projectDir = path.join(tempDir.path(), "project");
	await fs.mkdir(projectDir);
	const runtimeDir = daemonRuntimeDir(projectDir);
	const marker = path.join(tempDir.path(), "generic-name-written");
	let mux: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
	try {
		await fs.mkdir(runtimeDir, { recursive: true });
		const endpoint = ipcEndpoint(runtimeDir, "lsp-mux");
		const env = managedDaemonEnv(
			ompDaemonSpecEnv({ [LSP_MUX_SOCKET_ENV]: endpoint, [LSP_MUX_PROJECT_DIR_ENV]: projectDir }),
		);
		const spawn = resolveWorkerSpawnCmd(LSP_MUX_WORKER_ARG);
		let cmd = spawn.cmd;
		if (genericNameLast) {
			// From source only: a compiled binary takes no preload, and there the generic name is already last.
			expect(cmd[0]).toBe(process.execPath);
			cmd = [cmd[0], "--preload", delayGenericName, ...cmd.slice(1)];
			env.PI_TEST_GENERIC_NAME_MARKER = marker;
			env.PI_TEST_HELPER_NAME_WAIT_MS = String(HELPER_NAME_WAIT_MS);
			// The preload waits for this exact name: an intermediate `omp …` name is not the mux's own.
			env.PI_TEST_HELPER_NAME = "omp lsp mux";
		}
		mux = Bun.spawn(cmd, { cwd: spawn.cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		await waitForBanner(mux.stdout, 20_000);
		// Longer than the preload's own wait for the helper's name, so its `waited: "timeout"` reaches the test.
		const generic = genericNameLast ? await genericWrite(marker, HELPER_NAME_WAIT_MS + 10_000) : undefined;
		const atReady = await comm(mux.pid);
		await Bun.sleep(1_500);
		return { generic, atReady, later: await comm(mux.pid) };
	} finally {
		mux?.kill();
		await mux?.exited;
		await fs.rm(runtimeDir, { recursive: true, force: true });
		tempDir.removeSync();
	}
}

describe.skipIf(process.platform !== "linux")("a worker helper's process name", () => {
	it("stays the LSP mux's own when the dispatcher writes the generic name after it", async () => {
		const names = await muxNames(true);
		// The forced order happened: the mux named itself, then the dispatcher wrote `omp`.
		expect(names.generic).toMatchObject({ waited: "named", name: "omp", wrote: true, thread: "omp lsp mux" });
		expect({ atReady: names.atReady, later: names.later }).toEqual({ atReady: "omp lsp mux", later: "omp lsp mux" });
	}, 60_000);

	it("is the LSP mux's own after ordinary startup from source", async () => {
		expect(await muxNames(false)).toEqual({ generic: undefined, atReady: "omp lsp mux", later: "omp lsp mux" });
	}, 60_000);

	it("stays its host's own when a CLI worker thread starts in it", async () => {
		// The way `startParentWatchdog` starts its thread: the CLI entry, re-entered with a worker selector. The thread
		// takes the preload, so the host reads its names only after the thread's dispatcher wrote the generic one.
		using tempDir = TempDir.createSync("@omp-helper-thread-name-");
		const marker = path.join(tempDir.path(), "generic-name-written");
		const cli = path.join(import.meta.dir, "..", "src", "cli.ts");
		const names = path.join(import.meta.dir, "..", "..", "utils", "src", "process-name.ts");
		const probe = [
			`import { setProcessName } from ${JSON.stringify(names)};`,
			`setProcessName("omp lsp mux");`,
			`const w = new Worker(${JSON.stringify(cli)}, { type: "module", argv: [${JSON.stringify(PARENT_WATCHDOG_WORKER_ARG)}], preload: [${JSON.stringify(delayGenericName)}] });`,
			`w.addEventListener("error", event => { process.stderr.write(String(event.message)); process.exit(3); });`,
			`const deadline = Date.now() + ${HELPER_NAME_WAIT_MS + 10_000};`,
			`while (!require("node:fs").existsSync(${JSON.stringify(marker)})) {`,
			`	if (Date.now() > deadline) { process.stderr.write("the thread's dispatcher wrote no generic name"); process.exit(4); }`,
			`	await Bun.sleep(20);`,
			`}`,
			`const generic = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(marker)}, "utf8"));`,
			`const comm = require("node:fs").readFileSync("/proc/self/comm", "utf8").trim();`,
			`process.stdout.write(JSON.stringify({ generic, comm, title: process.title }));`,
			`process.exit(0);`,
		].join("\n");
		const env = {
			...process.env,
			PI_TEST_GENERIC_NAME_MARKER: marker,
			PI_TEST_HELPER_NAME_WAIT_MS: String(HELPER_NAME_WAIT_MS),
			PI_TEST_HELPER_NAME: "omp lsp mux",
		};
		const result = await Bun.$`${process.execPath} -e ${probe}`.env(env).quiet().nothrow();
		expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
		const report = JSON.parse(result.stdout.toString());
		// The thread's dispatcher wrote the generic name, after the host had its own, and named the
		// thread itself: a default that skipped worker threads would leave it `Worker`.
		expect(report.generic).toMatchObject({ waited: "named", name: "omp", wrote: true, thread: "omp" });
		expect({ comm: report.comm, title: report.title }).toEqual({ comm: "omp lsp mux", title: "omp lsp mux" });
	}, 60_000);
});
