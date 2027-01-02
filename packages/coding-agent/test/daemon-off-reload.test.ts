/** A strict reload from disk that fails turns the daemon off, as a failed load does. */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { DaemonDisabledError, daemonClient } from "../src/daemon/client";
import { daemonDisabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";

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

/** A clean home with a project `on` that keeps the daemon's default and a project `off` whose `.omp/config.yml` turns it off. */
async function workspace(prefix: string) {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	const agentDir = path.join(home, ".omp", "agent");
	const on = path.join(home, "on");
	const off = path.join(home, "off");
	await fs.mkdir(on, { recursive: true });
	await Bun.write(path.join(off, ".omp", "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
	const env = environment({
		[DAEMON_ENABLED_ENV]: undefined,
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_CONFIG_FILES: undefined,
		OMP_CONFIG_ROOT: undefined,
		OMP_PROFILE: undefined,
		PI_PROFILE: undefined,
	});
	return {
		home,
		agentDir,
		on,
		off,
		async [Symbol.asyncDispose]() {
			env[Symbol.dispose]();
			await fs.rm(home, { recursive: true, force: true });
		},
	};
}

test("Settings.reloadFromDisk that rejects on an unreadable project config turns the daemon off", async () => {
	await using space = await workspace("omp-daemon-reload-");
	const settings = await Settings.init({ cwd: space.on, agentDir: space.agentDir });
	expect(daemonDisabled()).toBe(false);
	await Bun.write(path.join(space.on, ".omp", "config.yml"), "daemon: [unclosed\n");
	await expect(settings.reloadFromDisk()).rejects.toThrow();
	expect({ disabled: daemonDisabled(), env: process.env[DAEMON_ENABLED_ENV] }).toEqual({ disabled: true, env: "off" });
	await expect(daemonClient()).rejects.toBeInstanceOf(DaemonDisabledError);
});
