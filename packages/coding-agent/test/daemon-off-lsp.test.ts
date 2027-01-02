/**
 * One process that used a daemon-hosted language server for a root, then loads the settings of a
 * project that turns the daemon off: the next lookup for that root no longer hands out the client
 * it cached while the daemon was on, but one of a server the process runs itself.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { Settings } from "../src/config/settings";
import { closeDaemonClient, daemonClient } from "../src/daemon/client";
import { daemonDisabled, setDaemonEnabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";
import { getOrCreateClient, holdSharedLsp, sendRequest, shutdownAll } from "../src/lsp/client";
import type { ServerConfig } from "../src/lsp/types";
import { IsolatedDaemon, isAlive, waitFor } from "./fixtures/daemon-harness";

const FIXTURE = path.join(import.meta.dir, "fixtures", "fake-lsp-server.ts");

/** Set each `process.env` key to its value (delete it when undefined) until disposed. */
function environment(overrides: Record<string, string | undefined>): Disposable {
	const saved = Object.keys(overrides).map(key => [key, process.env[key]] as const);
	const apply = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	for (const [key, value] of Object.entries(overrides)) apply(key, value);
	return {
		[Symbol.dispose]() {
			for (const [key, value] of saved) apply(key, value);
		},
	};
}

test.skipIf(process.platform === "win32")(
	"after loading an off project's settings, a lookup for a root the daemon served starts a server of its own",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-daemon-off-lsp-"));
		const offProject = path.join(home, "off-project");
		await Bun.write(path.join(offProject, ".omp", "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
		await fs.mkdir(path.join(home, "root"));
		const root = await fs.realpath(path.join(home, "root"));
		using _env = environment({
			[DAEMON_ENABLED_ENV]: undefined,
			HOME: home,
			PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
			PI_CONFIG_FILES: undefined,
			OMP_CONFIG_ROOT: undefined,
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
		});
		const config: ServerConfig = {
			command: process.execPath,
			args: ["run", FIXTURE],
			fileTypes: [".daemon-off"],
			rootMarkers: [],
		};
		const hold = holdSharedLsp(true);
		const pids: number[] = [];
		await using harness = await IsolatedDaemon.create();
		try {
			setDaemonEnabled(true);
			const daemonPid = (await daemonClient()).welcome.daemon.pid;
			pids.push(daemonPid);
			harness.track(daemonPid);

			const shared = await getOrCreateClient(config, root, 20_000);
			const sharedPid = shared.proc.pid ?? 0;
			pids.push(sharedPid);
			harness.track(sharedPid);
			expect({ sharedMux: shared.proc.sharedMux, parent: Process.fromPid(sharedPid)?.ppid }).toEqual({
				sharedMux: true,
				parent: daemonPid,
			});
			expect(await sendRequest(shared, "test/echo", { value: "on" }, undefined, 10_000)).toEqual({ value: "on" });

			await Settings.loadReadOnly({ cwd: offProject });
			expect(daemonDisabled()).toBe(true);

			const local = await getOrCreateClient(config, root, 20_000);
			const localPid = local.proc.pid ?? 0;
			pids.push(localPid);
			harness.track(localPid);
			expect({
				sameClient: local === shared,
				sharedMux: local.proc.sharedMux ?? false,
				sameServer: localPid === sharedPid,
				parent: Process.fromPid(localPid)?.ppid,
			}).toEqual({ sameClient: false, sharedMux: false, sameServer: false, parent: process.pid });
			expect(await sendRequest(local, "test/echo", { value: "off" }, undefined, 10_000)).toEqual({ value: "off" });

			await waitFor(() => shared.proc.exitCode !== null, "the link to the daemon-hosted server to close", 10_000);
			await expect(sendRequest(shared, "test/echo", { value: "late" }, undefined, 5_000)).rejects.toThrow();
			expect(await getOrCreateClient(config, root, 20_000)).toBe(local);
		} finally {
			hold.release();
			await shutdownAll();
			await closeDaemonClient();
			for (const pid of pids) if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL");
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	60_000,
);
