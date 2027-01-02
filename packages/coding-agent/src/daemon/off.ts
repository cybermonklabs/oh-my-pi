/** Whether the per-user omp daemon is turned off for this process, from the environment or the config. */
import type { Settings } from "../config/settings";
import { daemonDisabled, daemonSettingApplied, setDaemonEnabled } from "./paths";
import { userDaemonFlag } from "./restart-env";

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
 * Record `settings`, which this process loaded for a project it acts on, in the daemon decision
 * (`Settings.daemonDecision`). The first load recorded is the start-up snapshot and counts every layer.
 * Later loads, and the settings a worker thread mirrors from the main thread (which made the start-up
 * decision and passed an off on in `OMP_DAEMON`), count only the project's own layers. After the
 * start-up snapshot, only an off changes the decision.
 */
export function recordLoadedSettings(settings: Settings, options?: { mirror?: boolean }): void {
	const startup = !daemonSettingApplied() && options?.mirror !== true;
	if (settings.daemonDecision(startup ? "startup" : "project") === false) setDaemonEnabled(false);
	else if (!daemonSettingApplied()) setDaemonEnabled(true);
}

/** A settings load for a project this process acts on failed: the daemon is off until the process exits. */
export function recordSettingsLoadFailed(): void {
	setDaemonEnabled(false);
}

/**
 * Whether the daemon is turned off for this use. An `OMP_DAEMON` the user set decides. Else the
 * settings this process loaded decide ({@link daemonDisabled}). A process that loaded no settings
 * reads the config of its project once, through the installed load or else `fallbackLoad`. A config
 * that cannot be read turns the daemon off.
 */
export function daemonTurnedOff(fallbackLoad?: () => Promise<Settings>): Promise<boolean> {
	if (userDaemonFlag() || daemonSettingApplied()) return Promise.resolve(daemonDisabled());
	const load = loadSettings ?? fallbackLoad;
	if (!load) return Promise.resolve(daemonDisabled());
	configRead ??= readConfiguredOff(load);
	return configRead;
}

async function readConfiguredOff(load: () => Promise<Settings>): Promise<boolean> {
	try {
		recordLoadedSettings(await load());
	} catch {
		recordSettingsLoadFailed();
	}
	return daemonDisabled();
}
