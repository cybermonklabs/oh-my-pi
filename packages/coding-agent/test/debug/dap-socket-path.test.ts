/**
 * On Linux, DapClient starts a socket-mode adapter with `--listen=unix:<path>`, then waits for the socket at that
 * path and dials it. The path is a new name in the temporary directory TMPDIR names, not in the /tmp every process
 * shares. The adapter runs in a working directory of its own, so the path must be absolute: with a relative TMPDIR
 * the adapter would bind its socket under its own working directory while omp waited under omp's, until the launch
 * timed out. The directory is kept as TMPDIR gives it: a `..` after a symbolic link is the kernel's to resolve. When
 * the path in TMPDIR's directory does not fit `sun_path`, the socket goes in /tmp.
 *
 * Each case runs DapClient in a child bun, since TMPDIR and the working directory belong to the whole process. The
 * fake adapter writes the path it was given to `listen-path` in its working directory and listens there.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const CLIENT_MODULE = path.join(import.meta.dir, "../../src/dap/client.ts");

/** The longest path a Unix socket binds at on Linux: `sun_path` holds 108 bytes, its NUL among them. */
const LINUX_SUN_PATH_MAX = 107;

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
	/** Sockets a launch left in /tmp, removed after the case. */
	let sharedSockets: string[];

	beforeEach(async () => {
		// A short absolute root, whatever the runner's TMPDIR: the socket paths of the cases that expect the socket in
		// it must fit `sun_path`, and the launcher's paths must not depend on a working directory.
		directory = await fs.mkdtemp("/tmp/dap-socket-");
		adapterCwd = path.join(directory, "adapter");
		sharedSockets = [];
		await fs.mkdir(path.join(directory, "tmp"));
		// The adapter's own `tmp` exists too, so a relative path binds there as well, and omp waits for a socket
		// in its own `tmp` that never comes: the timeout a real adapter caused, not a failed bind.
		await fs.mkdir(path.join(adapterCwd, "tmp"), { recursive: true });
		await Bun.write(path.join(adapterCwd, "adapter.ts"), FAKE_ADAPTER);
		await Bun.write(path.join(directory, "launcher.ts"), LAUNCHER);
	});

	afterEach(async () => {
		for (const socket of sharedSockets) await fs.rm(socket, { force: true });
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
		if (listenPath !== undefined && path.dirname(listenPath) === "/tmp") sharedSockets.push(listenPath);
		return { code, output: stdout + stderr, listenPath };
	}

	// Control: with TMPDIR at the system's /tmp, a client that ignores TMPDIR and one that reads it put the socket
	// in the same directory, so this reads PASS with and without the fix.
	it("control: launches with TMPDIR=/tmp", async () => {
		const result = await launch("/tmp");
		expect(result.listenPath).toBeString();
		expect(path.dirname(result.listenPath ?? "")).toBe("/tmp");
		expect(result).toMatchObject({ code: 0 });
	}, 30_000);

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

	it("keeps a `..` after a symbolic link in TMPDIR for the kernel to resolve, and launches", async () => {
		// `link/..` is the parent of the link's target (`a`), where `tmpx` is; a lexical normalisation names
		// `<directory>/tmpx`, which does not exist.
		await fs.mkdir(path.join(directory, "a", "b"), { recursive: true });
		await fs.mkdir(path.join(directory, "a", "tmpx"));
		await fs.symlink(path.join(directory, "a", "b"), path.join(directory, "link"));
		const tmpdir = `${directory}/link/../tmpx`;
		const result = await launch(tmpdir);
		expect(result.listenPath).toBeString();
		expect(path.dirname(result.listenPath ?? "")).toBe(tmpdir);
		expect(result).toMatchObject({ code: 0 });
	}, 30_000);

	// A socket path that does not fit sun_path cannot be bound, so the socket goes in /tmp, as before the fix.
	it("puts the socket in /tmp when the path in TMPDIR would not fit sun_path, and launches", async () => {
		const longTmp = path.join(directory, "l".repeat(100));
		await fs.mkdir(longTmp);
		// The directory alone already makes any socket name in it too long.
		expect(Buffer.byteLength(path.join(longTmp, "x.sock"))).toBeGreaterThan(LINUX_SUN_PATH_MAX);
		const result = await launch(longTmp);
		expect(result.listenPath).toBeString();
		expect(path.dirname(result.listenPath ?? "")).toBe("/tmp");
		expect(result).toMatchObject({ code: 0 });
	}, 30_000);
});
