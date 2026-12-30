import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Rule, resetActiveRulesForTests, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	getActiveSkills,
	resetActiveSkillsForTests,
	type Skill,
	setActiveSkills,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	LocalProtocolHandler,
	type LocalProtocolOptions,
} from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import * as mcp from "@oh-my-pi/pi-coding-agent/mcp";
import { MCPManager, type MCPManagerApi } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

function skill(name: string): Skill {
	return {
		name,
		description: `${name} skill`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: "test",
	};
}

function rule(name: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `# ${name}`,
		description: `${name} rule`,
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

/** A local:// mapping whose session id is `name`, so a case reads which mapping a caller resolves. */
function localOptions(name: string): LocalProtocolOptions {
	return { getArtifactsDir: () => `/artifacts/${name}`, getSessionId: () => name };
}

/** The name each MCP manager a case made was made for, so a case reads which manager a caller reaches. */
const mcpNames = new WeakMap<MCPManager, string>();
function mcpManager(name: string): MCPManager {
	// No discovery and no connections: `createAgentSession` takes a manager it is given as it is.
	const manager = new MCPManager(`/mcp/${name}`);
	mcpNames.set(manager, name);
	return manager;
}

/**
 * What a caller that names no session reads: `skill://` and `rule://` completions, the `local://` mapping, and the
 * MCP manager a revived subagent, a vibe worker or `mcp://` reaches for.
 */
async function unscoped() {
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
		local: LocalProtocolHandler.resolveOptions()?.getSessionId?.() ?? null,
		mcp: nameOf(MCPManager.instance()),
	};
}

/** The name a case gave `manager`, or null for none. */
function nameOf(manager: MCPManagerApi | undefined): string | null {
	return manager ? (mcpNames.get(manager as MCPManager) ?? "unnamed") : null;
}

