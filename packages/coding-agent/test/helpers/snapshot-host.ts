import { vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgDisasmBackend } from "@oh-my-pi/pi-coding-agent/disasm/active";
import { locateIdaInstall } from "@oh-my-pi/pi-coding-agent/ida/install";
import { hasObsidian, VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import * as taskSettings from "@oh-my-pi/pi-coding-agent/task/settings";
import * as activeRepoContext from "@oh-my-pi/pi-coding-agent/utils/active-repo-context";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import * as xaiSearch from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { restoreEnvValue } from "./settings-test-state";

/**
 * The host facts the control requests render, at the values of the recording host:
 * `<workstation>` in the system prompt (`getEnvironmentInfo()`: platform, kernel release, architecture, and the
 * cgroup memory and CPU limits it compares with `os.totalmem()` and `os.availableParallelism()`).
 */
const SNAPSHOT_HOST = {
	platform: "linux",
	arch: "x64",
	release: "6.8.0",
	totalmem: 64 * 1024 ** 3,
	cpus: 16,
	shell: "/bin/bash",
} as const;

/**
 * Unset on the recording host. `buildSystemPrompt()` reads the first two, the `bash` description the others (its
 * builtin list from the child shell's environment, and its `pty` wording).
 */
const UNSET_ENV = ["NULL_PROMPT", "PI_INTENT_PROMPT", "PI_DISABLE_UUTILS_BUILTINS", "PI_NO_PTY"] as const;
/**
 * The variables the pin replaces: the home and config root (an empty home of the pin's own) and the user's shell.
 * `__saveDirsForTests()` restores the agent directory, the profiles and their variables, which `setAgentDir()`
 * replaces.
 */
const REPLACED_ENV = ["HOME", "OMP_CONFIG_ROOT", "SHELL"] as const;
/** Taken before any pin, so neither the record nor an unpinned lookup reads a pinned answer. */
const realWhich = piUtils.$which;
const realXSearchAvailable = xaiSearch.xSearchAvailable;
const realHasNativeJudge = judgment.hasNativeJudge;
const realDisasmBackend = cfgDisasmBackend.get.bind(cfgDisasmBackend);
const realReadCgroupLimits = piUtils.readCgroupLimits;
const realResolveActiveRepoContextSync = activeRepoContext.resolveActiveRepoContextSync;
let hostFactsRecorded = false;

/**
 * Writes this process's real host facts to stderr, once, before its first pins: whether `gh`, `glab`, `ssh`,
 * `obsidian` and `ovnfs` are on PATH, whether vault:// would be advertised, whether a local IDA install is found and
 * which disassembler backend would serve binary views, whether `web_search` would advertise X search and a native
 * judge would enable `find` (credentials in the environment), whether the home holds `.omp/agent/agents`, `.agent` or
 * `.agents`, whether the temporary directory is inside a repository, the user's shell, the cgroup limits, memory and
 * CPU count, and the platform, architecture and kernel. A run's log then shows how its host differs from the
 * recording host. No path, credential or setting is printed.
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
		disassembler: realDisasmBackend(Settings.isolated()) ?? "none",
		xsearch,
		nativeJudge,
		homeAgentDirs: [".omp/agent/agents", ".agent", ".agents"].some(dir => fs.existsSync(path.join(home, dir))),
		tmpInRepository: realResolveActiveRepoContextSync(registryDir.path()) !== null,
		shell: path.basename(process.env.SHELL ?? ""),
		cgroup: realReadCgroupLimits(),
		totalmem: os.totalmem(),
		cpus: os.availableParallelism(),
		platform: os.platform(),
		processPlatform: process.platform,
		arch: os.arch(),
		release: os.release(),
	};
	process.stderr.write(`snapshot-host: real host facts before pins ${JSON.stringify(facts)}\n`);
}

/**
 * Fixes every host fact that the append-only control requests render to the values of the host that recorded their
 * snapshots ({@link SNAPSHOT_HOST}):
 * - `<workstation>` in `getEnvironmentInfo()`: `os.platform()`, `os.release()`, `os.arch()`, and no cgroup limit
 *   below `os.totalmem()` and `os.availableParallelism()` (`readCgroupLimits()` finds none);
 * - the internal URL list of `buildSystemPrompt()`: `ssh://` present (`$which("ssh")` answers for ssh alone; every
 *   other lookup reaches the real PATH), and no `issue://` (`github.available()`, which also gates the `github`
 *   tool), `mr://` (`gitlab.available()`) or `vault://` line (`VaultProtocolHandler.promptDoc()`);
 * - no active-repository line: the session's temporary working directory is not inside a repository
 *   (`resolveActiveRepoContext()`);
 * - no ovnfs separate-checkout guidance (`ovnfsCommand()`), and binary views served by Ghidra (`cfgDisasmBackend`:
 *   auto picks Ghidra on linux x64 without a local IDA install), so the `read` sources topic lists the analysis
 *   selectors and eval offers its `dsm` namespace;
 * - no X search operators in the `web_search` description (`xSearchAvailable()`, true where xAI credentials are in
 *   the environment); the description keeps the value of its first read in a process;
 * - no `find` tool or `find` wording in the `bash`, `glob` and `grep` descriptions, and no judge requests
 *   (`hasNativeJudge()`, true where a native judge provider's credentials are in the environment);
 * - `process.platform` linux for the `bash` description; `NULL_PROMPT`, `PI_INTENT_PROMPT`,
 *   `PI_DISABLE_UUTILS_BUILTINS` and `PI_NO_PTY` unset, and `SHELL` bash, with the child shell's environment and
 *   shell captured again from them (`procmgr.refreshShellConfigCache()`), which the `bash` description reads;
 * - an empty home of the pin's own: `HOME` (which the restart subprocess is spawned with), `os.homedir()` (user
 *   agents, `~/.agent`, `~/.agents` and the other home discovery) and Oh My Pi's config root and agent directory
 *   under it, so no file of the host's home reaches a prompt.
 * The test and its restart subprocess both call this, so each process builds requests from the same facts; each also
 * records its real facts once ({@link recordHostFacts}).
 * Call the returned function in a `finally` to restore the real host.
 */
export function pinSnapshotHost(): () => void {
	recordHostFacts();
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	if (!platform) throw new Error("process.platform descriptor is unavailable");
	const env = UNSET_ENV.map(key => [key, process.env[key]] as const);
	const replacedEnv = REPLACED_ENV.map(key => [key, process.env[key]] as const);
	const restoreDirs = piUtils.__saveDirsForTests();
	const home = piUtils.TempDir.createSync("@snapshot-host-home-");
	fs.mkdirSync(home.join(".omp", "agent"), { recursive: true });
	const spies: Array<{ mockRestore(): void }> = [
		vi.spyOn(os, "platform").mockReturnValue(SNAPSHOT_HOST.platform),
		vi.spyOn(os, "arch").mockReturnValue(SNAPSHOT_HOST.arch),
		vi.spyOn(os, "release").mockReturnValue(SNAPSHOT_HOST.release),
		vi.spyOn(os, "totalmem").mockReturnValue(SNAPSHOT_HOST.totalmem),
		vi.spyOn(os, "availableParallelism").mockReturnValue(SNAPSHOT_HOST.cpus),
		vi.spyOn(piUtils, "readCgroupLimits").mockReturnValue({}),
		// `ssh` is found, as on the recording host; every other command is looked up on the real PATH.
		vi
			.spyOn(piUtils, "$which")
			.mockImplementation((command, options) => (command === "ssh" ? "/usr/bin/ssh" : realWhich(command, options))),
		vi.spyOn(github, "available").mockReturnValue(false),
		vi.spyOn(gitlab, "available").mockReturnValue(false),
		vi.spyOn(VaultProtocolHandler.prototype, "promptDoc").mockReturnValue(undefined),
		vi.spyOn(activeRepoContext, "resolveActiveRepoContext").mockResolvedValue(null),
		vi.spyOn(activeRepoContext, "resolveActiveRepoContextSync").mockReturnValue(null),
		vi.spyOn(taskSettings, "ovnfsCommand").mockReturnValue(undefined),
		vi.spyOn(cfgDisasmBackend, "get").mockReturnValue("ghidra"),
		vi.spyOn(xaiSearch, "xSearchAvailable").mockReturnValue(false),
		vi.spyOn(judgment, "hasNativeJudge").mockReturnValue(false),
		vi.spyOn(os, "homedir").mockReturnValue(home.path()),
	];
	Object.defineProperty(process, "platform", { ...platform, value: SNAPSHOT_HOST.platform });
	for (const [key] of env) restoreEnvValue(key, undefined);
	restoreEnvValue("HOME", home.path());
	restoreEnvValue("SHELL", SNAPSHOT_HOST.shell);
	// The config root first: the agent directory's resolver reads it when `setAgentDir()` builds it.
	restoreEnvValue("OMP_CONFIG_ROOT", home.join(".omp"));
	piUtils.setAgentDir(home.join(".omp", "agent"));
	piUtils.procmgr.refreshShellConfigCache();
	return () => {
		for (const [key, value] of env) restoreEnvValue(key, value);
		for (const [key, value] of replacedEnv) restoreEnvValue(key, value);
		Object.defineProperty(process, "platform", platform);
		for (const spy of spies) spy.mockRestore();
		// The agent directory and profile state from before `setAgentDir()`, not one derived again from the env.
		restoreDirs();
		piUtils.procmgr.refreshShellConfigCache();
		home.removeSync();
	};
}
