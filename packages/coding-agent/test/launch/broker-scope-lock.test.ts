import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileLock, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, DAEMON_WORKER_ARG } from "../../src/daemon/protocol";
import { waitFor } from "../fixtures/daemon-harness";
import { DaemonConn, TestDaemon } from "../fixtures/daemon-proc-harness";
import { holdAsAnOlderLinuxBuild } from "../helpers/older-build-lock";

const CLI = path.join(import.meta.dir, "../../src/cli.ts");

/** A held scope returns without serving; a free scope answers and shuts down. */
async function attempt(runtimeDir: string, held: boolean): Promise<void> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		[DAEMON_DIR_ENV]: runtimeDir,
		PI_TEST_RUNTIME: "1",
		PI_CODING_AGENT_DIR: path.join(path.dirname(runtimeDir), "agent"),
	};
	delete env[DAEMON_TCP_ENV];
	const child = Bun.spawn([process.execPath, CLI, DAEMON_WORKER_ARG], {
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	try {
		if (!held) {
			const conn = await waitFor(async () => {
				try {
					const token = (await Bun.file(path.join(runtimeDir, "token")).text()).trim();
					return await DaemonConn.connect(ipcEndpoint(runtimeDir, "daemon"), token, () => {});
				} catch {
					if (child.exitCode !== null) throw new Error(await stderr);
					return undefined;
				}
			}, "the daemon to serve");
			try {
				expect((await conn.request({ op: "ping" })).pid).toBe(child.pid);
				await conn.request({ op: "shutdown" });
			} finally {
				await conn.close();
			}
		}
		expect(await child.exited, await stderr).toBe(0);
	} finally {
		if (child.exitCode === null) child.kill();
		await child.exited;
	}
}

describe.skipIf(process.platform === "win32")("daemon scope lock", () => {
	it("keeps its scope through a deleted runtime dir: a daemon started meanwhile serves nothing", async () => {
		const { daemon, conn } = await TestDaemon.start();
		const lockPath = `${daemon.dir}.lock`;
		try {
			expect((await conn.request({ op: "ping" })).pid).toBe(daemon.pid);
			// A stopped holder keeps its lock but skips its once-a-second scope check,
			// which would otherwise release the scope while the second daemon starts.
			process.kill(daemon.pid, "SIGSTOP");
			try {
				await fs.rm(daemon.dir, { recursive: true, force: true });
				await attempt(daemon.dir, true);
				expect(FileLock.isHeld(lockPath)).toBe(true);
			} finally {
				if (daemon.running) process.kill(daemon.pid, "SIGCONT");
			}
			// Resumed, it finds its runtime dir gone and releases the scope.
			expect(await daemon.exited).toBe(0);
			expect(FileLock.isHeld(lockPath)).toBe(false);
		} finally {
			await daemon.dispose();
		}
	}, 30_000);

	it("releases the sidecar after its runtime dir disappears even with a client connected", async () => {
		const { daemon, conn } = await TestDaemon.start();
		const lockPath = `${daemon.dir}.lock`;
		try {
			expect((await conn.request({ op: "ping" })).pid).toBe(daemon.pid);
			expect(FileLock.isHeld(lockPath)).toBe(true);
			await fs.rm(daemon.dir, { recursive: true, force: true });
			// A competing start recreates the directory before it discovers the held sidecar.
			await fs.mkdir(daemon.dir);
			await waitFor(() => !daemon.running, "the unreachable daemon to exit", 15_000);
			expect(await daemon.exited).toBe(0);
			expect(FileLock.isHeld(lockPath)).toBe(false);
			// Shared sidecars stay on disk: deleting them can split the lock between two inodes.
			expect(await Bun.file(lockPath).exists()).toBe(true);
			await attempt(daemon.dir, false);
		} finally {
			await daemon.dispose();
		}
	}, 30_000);

	it("steps back while an older daemon holds the lock inside its runtime directory", async () => {
		using tempDir = TempDir.createSync("@omp-daemon-older-");
		const runtimeDir = tempDir.join("runtime");
		await fs.mkdir(runtimeDir);
		const older = FileLock.tryAcquire(path.join(runtimeDir, "daemon.lock"));
		try {
			expect(older.acquired).toBe(true);
			await attempt(runtimeDir, true);
		} finally {
			older.release();
		}
		await attempt(runtimeDir, false);
	}, 30_000);

	it.skipIf(process.platform !== "linux")(
		"steps back while an older Linux build holds the abstract lock name",
		async () => {
			using tempDir = TempDir.createSync("@omp-daemon-older-linux-");
			const runtimeDir = tempDir.join("runtime");
			await fs.mkdir(runtimeDir);
			const release = holdAsAnOlderLinuxBuild(path.join(runtimeDir, "daemon.lock"));
			try {
				await attempt(runtimeDir, true);
			} finally {
				release();
			}
			await attempt(runtimeDir, false);
		},
		30_000,
	);
});