// The skill:// and rule:// fallbacks, the local:// override and the process MCP manager are process-wide: a caller
// that names no session (the TUI's `skill://` completion, a worker thread's rules, a TUI hyperlink, a revived
// subagent's MCP tools) reads them. Only a top-level session that binds process state and holds its agent id
// publishes them, and it hands them back when it ends.
describe("process-wide snapshots a top-level session publishes", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const before = { skills: ["before"], rules: ["before"], local: "before", mcp: "before" };

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		setActiveSkills([skill("before")]);
		setActiveRules([rule("before")]);
		LocalProtocolHandler.setOverride(localOptions("before"));
		MCPManager.setInstance(mcpManager("before"));
	});

	afterEach(async () => {
		for (const session of live.splice(0)) await session.dispose();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		vi.restoreAllMocks();
		resetActiveSkillsForTests();
		resetActiveRulesForTests();
		LocalProtocolHandler.resetOverrideForTests();
		MCPManager.resetForTests();
		for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
	});

	function open(name: string, options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		return createAgentSession({
			cwd,
			agentDir: path.join(tempDir, "agent"),
			modelRegistry,
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(cwd),
			disableExtensionDiscovery: true,
			skills: [skill(`${name}-skill`)],
			rules: [rule(`${name}-rule`)],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames: [],
			enableMCP: false,
			enableLsp: false,
			agentId: name,
			agentDisplayName: name,
			...options,
		}).then(({ session }) => {
			live.push(session);
			return session;
		});
	}

	async function end(session: AgentSession): Promise<void> {
		live.splice(live.indexOf(session), 1);
		await session.dispose();
	}

	it("leaves the live session's skill://, rule://, local:// and MCP manager in place when a later startup fails after taking its id", async () => {
		// If this regresses, a startup that loses its agent id after registering it (another generation replaced it)
		// leaves its own skills, rules, local:// mapping and MCP manager behind, and every caller that names no
		// session reads a session that never started: a revived subagent and a vibe worker take their MCP tools from
		// a manager whose session was never attached and whose servers nobody keeps connected.
		const host = await open("host", {
			localProtocolOptions: localOptions("host"),
			mcpManager: mcpManager("host"),
			enableMCP: true,
		});
		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"], local: "host", mcp: "host" });

		const registry = new AgentRegistry();
		spyOn(registry, "attachSession").mockReturnValue(false);
		await expect(
			open("late", {
				agentRegistry: registry,
				localProtocolOptions: localOptions("late"),
				mcpManager: mcpManager("late"),
				enableMCP: true,
			}),
		).rejects.toThrow('Agent "late" was replaced during session initialization.');

		expect(getActiveSkills()).toBe(host.skills);
		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"], local: "host", mcp: "host" });
	});

	it("leaves local:// and the MCP manager on the live ones when a startup is refused its id", async () => {
		// If this regresses, a startup refused its id (a revival whose parked generation was replaced) still installs
		// its local:// mapping and its MCP manager before the refusal, and they stay the process's after it failed.
		const registry = new AgentRegistry();
		const stale = registry.register({
			id: "revived",
			displayName: "revived",
			kind: "main",
			session: null,
			status: "parked",
		});
		registry.register({ id: "revived", displayName: "revived", kind: "main", session: null, status: "parked" });

		await expect(
			open("revived", {
				agentRegistry: registry,
				expectedAgentRef: stale,
				localProtocolOptions: localOptions("revived"),
				mcpManager: mcpManager("revived"),
				enableMCP: true,
			}),
		).rejects.toThrow('Agent "revived" is already owned by another session generation.');

		expect(await unscoped()).toEqual(before);
	});

	it("keeps skill:// and rule:// on the host's lists while a helper session that binds no process state runs", async () => {
		// If this regresses, a helper a host session starts for itself (a `/security` scan, the agents hub's agent
		// generator) replaces the host's skill:// and rule:// lists with its own: the TUI's `skill://` completion
		// offers none of the person's skills, and `rule://` without a session reads the helper's rules.
		const host = await open("host");
		// The agents hub's generator brings a fixed empty skill list; a `/security` scan discovers its own.
		const generator = await open("generator", { bindProcessState: false, skills: [] });
		const scan = await open("scan", { bindProcessState: false, skills: undefined });
		expect(getActiveSkills()).toBe(host.skills);
		expect(await unscoped()).toEqual({
			skills: ["host-skill"],
			rules: ["host-rule"],
			local: "before",
			mcp: "before",
		});

		// A rebuild of a helper's prompt rediscovers its rules, and a skill reload its skills; they stay its own.
		await scan.forceHeadFold();
		await scan.refreshSkills();
		expect(getActiveSkills()).toBe(host.skills);
		expect(await unscoped()).toEqual({
			skills: ["host-skill"],
			rules: ["host-rule"],
			local: "before",
			mcp: "before",
		});

		await end(generator);
		await end(scan);
		expect(await unscoped()).toEqual({
			skills: ["host-skill"],
			rules: ["host-rule"],
			local: "before",
			mcp: "before",
		});
	});

	it("hands skill://, rule://, local:// and the MCP manager back to the earlier session when the newer one ends", async () => {
		// If this regresses, a multi-session host (ACP, an SDK embedder) that closes its newest session keeps serving
		// that ended session's skills, rules, local:// mapping and its disconnected MCP manager to every caller that
		// names no session; or an older session's prompt rebuild takes them over while a newer session holds them.
		const first = await open("first", {
			localProtocolOptions: localOptions("first"),
			mcpManager: mcpManager("first"),
			enableMCP: true,
		});
		const second = await open("second", {
			localProtocolOptions: localOptions("second"),
			mcpManager: mcpManager("second"),
			enableMCP: true,
		});
		expect(getActiveSkills()).toBe(second.skills);
		const fromSecond = { skills: ["second-skill"], rules: ["second-rule"], local: "second", mcp: "second" };
		expect(await unscoped()).toEqual(fromSecond);

		await first.forceHeadFold();
		expect(await unscoped()).toEqual(fromSecond);

		await end(second);
		expect(getActiveSkills()).toBe(first.skills);
		expect(await unscoped()).toEqual({
			skills: ["first-skill"],
			rules: ["first-rule"],
			local: "first",
			mcp: "first",
		});

		await end(first);
		expect(await unscoped()).toEqual(before);
	});

	// Todo until a session's skill rediscovery (`SessionTools`) publishes its list through the session's hold
	// instead of `setActiveSkills`: an older session's rediscovery still takes `skill://` from a newer one.
	it.todo("keeps skill:// on the newest session's list when an older session rediscovers its skills", async () => {
		// If this regresses, an older session's skill reload (`/reload-plugins`, a settings change) puts its own list
		// back as the process's while a newer session is the one callers that name no session should read.
		const first = await open("first", { skills: undefined });
		const second = await open("second");
		await first.refreshSkills();
		expect(getActiveSkills()).toBe(second.skills);
		expect(await unscoped()).toEqual({
			skills: ["second-skill"],
			rules: ["second-rule"],
			local: "before",
			mcp: "before",
		});

		await end(second);
		expect(getActiveSkills()).toBe(first.skills);
	});

	it("leaves an earlier session's local:// mapping and MCP manager to a top-level session that brings neither", async () => {
		const first = await open("first", {
			localProtocolOptions: localOptions("first"),
			mcpManager: mcpManager("first"),
			enableMCP: true,
		});
		const second = await open("second");
		expect(await unscoped()).toEqual({
			skills: ["second-skill"],
			rules: ["second-rule"],
			local: "first",
			mcp: "first",
		});

		await end(first);
		expect(await unscoped()).toEqual({
			skills: ["second-skill"],
			rules: ["second-rule"],
			local: "before",
			mcp: "before",
		});
		await end(second);
		expect(await unscoped()).toEqual(before);
	});

	it("hands the MCP manager back before the ending session's teardown disconnects it", async () => {
		// If this regresses, between an ending session's MCP disconnect and the end of its dispose, `mcp://` without a
		// session, a revived subagent and a vibe worker reach the ending session's disconnected manager.
		await open("first", { mcpManager: mcpManager("first"), enableMCP: true });
		// The second session discovers its manager, so it owns it and its teardown disconnects it.
		const owned = mcpManager("second");
		spyOn(mcp, "discoverAndLoadMCPTools").mockResolvedValue({
			manager: owned,
			tools: [],
			errors: [],
			connectedServers: [],
			exaApiKeys: [],
		});
		const second = await open("second", { enableMCP: true });
		expect((await unscoped()).mcp).toBe("second");
		const seenAtDisconnect: (string | null)[] = [];
		spyOn(owned, "disconnectAll").mockImplementation(async () => {
			seenAtDisconnect.push(nameOf(MCPManager.instance()));
		});
		await end(second);
		expect(seenAtDisconnect).toEqual(["first"]);
	});

	it("keeps a host's deferred MCP manager apart from the live session's, and serves it once the session ends", async () => {
		// If this regresses, a host's deferred MCP load (`omp read`) that settles while a session runs replaces that
		// session's manager for callers that name no session, or once the session ends they reach none at all.
		MCPManager.resetForTests();
		const hostLoad = Promise.withResolvers<MCPManager>();
		MCPManager.setDeferredInstance(() => hostLoad.promise);
		const loading = MCPManager.load();
		const session = await open("session", { mcpManager: mcpManager("session"), enableMCP: true });
		hostLoad.resolve(mcpManager("host"));
		await loading;
		expect((await unscoped()).mcp).toBe("session");

		await end(session);
		expect((await unscoped()).mcp).toBe("host");
		expect(nameOf(await MCPManager.load())).toBe("host");
	});

	it("hands an extension factory its own session's MCP manager while it loads, and work it leaves the process's", async () => {
		// If this regresses one way, a factory that reads `MCPManager.instance()` while its session starts gets
		// another session's manager or none. The other way, work it leaves running keeps that startup's manager
		// after the startup failed and disconnected it.
		await open("first", { mcpManager: mcpManager("first"), enableMCP: true });
		const later = Promise.withResolvers<void>();
		let atLoad: string | null | undefined;
		let afterwards: Promise<string | null> | undefined;
		const probe: ExtensionFactory = () => {
			atLoad = nameOf(MCPManager.instance());
			afterwards = later.promise.then(() => nameOf(MCPManager.instance()));
		};
		const registry = new AgentRegistry();
		spyOn(registry, "attachSession").mockReturnValue(false);
		await expect(
			open("late", {
				agentRegistry: registry,
				mcpManager: mcpManager("late"),
				enableMCP: true,
				extensions: [probe],
			}),
		).rejects.toThrow('Agent "late" was replaced during session initialization.');

		later.resolve();
		expect(atLoad).toBe("late");
		expect(await afterwards).toBe("first");
		expect((await unscoped()).mcp).toBe("first");
	});

	it("leaves a host's direct local:// override in place across a session's prompt rebuild and skill reload", async () => {
		// If this regresses, a host that sets the process `local://` override itself while a session runs loses it
		// at that session's next prompt rebuild or skill reload, which have nothing to do with it.
		const host = await open("host", { skills: undefined });
		LocalProtocolHandler.setOverride(localOptions("direct"));
		await host.forceHeadFold();
		await host.refreshSkills();
		expect((await unscoped()).local).toBe("direct");
	});
	it("hands a custom tool factory its own session's local:// mapping and MCP manager while another session holds the process's", async () => {
		// If this regresses, a custom tool factory, which runs while its session starts and before that session holds
		// the process slot, has only the process-global mapping and manager to reach for: another session's.
		await open("first", {
			localProtocolOptions: localOptions("first"),
			mcpManager: mcpManager("first"),
			enableMCP: true,
		});
		const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-tool-${Snowflake.next()}-`));
		tempDirs.push(probeDir);
		const probeFile = path.join(probeDir, "probe-tool.ts");
		// The factory reports the local:// mapping and MCP manager its API hands it.
		fs.writeFileSync(
			probeFile,
			`export default function (api) {
	globalThis.__snapshotProbe = {
		local: api.localProtocolOptions?.getSessionId?.() ?? null,
		mcp: api.mcpManager ?? null,
	};
	return [];
}
`,
		);
		Reflect.deleteProperty(globalThis, "__snapshotProbe");
		const secondManager = mcpManager("second");
		await open("second", {
			localProtocolOptions: localOptions("second"),
			mcpManager: secondManager,
			enableMCP: true,
			preloadedCustomToolPaths: [{ path: probeFile }],
		});
		const probe = Reflect.get(globalThis, "__snapshotProbe") as
			| { local: string | null; mcp: MCPManager | null }
			| undefined;
		expect(probe?.local).toBe("second");
		expect(probe?.mcp).toBe(secondManager);
	});
});
