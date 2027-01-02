/** Whether the per-user omp daemon is turned off for this process, from the environment or the config. */
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { daemonDisabled, daemonSettingApplied, setDaemonEnabled } from "./paths";
import { DAEMON_ENABLED_ENV } from "./protocol";
import { cfgDaemonEnabled } from "./settings";

let loadSettings: (() => Promise<Settings>) | undefined;
let configRead: Promise<boolean> | undefined;

/**
 * Install the read-only settings load {@link daemonTurnedOff} reads `daemon.enabled` from. The
 * settings module installs it when it loads, so the daemon client does not import the settings.
 */
export function setDaemonSettingsLoader(load: () => Promise<Settings>): void {
	loadSettings = load;
}

/**
 * Whether the daemon is turned off for this process. `OMP_DAEMON` decides when it is set. Else the
 * first `daemon.enabled` this process applied decides; a command that never loaded the settings
 * reads the value from the config once, through the installed load or else `fallbackLoad`. Off sets
 * `OMP_DAEMON=off`, so {@link daemonDisabled} and child processes agree. A config that cannot be
 * read leaves the daemon on.
 */
export function daemonTurnedOff(fallbackLoad?: () => Promise<Settings>): Promise<boolean> {
	if (process.env[DAEMON_ENABLED_ENV] || daemonSettingApplied()) return Promise.resolve(daemonDisabled());
	const load = loadSettings ?? fallbackLoad;
	if (!load) {
		logger.debug("daemon.enabled not read: the settings module is not loaded; the daemon stays on");
		return Promise.resolve(false);
	}
	configRead ??= readConfiguredOff(load);
	return configRead;
}

async function readConfiguredOff(load: () => Promise<Settings>): Promise<boolean> {
	try {
		setDaemonEnabled(cfgDaemonEnabled.get(await load()));
	} catch (error) {
		logger.debug("Could not read daemon.enabled; the daemon stays on", { error: toError(error).message });
	}
	return daemonDisabled();
}
