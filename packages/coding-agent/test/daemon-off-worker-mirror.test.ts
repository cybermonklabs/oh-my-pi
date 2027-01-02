/**
 * A worker thread runs a session on a mirror of the main thread's settings for it, and keeps its own
 * copy of the environment from when it started. The mirror of a project that turns the daemon off
 * turns it off in that thread too.
 */
import { expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { daemonDisabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";

test("a worker mirror of settings with daemon.enabled false turns the daemon off in its thread", () => {
	const saved = process.env[DAEMON_ENABLED_ENV];
	delete process.env[DAEMON_ENABLED_ENV];
	try {
		const source = Settings.isolated({ "daemon.enabled": false });
		expect(daemonDisabled()).toBe(false);
		const mirror = Settings.mirror(
			{
				write: () => source.mirrorState(),
				refresh: async () => source.mirrorState(),
				cloneForCwd: cwd => source.cloneForCwd(cwd),
			},
			source.mirrorState(),
		);
		expect(mirror.isMirror).toBe(true);
		expect({ disabled: daemonDisabled(), env: process.env[DAEMON_ENABLED_ENV] }).toEqual({
			disabled: true,
			env: "off",
		});
	} finally {
		if (saved === undefined) delete process.env[DAEMON_ENABLED_ENV];
		else process.env[DAEMON_ENABLED_ENV] = saved;
	}
});
