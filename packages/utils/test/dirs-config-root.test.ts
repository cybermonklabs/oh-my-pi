import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as dirs from "@oh-my-pi/pi-utils/dirs";

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"OMP_PROFILE",
	"PI_PROFILE",
	"PI_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"PI_NATIVES_DIR",
	"OMP_CONFIG_ROOT",
	"OMP_DOWNLOAD_ROOT",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
] as const;

/** The download paths `OMP_DOWNLOAD_ROOT` moves, as `root` lays them out. */
function downloadsUnder(root: string) {
	return {
		puppeteer: path.join(root, "puppeteer"),
		natives: path.join(root, "natives"),
		grammars: path.join(root, "natives", "grammars"),
		fastembed: path.join(root, "cache", "fastembed"),
		fastembedRuntime: path.join(root, "cache", "fastembed-runtime"),
		tinyModels: path.join(root, "agent", "cache", "tiny-models"),
	};
}

function downloads() {
	return {
		puppeteer: dirs.getPuppeteerDir(),
		natives: dirs.getNativesDir(),
		grammars: dirs.getNativeGrammarsDir(),
		fastembed: dirs.getFastembedCacheDir(),
		fastembedRuntime: dirs.getFastembedRuntimeDir(),
		tinyModels: dirs.getTinyModelsCacheDir(),
	};
}

describe("config and download root overrides", () => {
	let tempRoot = "";
	let home = "";
	let originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

	beforeEach(async () => {
		originalEnv = {};
		for (const key of ENV_KEYS) {
			originalEnv[key] = process.env[key];
			delete process.env[key];
		}
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-utils-config-root-"));
		home = path.join(tempRoot, "home");
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		dirs.__resetDirsFromEnvForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) {
			const value = originalEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		dirs.__resetDirsFromEnvForTests();
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it("moves the config root, its profiles, the default agent dir and all state, ignoring PI_CONFIG_DIR", () => {
		const root = path.join(tempRoot, "config");
		process.env.OMP_CONFIG_ROOT = root;
		process.env.PI_CONFIG_DIR = ".ignored";
		dirs.__resetDirsFromEnvForTests();

		expect({
			base: dirs.getBaseConfigRoot(),
			configRoot: dirs.getConfigRootDir(),
			agent: dirs.getAgentDir(),
			sessions: dirs.getSessionsDir(),
			stats: dirs.getStatsDbPath(),
			reports: dirs.getReportsDir(),
			daemon: dirs.getDaemonDir(),
			legacyPiCache: dirs.getLegacyPiExtensionCacheDbPath(),
			browserState: dirs.getBrowserStateDir(),
		}).toEqual({
			base: root,
			configRoot: root,
			agent: path.join(root, "agent"),
			sessions: path.join(root, "agent", "sessions"),
			stats: path.join(root, "stats.db"),
			reports: path.join(root, "reports"),
			daemon: path.join(root, "run", "daemon"),
			legacyPiCache: path.join(root, "cache", "legacy-pi-extension-cache.db"),
			browserState: path.join(root, "browser-state"),
		});
		// Without a download root, the downloads are the config root's too.
		expect(downloads()).toEqual(downloadsUnder(root));

		dirs.setProfile("work");
		expect(dirs.getConfigRootDir()).toBe(path.join(root, "profiles", "work"));
		expect(dirs.getAgentDir()).toBe(path.join(root, "profiles", "work", "agent"));
		dirs.setProfile(undefined);
		expect(dirs.getAgentDir()).toBe(path.join(root, "agent"));
	});

	it("keeps PI_CODING_AGENT_DIR as the agent directory under a relocated config root", () => {
		const root = path.join(tempRoot, "config");
		const agent = path.join(tempRoot, "custom-agent");
		process.env.OMP_CONFIG_ROOT = root;
		process.env.PI_CODING_AGENT_DIR = agent;
		dirs.__resetDirsFromEnvForTests();

		expect(dirs.getConfigRootDir()).toBe(root);
		expect(dirs.getAgentDir()).toBe(agent);
		expect(dirs.getSessionsDir()).toBe(path.join(agent, "sessions"));
		expect(dirs.getStatsDbPath()).toBe(path.join(root, "stats.db"));
	});

	it("uses ~/<PI_CONFIG_DIR> while both variables are unset", () => {
		expect(dirs.getConfigRootOverride()).toBeUndefined();
		const omp = path.join(home, ".omp");
		expect(dirs.getBaseConfigRoot()).toBe(omp);
		expect(dirs.getAgentDir()).toBe(path.join(omp, "agent"));
		expect(dirs.getBrowserStateDir()).toBe(path.join(omp, "browser-state"));
		expect(downloads()).toEqual(downloadsUnder(omp));

		process.env.PI_CONFIG_DIR = ".alt";
		dirs.__resetDirsFromEnvForTests();
		expect(dirs.getBaseConfigRoot()).toBe(path.join(home, ".alt"));
		expect(dirs.getAgentDir()).toBe(path.join(home, ".alt", "agent"));
	});

	it("expands a home-relative root and ignores a relative or empty one", () => {
		process.env.OMP_CONFIG_ROOT = "~/isolated";
		expect(dirs.getConfigRootOverride()).toBe(path.join(home, "isolated"));
		expect(dirs.getBaseConfigRoot()).toBe(path.join(home, "isolated"));
		for (const ignored of ["", "  ", "relative/root"]) {
			process.env.OMP_CONFIG_ROOT = ignored;
			dirs.__resetDirsFromEnvForTests();
			expect({ ignored, override: dirs.getConfigRootOverride(), agent: dirs.getAgentDir() }).toEqual({
				ignored,
				override: undefined,
				agent: path.join(home, ".omp", "agent"),
			});
		}
		expect(dirs.getConfigRootOverride({ OMP_CONFIG_ROOT: path.join(tempRoot, "other") })).toBe(
			path.join(tempRoot, "other"),
		);
	});

	it("keeps the downloads in the download root while state moves with the config root", () => {
		const root = path.join(tempRoot, "config");
		const downloadRoot = path.join(tempRoot, "downloads");
		process.env.OMP_CONFIG_ROOT = root;
		process.env.OMP_DOWNLOAD_ROOT = downloadRoot;
		dirs.__resetDirsFromEnvForTests();

		expect(downloads()).toEqual(downloadsUnder(downloadRoot));
		// An agent dir passed explicitly keeps its own tiny models.
		const agent = path.join(tempRoot, "agent");
		expect(dirs.getTinyModelsCacheDir(agent)).toBe(path.join(agent, "cache", "tiny-models"));
		// State is not a download.
		expect(dirs.getStatsDbPath()).toBe(path.join(root, "stats.db"));
		expect(dirs.getAgentDir()).toBe(path.join(root, "agent"));
		expect(dirs.getLegacyPiExtensionCacheDbPath()).toBe(path.join(root, "cache", "legacy-pi-extension-cache.db"));
	});

	it("lets PI_NATIVES_DIR outrank the download root and ignores a relative download root", () => {
		const natives = path.join(tempRoot, "natives-override");
		process.env.OMP_DOWNLOAD_ROOT = path.join(tempRoot, "downloads");
		process.env.PI_NATIVES_DIR = natives;
		dirs.__resetDirsFromEnvForTests();
		expect(dirs.getNativesDir()).toBe(natives);

		delete process.env.PI_NATIVES_DIR;
		process.env.OMP_DOWNLOAD_ROOT = "relative/downloads";
		dirs.__resetDirsFromEnvForTests();
		expect(downloads()).toEqual(downloadsUnder(path.join(home, ".omp")));
	});
});
