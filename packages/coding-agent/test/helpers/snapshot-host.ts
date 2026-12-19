import { vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgIdaAvailable, locateIdaInstall } from "@oh-my-pi/pi-coding-agent/ida/install";
import { hasObsidian, VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import * as taskSettings from "@oh-my-pi/pi-coding-agent/task/settings";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import * as xaiSearch from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { restoreEnvValue } from "./settings-test-state";

/** Unset on the recording workstation. `buildSystemPrompt()` reads the first two, `BashTool.description` the third. */
const UNSET_ENV = ["NULL_PROMPT", "PI_INTENT_PROMPT", "PI_DISABLE_UUTILS_BUILTINS"] as const;
/** The home and Oh My Pi directory variables the pin's empty home replaces (`setAgentDir()` deletes the profiles). */
const HOME_ENV = ["HOME", "OMP_CONFIG_ROOT", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
/** Taken before any pin, so neither the record nor an unpinned lookup reads a pinned answer. */
const realWhich = piUtils.$which;
const realXSearchAvailable = xaiSearch.xSearchAvailable;
const realHasNativeJudge = judgment.hasNativeJudge;
let hostFactsRecorded = false;

/**
 * Writes this process's real host facts to stderr, once, before its first pins: whether `gh`, `glab`,
 * `ssh`, `obsidian` and `ovnfs` are on PATH, whether vault:// would be advertised, whether a local IDA
 * install is found, whether `web_search` would advertise X search and a native judge would enable `find`
 * (credentials in the environment), whether the home holds `.omp/agent/agents`, `.agent` or `.agents`,
 * and the platform, architecture and kernel. A run's log then shows how its host differs from the
 * recording workstation. No path, credential or setting is printed.
 */
function recordHostFacts(): void {
	if (hostFactsRecorded) return;
	hostFactsRecorded = true;
	// A registry as the test builds one: an in-memory auth store over the environment, a fresh models.yml path.
	using registryDir = piUtils.TempDir.createSync("@snapshot-host-facts-");
	const authStorage = createInMemoryAuthStorage();
	let xsearch: boolean;
	let nativeJudge: boolean;
	try {
		const registry = new ModelRegistry(authStorage, registryDir.join("models.yml"));
		xsearch = realXSearchAvailable(registry);
		nativeJudge = realHasNativeJudge(Settings.isolated(), registry);
	} finally {
		authStorage.close();
	}
	const home = os.homedir();
	const facts = {
		pid: process.pid,
		gh: github.available(),
		glab: gitlab.available(),
		ssh: realWhich("ssh") !== null,
		obsidian: realWhich("obsidian") !== null,
		vault: hasObsidian(),
		ovnfs: realWhich("ovnfs") !== null,
		ida: locateIdaInstall(undefined) !== undefined,
		xsearch,
		nativeJudge,
		homeAgentDirs: [".omp/agent/agents", ".agent", ".agents"].some(dir => fs.existsSync(path.join(home, dir))),
		platform: os.platform(),
		processPlatform: process.platform,
		arch: os.arch(),
		release: os.release(),
	};
	process.stderr.write(`snapshot-host: real host facts before pins ${JSON.stringify(facts)}\n`);
}

/**
 * Fixes every host fact that the append-only control requests render to the values of the
 * workstation that recorded their snapshots:
 * - `<workstation>` in `getEnvironmentInfo()`: `os.platform()` linux, `os.arch()` x64, `os.release()`
 *   4.19.0-gvisor;
 * - the internal URL list of `buildSystemPrompt()`: `ssh://` present (`$which("ssh")` answers for ssh
 *   alone; every other lookup reaches the real PATH), and no `issue://` (`github.available()`, which also
 *   gates the `github` tool), `mr://` (`gitlab.available()`) or `vault://` line
 *   (`VaultProtocolHandler.promptDoc()`);
 * - no ovnfs separate-checkout guidance (`ovnfsCommand()`) and no IDA binary views in the `read`
 *   description or `ida` tool (`cfgIdaAvailable`);
 * - no X search operators in the `web_search` description (`xSearchAvailable()`, true where xAI
 *   credentials are in the environment); the description keeps the value of its first read in a process;
 * - no `find` tool or `find` wording in the `bash`, `glob` and `grep` descriptions, and no judge
 *   requests (`hasNativeJudge()`, true where a native judge provider's credentials are in the environment);
 * - `process.platform` linux for the `bash` description, and `NULL_PROMPT`, `PI_INTENT_PROMPT` and
 *   `PI_DISABLE_UUTILS_BUILTINS` unset;
 * - an empty home of the pin's own: `HOME` (which the restart subprocess is spawned with), `os.homedir()`
 *   (user agents, `~/.agent`, `~/.agents` and the other home discovery) and Oh My Pi's config root and
 *   agent directory under it, so no file of the host's home reaches a prompt.
 * The inventory test and its restart subprocess both call this, so each process builds requests from
 * the same facts; each also records its real facts once ({@link recordHostFacts}).
 * Call the returned function in a `finally` to restore the real host.
 */
export function pinSnapshotHost(): () => void {
	recordHostFacts();
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	if (!platform) throw new Error("process.platform descriptor is unavailable");
	const env = UNSET_ENV.map(key => [key, process.env[key]] as const);
	const homeEnv = HOME_ENV.map(key => [key, process.env[key]] as const);
	const home = piUtils.TempDir.createSync("@snapshot-host-home-");
	fs.mkdirSync(home.join(".omp", "agent"), { recursive: true });
	const spies: Array<{ mockRestore(): void }> = [
		vi.spyOn(os, "platform").mockReturnValue("linux"),
		vi.spyOn(os, "arch").mockReturnValue("x64"),
		vi.spyOn(os, "release").mockReturnValue("4.19.0-gvisor"),
		// `ssh` is found, as on the recording workstation; every other command is looked up on the real PATH.
		vi
			.spyOn(piUtils, "$which")
			.mockImplementation((command, options) => (command === "ssh" ? "/usr/bin/ssh" : realWhich(command, options))),
		vi.spyOn(github, "available").mockReturnValue(false),
		vi.spyOn(gitlab, "available").mockReturnValue(false),
		vi.spyOn(VaultProtocolHandler.prototype, "promptDoc").mockReturnValue(undefined),
		vi.spyOn(taskSettings, "ovnfsCommand").mockReturnValue(undefined),
		vi.spyOn(cfgIdaAvailable, "get").mockReturnValue(false),
		vi.spyOn(xaiSearch, "xSearchAvailable").mockReturnValue(false),
		vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(false),
		vi.spyOn(os, "homedir").mockReturnValue(home.path()),
	];
	Object.defineProperty(process, "platform", { ...platform, value: "linux" });
	for (const [key] of env) restoreEnvValue(key, undefined);
	restoreEnvValue("HOME", home.path());
	// The config root first: the agent directory's resolver reads it when `setAgentDir()` builds it.
	restoreEnvValue("OMP_CONFIG_ROOT", home.join(".omp"));
	piUtils.setAgentDir(home.join(".omp", "agent"));
	return () => {
		for (const [key, value] of env) restoreEnvValue(key, value);
		for (const [key, value] of homeEnv) restoreEnvValue(key, value);
		Object.defineProperty(process, "platform", platform);
		for (const spy of spies) spy.mockRestore();
		// After `os.homedir()` is the host's again: a config root without OMP_CONFIG_ROOT resolves under it.
		piUtils.__resetDirsFromEnvForTests();
		home.removeSync();
	};
}
