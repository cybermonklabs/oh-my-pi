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
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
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
	const manager = new MCPManager(`/mcp/${name}`, null);
	mcpNames.set(manager, name);
	return manager;
}

/**
 * What a caller that names no session reads: `skill://` and `rule://` completions, the `local://` mapping, and the
 * MCP manager a revived subagent, a vibe worker or `mcp://` reaches for.
 */
async function unscoped() {
	const mcp = MCPManager.instance();
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
		local: LocalProtocolHandler.resolveOptions()?.getSessionId?.() ?? null,
		mcp: mcp ? (mcpNames.get(mcp as MCPManager) ?? "unnamed") : null,
	};
}

// The skill:// and rule:// fallbacks, the local:// override and the process MCP manager are process-wide: a caller
// that names no session (the TUI's `skill://` completion, a worker thread's rules, a TUI hyperlink, a revived
// subagent's MCP tools) reads them. Only a top-level session that binds process state publishes them (a startup that
// names `expectedAgentRef` only once it holds its agent id), and it hands them back when it ends.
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
		for (const session of live.splice(0)) await session.dispose({ ownedJobsEnd: "stop" });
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
		await session.dispose({ ownedJobsEnd: "stop" });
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
		// If this regresses, a startup refused its id (a revival whose parked generation was replaced) installs its
		// local:// mapping and its MCP manager before the refusal, and every caller that names no session reads them
		// until the failed startup hands them back, or for good if it never does.
		const registry = new AgentRegistry();
		const stale = registry.register({
			id: "revived",
			displayName: "revived",
			kind: "main",
			session: null,
			status: "parked",
		});
		registry.register({ id: "revived", displayName: "revived", kind: "main", session: null, status: "parked" });

		const localOverride = spyOn(LocalProtocolHandler, "setOverride");
		const mcpSlot = spyOn(MCPManager, "setInstance");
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
		expect(localOverride.mock.calls).toHaveLength(0);
		expect(mcpSlot.mock.calls).toHaveLength(0);
	});

	it("refuses a guarded helper that binds no process state before its custom tool factory runs", async () => {
		// If this regresses, a helper session (`bindProcessState: false`) that names the parked ref it revives runs its
		// custom tool factories, with their side effects, before registration refuses it the id another generation took.
		const registry = new AgentRegistry();
		const stale = registry.register({
			id: "helper",
			displayName: "helper",
			kind: "main",
			session: null,
			status: "parked",
		});
		registry.register({ id: "helper", displayName: "helper", kind: "main", session: null, status: "parked" });
		const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-helper-${Snowflake.next()}-`));
		tempDirs.push(probeDir);
		const probeFile = path.join(probeDir, "helper-tool.ts");
		fs.writeFileSync(
			probeFile,
			`export default function () {
	globalThis.__refusedHelperFactoryCalls = (globalThis.__refusedHelperFactoryCalls ?? 0) + 1;
	return [];
}
`,
		);
		Reflect.deleteProperty(globalThis, "__refusedHelperFactoryCalls");
		await expect(
			open("helper", {
				agentRegistry: registry,
				expectedAgentRef: stale,
				bindProcessState: false,
				preloadedCustomToolPaths: [{ path: probeFile }],
			}),
		).rejects.toThrow('Agent "helper" is already owned by another session generation.');
		expect(Reflect.get(globalThis, "__refusedHelperFactoryCalls") ?? 0).toBe(0);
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
		await scan.refreshBaseSystemPrompt();
		await scan.reloadSkills();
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

		await first.refreshBaseSystemPrompt();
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

	it("keeps skill:// on the newest session's list when an older session rediscovers its skills", async () => {
		// If this regresses, an older session's skill reload (`/reload-plugins`, a settings change) puts its own list
		// back as the process's while a newer session is the one callers that name no session should read.
		const first = await open("first", { skills: undefined });
		const second = await open("second");
		await first.reloadSkills();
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
			const installed = MCPManager.instance();
			seenAtDisconnect.push(installed ? (mcpNames.get(installed as MCPManager) ?? "unnamed") : null);
		});
		await end(second);
		expect(seenAtDisconnect).toEqual(["first"]);
	});

	it("leaves a host's direct local:// override in place across a session's prompt rebuild and skill reload", async () => {
		// If this regresses, a host that sets the process `local://` override itself while a session runs loses it
		// at that session's next prompt rebuild or skill reload, which have nothing to do with it.
		const host = await open("host", { skills: undefined });
		LocalProtocolHandler.setOverride(localOptions("direct"));
		await host.refreshBaseSystemPrompt();
		await host.reloadSkills();
		expect((await unscoped()).local).toBe("direct");
	});

	it("hands a custom tool factory its own session's local:// mapping and MCP manager while another session holds the process's", async () => {
		// If this regresses, a custom tool factory of a session that holds no process slot (a helper session, or a
		// top-level session while a newer startup holds it) has only the process-global mapping and manager to reach
		// for: another session's.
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
		// The second session binds no process state, so the first session's mapping and manager stay the process's
		// while the second session's factory runs.
		await open("second", {
			bindProcessState: false,
			localProtocolOptions: localOptions("second"),
			mcpManager: secondManager,
			enableMCP: true,
			preloadedCustomToolPaths: [{ path: probeFile }],
		});
		expect(await unscoped()).toMatchObject({ local: "first", mcp: "first" });
		const probe = Reflect.get(globalThis, "__snapshotProbe") as
			| { local: string | null; mcp: MCPManager | null }
			| undefined;
		expect(probe?.local).toBe("second");
		expect(probe?.mcp).toBe(secondManager);
	});
});
