/**
 * Shared test isolation for stats Bun tests.
 *
 * The default profile's stats.db is redirected to `$XDG_DATA_HOME/omp/stats.db`
 * by {@link DirResolver} whenever `agentDirOverride === defaultAgent`. Tests
 * that only set `PI_CONFIG_DIR` + `setAgentDir(<home>/<config>/agent)` resolve
 * to that default and silently share `stats.db` across files when an XDG
 * variable is set (e.g. CI's `XDG_DATA_HOME`), producing the cross-test row
 * pollution that fails `db-range`, `behavior-backfill`, `priority-premium-*`,
 * and `agent-type` runs.
 *
 * `installStatsTestIsolation` snapshots and clears `XDG_*_HOME`, the config-root
 * overrides the test preload sets (`OMP_CONFIG_ROOT`, `OMP_DOWNLOAD_ROOT`, which
 * would replace the config root this sets) and `PI_CONFIG_DIR` for the test,
 * points the agent directory at a fresh `TempDir`, closes the stats DB handle,
 * and tears everything back down in the matching `afterEach`.
 */
import { afterEach, beforeEach } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb } from "@oh-my-pi/omp-stats/db";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const ROOT_ENV_KEYS = [
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"OMP_CONFIG_ROOT",
	"OMP_DOWNLOAD_ROOT",
] as const;

export interface StatsTestIsolation {
	/** Active per-test `TempDir`. Null between tests. */
	current(): TempDir | null;
}

export function installStatsTestIsolation(prefix: string): StatsTestIsolation {
	let restoreDirs: () => void;
	let originalConfigDir: string | undefined;
	const originalRootEnv: Record<string, string | undefined> = {};
	let tempDir: TempDir | null = null;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		tempDir = TempDir.createSync(prefix);
		originalConfigDir = process.env.PI_CONFIG_DIR;
		for (const key of ROOT_ENV_KEYS) {
			originalRootEnv[key] = process.env[key];
			delete process.env[key];
		}
		const configDir = path.relative(os.homedir(), tempDir.join("config"));
		process.env.PI_CONFIG_DIR = configDir;
		setAgentDir(path.join(os.homedir(), configDir, "agent"));
	});

	afterEach(() => {
		closeDb();
		if (originalConfigDir === undefined) {
			delete process.env.PI_CONFIG_DIR;
		} else {
			process.env.PI_CONFIG_DIR = originalConfigDir;
		}
		for (const key of ROOT_ENV_KEYS) {
			const prior = originalRootEnv[key];
			if (prior === undefined) delete process.env[key];
			else process.env[key] = prior;
		}
		restoreDirs();
		tempDir?.removeSync();
		tempDir = null;
	});

	return {
		current() {
			return tempDir;
		},
	};
}
