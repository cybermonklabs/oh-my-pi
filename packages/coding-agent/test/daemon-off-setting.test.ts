import { afterEach, expect, test } from "bun:test";
import { bindEffects } from "../src/config/registry";
import { Settings } from "../src/config/settings";
import { daemonDisabled } from "../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../src/daemon/protocol";
import { cfgDaemonEnabled } from "../src/daemon/settings";

const inherited = process.env[DAEMON_ENABLED_ENV];

afterEach(() => {
	if (inherited === undefined) delete process.env[DAEMON_ENABLED_ENV];
	else process.env[DAEMON_ENABLED_ENV] = inherited;
});

test("turning daemon.enabled off in a running process takes effect at the next start", () => {
	delete process.env[DAEMON_ENABLED_ENV];
	const settings = Settings.isolated();
	const release = bindEffects(settings);
	try {
		expect(daemonDisabled()).toBe(false);
		cfgDaemonEnabled.override(settings, false);
		expect(process.env[DAEMON_ENABLED_ENV]).toBeUndefined();
		expect(daemonDisabled()).toBe(false);
	} finally {
		release();
	}
});
