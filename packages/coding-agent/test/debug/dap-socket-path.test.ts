/**
 * On Linux, DapClient starts a socket-mode adapter with `--listen=unix:<path>`, a path in os.tmpdir(), then waits
 * for the socket at that path and dials it. The adapter runs in a working directory of its own, so the path must be
 * absolute: with a relative TMPDIR the adapter bound its socket under its own working directory while omp waited
 * under omp's, until the launch timed out.
 *
 * Each case runs DapClient in a child bun, since TMPDIR and the working directory belong to the whole process. The
 * fake adapter writes the path it was given to `listen-path` in its working directory and listens there.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const CLIENT_MODULE = path.join(import.meta.dir, "../../src/dap/client.ts");

const FAKE_ADAPTER = `import * as fs from "node:fs";
const prefix = "--listen=unix:";
const socketPath = process.argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length);
if (!socketPath) throw new Error("missing --listen=unix argument");
fs.writeFileSync("listen-path", socketPath);
Bun.listen({ unix: socketPath, socket: { data() {} } });
`;

// argv: the adapter's working directory, the adapter script.
const LAUNCHER = `import { DapClient } from ${JSON.stringify(CLIENT_MODULE)};
const [cwd, script] = process.argv.slice(2);
const client = await DapClient.spawn({
	adapter: {
		name: "fake",
		command: process.execPath,
		resolvedCommand: process.execPath,
		args: [script],
		languages: [],
		fileTypes: [],
		rootMarkers: [],
		launchDefaults: {},
		attachDefaults: {},
		connectMode: "socket",
		acceptsDirectoryProgram: false,
	},
	cwd,
	socketReadyTimeoutMs: 5_000,
});
const alive = client.isAlive();
await client.dispose();
if (!alive) throw new Error("the adapter was not alive after the launch");
`;

describe.skipIf(process.platform !== "linux")("DAP socket-mode adapter socket path (Linux)", () => {
	let directory: string;
	let adapterCwd: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "dap-socket-"));
		adapterCwd = path.join(directory, "adapter");
		await fs.mkdir(path.join(directory, "tmp"));
		// The adapter's own `tmp` exists too, so a relative path binds there as well, and omp waits for a socket
		// in its own `tmp` that never comes: the timeout a real adapter caused, not a failed bind.
		await fs.mkdir(path.join(adapterCwd, "tmp"), { recursive: true });
		await Bun.write(path.join(adapterCwd, "adapter.ts"), FAKE_ADAPTER);
		await Bun.write(path.join(directory, "launcher.ts"), LAUNCHER);
	});

	afterEach(async () => {
		await removeWithRetries(directory);
	});

	/** Runs the launcher in `directory` with `tmpdir` as TMPDIR; returns its exit, its output and the adapter's path. */
	async function launch(tmpdir: string) {
		const child = Bun.spawn(
			[process.execPath, path.join(directory, "launcher.ts"), adapterCwd, path.join(adapterCwd, "adapter.ts")],
			{ cwd: directory, env: { ...process.env, TMPDIR: tmpdir }, stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const listenPathFile = Bun.file(path.join(adapterCwd, "listen-path"));
		const listenPath = (await listenPathFile.exists()) ? await listenPathFile.text() : undefined;
		return { code, output: stdout + stderr, listenPath };
	}

	it("launches with an absolute TMPDIR", async () => {
		const result = await launch(path.join(directory, "tmp"));
		expect(result.listenPath).toBeString();
		expect(path.dirname(result.listenPath ?? "")).toBe(path.join(directory, "tmp"));
		expect(result).toMatchObject({ code: 0 });
	}, 30_000);

	it("gives the adapter a relative TMPDIR resolved against omp's working directory, and launches", async () => {
		const result = await launch("tmp");
		expect(result.listenPath).toBeString();
		expect(path.dirname(result.listenPath ?? "")).toBe(path.join(directory, "tmp"));
		expect(result).toMatchObject({ code: 0 });
	}, 30_000);
});
