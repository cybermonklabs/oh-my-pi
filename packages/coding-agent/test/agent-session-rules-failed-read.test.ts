/**
 * A rule in the system prompt stays there when one read of its source fails.
 *
 * Every prompt rebuild discovers the rules again. A rules folder, a rule file, `RULES.md` or a plugin registry
 * that is there but cannot be read (EACCES, EIO) used to read as empty, so one failed read took the rule out of
 * the prompt, with no warning, until a later read succeeded; a plugin list built from a failed registry read was
 * cached until the next `/reload-plugins`. A failed read now keeps what the last good read found and logs a
 * warning. A source that is gone (ENOENT) still removes its rules.
 *
 * The denial needs mode bits that the process cannot bypass: root and Windows cannot run those cases.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearPluginRootsAndCaches } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, removeWithRetries } from "@oh-my-pi/pi-utils";

const modeBitsUnavailable = process.platform === "win32" || process.getuid?.() === 0;

function buildLocalModel(): Model<Api> {
	return buildModel({
		id: "rules-failed-read-model",
		name: "Rules Failed Read Model",
		api: `rules-failed-read-${Bun.nanoseconds().toString(36)}`,
		provider: "managed-primary",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
}

function alwaysOnRule(marker: string): string {
	return `---\nalwaysApply: true\n---\n\n# ${marker}\n\nText.\n`;
}

describe("a failed read keeps the rules the last good read found", () => {
	let root = "";
	let home = "";
	let agentDir = "";
	let cwd = "";
	let originalHome: string | undefined;
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	const restoreModes: Array<{ target: string; mode: number }> = [];

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-rules-failed-read-")));
		home = path.join(root, "home");
		agentDir = path.join(home, ".omp", "agent");
		cwd = path.join(root, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		// Discovery reads `os.homedir()`: left alone it scans the real user's rules and plugin registries.
		originalHome = process.env.HOME;
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		clearPluginRootsAndCaches();
		clearFsCache();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		vi.restoreAllMocks();
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		clearPluginRootsAndCaches();
		clearFsCache();
		// A 000 entry blocks its own removal.
		for (const { target, mode } of restoreModes.splice(0)) await fs.chmod(target, mode).catch(() => {});
		await removeWithRetries(root);
	});

	async function deny(target: string): Promise<void> {
		restoreModes.push({ target, mode: (await fs.stat(target)).mode & 0o7777 });
		await fs.chmod(target, 0o000);
	}

	async function allow(target: string): Promise<void> {
		const index = restoreModes.findIndex(entry => entry.target === target);
		const [{ mode }] = restoreModes.splice(index, 1);
		await fs.chmod(target, mode);
	}

	async function startSession(): Promise<AgentSession> {
		authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		authStorage.keys.setRuntime("managed-primary", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		({ session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model: buildLocalModel(),
			disableExtensionDiscovery: true,
			skills: [],
			// Rules omitted: every rebuild discovers them from disk.
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		}));
		return session;
	}

	const prompt = (current: AgentSession) => current.systemPrompt.join("\n");

	/** Whether a logged warning names `target`. */
	function warnedAbout(warn: { mock: { calls: unknown[][] } }, target: string): boolean {
		return warn.mock.calls.some(call => JSON.stringify(call).includes(target));
	}

	/** What `/reload-plugins` does in RPC mode (`reloadPluginState`), then a prompt rebuild. */
	async function reloadPlugins(current: AgentSession): Promise<void> {
		clearPluginRootsAndCaches();
		await current.refreshSkillsAndCommands();
		await current.refreshBaseSystemPrompt();
	}

	/** A marketplace plugin with one always-on rule, listed in the OMP registry with `others`. */
	async function installPlugin(name: string, marker: string, others: string[] = []): Promise<string> {
		const pluginDir = path.join(home, "plugins", name);
		await fs.mkdir(path.join(pluginDir, "rules"), { recursive: true });
		await Bun.write(path.join(pluginDir, "rules", `${name}.md`), alwaysOnRule(marker));
		const registryPath = path.join(home, ".omp", "plugins", "installed_plugins.json");
		const plugins: Record<string, unknown> = {};
		for (const plugin of [...others, name]) {
			plugins[`${plugin}@market`] = [
				{ scope: "user", installPath: path.join(home, "plugins", plugin), version: "1.0.0" },
			];
		}
		await Bun.write(registryPath, JSON.stringify({ version: 2, plugins }));
		return registryPath;
	}

	it.skipIf(modeBitsUnavailable)(
		"keeps an always-on rule when its rules folder cannot be read during one rebuild, and logs a warning",
		async () => {
			const rulesDir = path.join(agentDir, "rules");
			await fs.mkdir(rulesDir);
			await Bun.write(path.join(rulesDir, "zz.md"), alwaysOnRule("ZZ always-on rule"));
			const current = await startSession();
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("ZZ always-on rule");

			// Control: a rebuild that reads the folder keeps the rule.
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("ZZ always-on rule");

			const warn = vi.spyOn(logger, "warn");
			await deny(rulesDir);
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("ZZ always-on rule");
			expect(warnedAbout(warn, rulesDir)).toBe(true);

			await allow(rulesDir);
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("ZZ always-on rule");
		},
	);

	it.skipIf(modeBitsUnavailable)(
		"keeps an always-on rule when its file cannot be read after the session context resets, and logs a warning",
		async () => {
			const rulesDir = path.join(agentDir, "rules");
			const ruleFile = path.join(rulesDir, "zz.md");
			await fs.mkdir(rulesDir);
			await Bun.write(ruleFile, alwaysOnRule("ZZ always-on rule"));
			const current = await startSession();
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("ZZ always-on rule");

			const warn = vi.spyOn(logger, "warn");
			await deny(ruleFile);
			// A reset clears the file cache, so the rebuild after it reads the rule file again.
			expect(await current.resetSessionContext()).toBeTruthy();
			expect(prompt(current)).toContain("ZZ always-on rule");
			expect(warnedAbout(warn, ruleFile)).toBe(true);
		},
	);

	it.skipIf(modeBitsUnavailable)(
		"keeps the RULES.md rule when RULES.md cannot be read after the session context resets, and logs a warning",
		async () => {
			const rulesMd = path.join(agentDir, "RULES.md");
			await Bun.write(rulesMd, "STICKY RULES BODY\n");
			const current = await startSession();
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("STICKY RULES BODY");

			const warn = vi.spyOn(logger, "warn");
			await deny(rulesMd);
			expect(await current.resetSessionContext()).toBeTruthy();
			expect(prompt(current)).toContain("STICKY RULES BODY");
			expect(warnedAbout(warn, rulesMd)).toBe(true);
		},
	);

	it("drops the rule when its rules folder is gone, without keeping an earlier read", async () => {
		const rulesDir = path.join(agentDir, "rules");
		await fs.mkdir(rulesDir);
		await Bun.write(path.join(rulesDir, "zz.md"), alwaysOnRule("ZZ always-on rule"));
		const current = await startSession();
		await current.refreshBaseSystemPrompt();
		expect(prompt(current)).toContain("ZZ always-on rule");

		await fs.rm(rulesDir, { recursive: true });
		await current.refreshBaseSystemPrompt();
		expect(prompt(current)).not.toContain("ZZ always-on rule");

		// Made again empty, the folder lists no rule: nothing from before it was removed comes back.
		await fs.mkdir(rulesDir);
		await current.refreshBaseSystemPrompt();
		expect(prompt(current)).not.toContain("ZZ always-on rule");
	});

	it("logs the name of an always-on rule that leaves the prompt at a rebuild", async () => {
		const rulesDir = path.join(agentDir, "rules");
		await fs.mkdir(rulesDir);
		await Bun.write(path.join(rulesDir, "zz.md"), alwaysOnRule("ZZ always-on rule"));
		await Bun.write(path.join(rulesDir, "yy.md"), alwaysOnRule("YY always-on rule"));
		const current = await startSession();
		await current.refreshBaseSystemPrompt();

		const warn = vi.spyOn(logger, "warn");
		await fs.rm(path.join(rulesDir, "zz.md"));
		await current.refreshBaseSystemPrompt();
		expect(prompt(current)).not.toContain("ZZ always-on rule");
		const left = warn.mock.calls.filter(call => JSON.stringify(call).includes('"zz"'));
		expect(left).toHaveLength(1);
		expect(JSON.stringify(left[0])).not.toContain('"yy"');

		// A rebuild that drops nothing logs nothing about rules leaving.
		warn.mockClear();
		await current.refreshBaseSystemPrompt();
		expect(warn.mock.calls.filter(call => JSON.stringify(call).includes('"yy"'))).toHaveLength(0);
	});

	it.skipIf(modeBitsUnavailable)(
		"keeps a plugin's rule when the plugin registry cannot be read at /reload-plugins, and reads the registry again at the next rebuild",
		async () => {
			const registryPath = await installPlugin("alpha", "ALPHA plugin rule");
			const current = await startSession();
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("ALPHA plugin rule");

			// Control: a reload that reads the registry keeps the plugin's rule.
			await reloadPlugins(current);
			expect(prompt(current)).toContain("ALPHA plugin rule");

			const warn = vi.spyOn(logger, "warn");
			await deny(registryPath);
			await reloadPlugins(current);
			expect(prompt(current)).toContain("ALPHA plugin rule");
			expect(warnedAbout(warn, registryPath)).toBe(true);

			// Readable again, and now listing a second plugin: the plugin list from the failed read was not
			// cached, so the next rebuild reads the registry without waiting for another reload.
			await allow(registryPath);
			await installPlugin("beta", "BETA plugin rule", ["alpha"]);
			await current.refreshBaseSystemPrompt();
			expect(prompt(current)).toContain("ALPHA plugin rule");
			expect(prompt(current)).toContain("BETA plugin rule");
		},
	);

	it("drops a plugin's rule when the plugin registry is gone at /reload-plugins", async () => {
		const registryPath = await installPlugin("alpha", "ALPHA plugin rule");
		const current = await startSession();
		await current.refreshBaseSystemPrompt();
		expect(prompt(current)).toContain("ALPHA plugin rule");

		await fs.rm(registryPath);
		await reloadPlugins(current);
		expect(prompt(current)).not.toContain("ALPHA plugin rule");
	});
});
