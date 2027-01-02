/**
 * One process that used the daemon for a project, then loads the settings of a project that turns it
 * off: from then on, new uses refuse, also through the handles it cached while the daemon was on.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { Settings } from "../src/config/settings";
import { closeDaemonClient, DaemonDisabledError, daemonClient, registerOnBoard } from "../src/daemon/client";
import { daemonDir, daemonDisabled, setDaemonEnabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV, GLOBAL_SCOPE, type UnitScope } from "../src/daemon/protocol";
import { tryAcquireSessionLease } from "../src/session/lease-client";
import { SESSION_LEASES_KIND } from "../src/session/move-control";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";

const SCOPE: UnitScope = { kind: "session", id: "daemon-off-switch" };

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
	"after loading an off project's settings, the shared client, the board and the lease bridge refuse new uses",
	async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-daemon-off-switch-"));
		const offProject = path.join(home, "off-project");
		await Bun.write(path.join(offProject, ".omp", "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
		using _env = environment({
			[DAEMON_ENABLED_ENV]: undefined,
			HOME: home,
			PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
			PI_CONFIG_FILES: undefined,
			OMP_CONFIG_ROOT: undefined,
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
		});
		const listed = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		const releases: (() => void)[] = [];
		let daemonPid: number | undefined;
		await using harness = await IsolatedDaemon.create();
		try {
			setDaemonEnabled(true);
			const client = await daemonClient();
			daemonPid = client.welcome.daemon.pid;
			harness.track(daemonPid);
			const profile = getSessionsDir(daemonDir());
			const probe = async (id: string) =>
				(await client.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] }))[0];
			const listedKeys = async () =>
				(await client.request({ op: "list", scope: SCOPE })).units.map(unit => unit.key);

			const onLease = tryAcquireSessionLease("while-on", profile);
			if (!onLease) throw new Error("the claim while on was refused");
			releases.push(() => onLease.release());
			expect(await probe("while-on")).toBe(true);
			const onEntry = registerOnBoard({
				kind: "external",
				scope: SCOPE,
				key: "while-on",
				label: "on",
				pid: listed.pid,
			});
			releases.push(() => onEntry.dispose());
			await waitFor(async () => (await listedKeys()).includes("while-on"), "the entry registered while on");

			await Settings.loadReadOnly({ cwd: offProject });

			expect({ disabled: daemonDisabled(), env: process.env[DAEMON_ENABLED_ENV] }).toEqual({
				disabled: true,
				env: "off",
			});
			await expect(daemonClient()).rejects.toBeInstanceOf(DaemonDisabledError);
			await expect(client.open({ kind: "external", scope: SCOPE, key: "opened-after-off" })).rejects.toBeInstanceOf(
				DaemonDisabledError,
			);
			await expect(client.attach({ kind: "external", scope: SCOPE, key: "while-on" })).rejects.toBeInstanceOf(
				DaemonDisabledError,
			);
			await expect(
				client.request({ op: "open", kind: "mutex", scope: GLOBAL_SCOPE, key: "request-after-off" }),
			).rejects.toBeInstanceOf(DaemonDisabledError);
			const globalKeys = (await client.request({ op: "list", scope: GLOBAL_SCOPE })).units.map(unit => unit.key);
			expect(globalKeys).not.toContain("request-after-off");
			const offEntry = registerOnBoard({
				kind: "external",
				scope: SCOPE,
				key: "after-off",
				label: "off",
				pid: listed.pid,
			});
			releases.push(() => offEntry.dispose());
			const offLease = tryAcquireSessionLease("after-off", profile);
			if (!offLease) throw new Error("the claim after off was refused");
			releases.push(() => offLease.release());
			await Bun.sleep(500);
			expect({ lease: await probe("after-off"), board: (await listedKeys()).includes("after-off") }).toEqual({
				lease: false,
				board: false,
			});
			expect(await probe("while-on")).toBe(true);
		} finally {
			for (const release of releases.splice(0).reverse()) release();
			await closeDaemonClient();
			if (daemonPid !== undefined) process.kill(daemonPid, "SIGKILL");
			listed.kill("SIGKILL");
			await fs.rm(home, { recursive: true, force: true });
		}
	},
	30_000,
);
