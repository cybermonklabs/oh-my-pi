/**
 * A change to the user's `daemon.enabled` in a running process waits for the next start: a later load
 * for a project counts only that project's own settings.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { daemonDisabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";
import { cfgDaemonEnabled } from "../src/daemon/settings";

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

test("a saved daemon.enabled false waits for the next start through same-directory clones and read-only loads", async () => {
	await using space = await workspace("omp-daemon-next-start-");
	const settings = await Settings.init({ cwd: space.on, agentDir: space.agentDir });
	expect(daemonDisabled()).toBe(false);
	cfgDaemonEnabled.set(settings, false);
	await settings.flush();
	await settings.cloneForCwd(space.on);
	await Settings.loadReadOnly({ cwd: space.on, agentDir: space.agentDir });
	expect({
		saved: cfgDaemonEnabled.get(settings),
		disabled: daemonDisabled(),
		env: process.env[DAEMON_ENABLED_ENV],
	}).toEqual({ saved: false, disabled: false, env: undefined });

	await settings.cloneForCwd(space.off);
	expect({ disabled: daemonDisabled(), env: process.env[DAEMON_ENABLED_ENV] }).toEqual({ disabled: true, env: "off" });
});
