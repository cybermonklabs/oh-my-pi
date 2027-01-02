/** Whether the per-user omp daemon is turned off for this process, from the environment or the config. */
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { daemonDisabled, daemonSettingApplied, recordDaemonSettings, setDaemonEnabled } from "./paths";
import { DAEMON_ENABLED_ENV } from "./protocol";
import { cfgDaemonEnabled } from "./settings";

let loadSettings: (() => Promise<Settings>) | undefined;
let configRead: Promise<boolean> | undefined;

/**
 * Install the read-only settings load of the process's project that {@link daemonTurnedOff} falls
 * back to. The settings module installs it when it loads, so the daemon client does not import the
 * settings.
 */
export function setDaemonSettingsLoader(load: () => Promise<Settings>): void {
	loadSettings = load;
}

/**
 * Record `settings`, which this process loaded, as the source of `daemon.enabled` at the first
 * daemon use ({@link recordDaemonSettings}); `global` marks the process's global settings.
 */
export function recordLoadedSettings(settings: Settings, global: boolean): void {
	recordDaemonSettings(() => cfgDaemonEnabled.get(settings), global);
}

/**
 * Whether the daemon is turned off for this process. `OMP_DAEMON` decides when it is set. Else
 * `daemon.enabled` of the settings this process applied or loaded decides ({@link daemonDisabled}).
 * A process that loaded no settings reads the config of its project once, through the installed
 * load or else `fallbackLoad`. Off sets `OMP_DAEMON=off`, so child processes agree. A config that
 * cannot be read leaves the daemon on.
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
