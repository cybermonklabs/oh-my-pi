import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { onActiveRulesChange, resetActiveRulesForTests } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	LocalProtocolHandler,
	type LocalProtocolOptions,
} from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { type MCPLoadResult, MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

/** The name each `local://` mapping and MCP manager below was made for. */
const names = new WeakMap<object, string>();

function named<T extends object>(name: string, value: T): T {
	names.set(value, name);
	return value;
}

function mapping(name: string): LocalProtocolOptions {
	return named(name, { getArtifactsDir: () => `/artifacts/${name}`, getSessionId: () => name });
}

function manager(name: string): MCPManager {
	return named(name, new MCPManager(os.tmpdir()));
}

/** Whose `local://` mapping (a TUI link) and MCP manager (`mcp://`) a caller that names no session reaches. */
interface Reached {
	local: string | undefined;
	mcp: string | undefined;
}

function unscoped(): Reached {
	const local = LocalProtocolHandler.resolveOptions();
	const mcp = MCPManager.instance();
	return { local: local && names.get(local), mcp: mcp && names.get(mcp) };
}

/**
 * Options for a top-level startup under the id `late` that names the ref it expects. It finds the id free, then waits for
 * its settings, and another agent takes the id meanwhile, so its registration is refused.
 */
function refusedId(): Partial<CreateAgentSessionOptions> {
	const agentRegistry = new AgentRegistry();
	const settingsAfterLateIsTaken = {
		// oxlint-disable-next-line unicorn/no-thenable -- the startup awaits these settings; `then` runs once it does.
		then(resolve: (value: Settings) => void) {
			agentRegistry.register({ id: "late", displayName: "late", kind: "main", session: null, status: "idle" });
			resolve(Settings.isolated());
		},
	} as unknown as Promise<Settings>;
	return { agentRegistry, expectedAgentRef: null, settings: undefined, settingsManager: settingsAfterLateIsTaken };
}

/** A session that creates the MCP manager it owns; deferred interactive startup leaves it unconnected. */
const ownsItsManager: Partial<CreateAgentSessionOptions> = {
	mcpManager: undefined,
	hasUI: true,
	deferInteractiveStartupWork: true,
};

/**
 * How long a call that must wait for a subagent's teardown gets to show that it does not. Nothing marks the end of what
 * such a call does while it does not wait, so this is a real delay; a build where it waits passes whatever its length.
 */
const RACE_WINDOW_MS = 100;

/** Records the name of each named MCP manager as it disconnects, and passes it to `onDisconnect` first. */
function recordDisconnects(onDisconnect?: (name: string) => void): string[] {
	const disconnected: string[] = [];
	const disconnectAll = MCPManager.prototype.disconnectAll;
	spyOn(MCPManager.prototype, "disconnectAll").mockImplementation(function (this: MCPManager) {
		const name = names.get(this);
		if (name) {
			onDisconnect?.(name);
			disconnected.push(name);
		}
		return disconnectAll.call(this);
	});
	return disconnected;
}

describe("local:// override and MCP manager a top-level session installs", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	const before = { local: "before", mcp: "before" };
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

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
		LocalProtocolHandler.setOverride(mapping("before"));
		MCPManager.setInstance(manager("before"));
	});

	afterEach(async () => {
		try {
			for (const session of live.splice(0)) await session.dispose();
			await AgentLifecycleManager.global().dispose();
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			vi.restoreAllMocks();
			LocalProtocolHandler.resetOverrideForTests();
			MCPManager.resetForTests();
			// The sessions also publish their skill and rule lists; leave none behind for later files.
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	});

	/** Starts top-level session `name` with a `local://` mapping and an MCP manager of its own, unless `options` replaces them. */
	async function open(
		name: string,
		options: Partial<CreateAgentSessionOptions> | ((cwd: string) => Partial<CreateAgentSessionOptions>) = {},
	): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-mcp-handback-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: path.join(tempDir, "agent"),
			authStorage,
			modelRegistry,
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(cwd),
			toolNames: [],
			agentId: name,
			agentDisplayName: name,
			enableMCP: true,
			localProtocolOptions: mapping(name),
			mcpManager: manager(name),
			...(typeof options === "function" ? options(cwd) : options),
		});
		live.push(session);
		return session;
	}

	async function end(session: AgentSession): Promise<void> {
		live.splice(live.indexOf(session), 1);
		await session.dispose();
	}

	it.each([
		{
			failure: "cannot restore its saved model",
			error: "Could not restore model missing-provider/missing-model",
			options: (cwd: string): Partial<CreateAgentSessionOptions> => {
				const sessionManager = SessionManager.inMemory(cwd);
				sessionManager.appendModelChange("missing-provider/missing-model");
				return { sessionManager, hasUI: false };
			},
		},
		{
			failure: "is refused its agent id",
			error: "already owned by another session generation",
			options: refusedId,
		},
		{
			failure: "is replaced after taking its agent id",
			error: 'Agent "late" was replaced during session initialization.',
			// The session exists by then, so its teardown runs before the startup-failure cleanup hands the values back.
			options: (): Partial<CreateAgentSessionOptions> => {
				const agentRegistry = new AgentRegistry();
				spyOn(agentRegistry, "attachSession").mockReturnValue(false);
				return { agentRegistry };
			},
		},
	])(
		"keeps the live session's local:// override and MCP manager when a later startup $failure",
		async ({ error, options }) => {
			const host = await open("host");

			await expect(open("late", options)).rejects.toThrow(error);
			expect(unscoped()).toEqual({ local: "host", mcp: "host" });

			// The failed startup's hand-back was an exact undo, so the host still hands its own install back.
			await end(host);
			expect(unscoped()).toEqual(before);
		},
	);

	it("installs neither the local:// override nor the MCP manager of a later startup that is refused its agent id", async () => {
		await open("host");
		// What a caller that names no session reaches right after each install while the startup runs.
		const reached: Reached[] = [];
		const setOverride = LocalProtocolHandler.setOverride;
		spyOn(LocalProtocolHandler, "setOverride").mockImplementation((value, holder) => {
			setOverride(value, holder);
			reached.push(unscoped());
		});
		const setInstance = MCPManager.setInstance;
		spyOn(MCPManager, "setInstance").mockImplementation((value, holder) => {
			setInstance(value, holder);
			reached.push(unscoped());
		});

		await expect(open("late", refusedId())).rejects.toThrow("already owned by another session generation");

		expect(reached.filter(seen => seen.local === "late" || seen.mcp === "late")).toEqual([]);
		expect(unscoped()).toEqual({ local: "host", mcp: "host" });
	});

	it("installs neither the local:// override nor the MCP manager of a helper session that does not bind process state", async () => {
		await open("host");
		const helper = await open("helper", { bindProcessState: false });

		expect(unscoped()).toEqual({ local: "host", mcp: "host" });
		await end(helper);
		expect(unscoped()).toEqual({ local: "host", mcp: "host" });
	});

	it.each([
		{ start: "a startup that names the ref it expects", options: { expectedAgentRef: null } },
		{ start: "a startup that names no ref", options: {} },
	])(
		"gives a cold custom tool module and its factory the starting session's local:// mapping and MCP manager ($start)",
		async ({ options }) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-mcp-handback-tool-${Snowflake.next()}-`));
			tempDirs.push(dir);
			const key = Symbol.for(`pi-sdk-local-mcp-handback-probe-${Snowflake.next()}`);
			const module = path.join(dir, "probe-tool.ts");
			await Bun.write(
				module,
				`import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
const reached = () => ({ local: LocalProtocolHandler.resolveOptions(), mcp: MCPManager.instance() });
// Top-level code runs once per process, when this path is first imported: the path is new, so the load is cold.
const atEvaluation = reached();
export default function (api) {
  globalThis[Symbol.for(${JSON.stringify(key.description)})] = { module: atEvaluation, factory: reached() };
  return {
    name: "startup_values_probe",
    label: "Startup values probe",
    description: "reports the local:// mapping and MCP manager its module and factory reach",
    parameters: api.typebox.Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "ok" }] }; },
  };
}
`,
			);
			const slots = globalThis as Record<symbol, unknown>;
			await open("live");

			try {
				const starting = await open("starting", { ...options, preloadedCustomToolPaths: [{ path: module }] });

				expect(starting.getToolByName("startup_values_probe")).toBeDefined();
				const seen = slots[key] as Record<"module" | "factory", { local?: object; mcp?: object }>;
				const byName = ({ local, mcp }: { local?: object; mcp?: object }): Reached => ({
					local: local && names.get(local),
					mcp: mcp && names.get(mcp),
				});
				const own = { local: "starting", mcp: "starting" };
				expect({ module: byName(seen.module), factory: byName(seen.factory) }).toEqual({
					module: own,
					factory: own,
				});
			} finally {
				delete slots[key];
			}
		},
	);

	it("hands back the MCP manager a failed startup discovered before its cleanup disconnects it", async () => {
		// Discovery also reads user-level MCP config through the process agent dir and os.homedir(): point both at an
		// empty home, so the startup creates its own manager and connects no server.
		const home = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-mcp-handback-home-${Snowflake.next()}-`));
		tempDirs.push(home);
		fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
		const restoreDirs = __saveDirsForTests();
		try {
			setAgentDir(path.join(home, ".omp", "agent"));
			spyOn(os, "homedir").mockReturnValue(home);
			const disconnects: Reached[] = [];
			const disconnectAll = MCPManager.prototype.disconnectAll;
			spyOn(MCPManager.prototype, "disconnectAll").mockImplementation(function (this: MCPManager) {
				// The manager discovery created is the only one this suite did not name.
				if (!names.has(this)) disconnects.push(unscoped());
				return disconnectAll.call(this);
			});
			await open("host");

			await expect(
				open("late", cwd => {
					const sessionManager = SessionManager.inMemory(cwd);
					sessionManager.appendModelChange("missing-provider/missing-model");
					return { sessionManager, hasUI: false, mcpManager: undefined };
				}),
			).rejects.toThrow("Could not restore model missing-provider/missing-model");

			expect(disconnects).toEqual([{ local: "host", mcp: "host" }]);
		} finally {
			// Rebuilding the dirs resolver under the homedir spy would pin it to the deleted home.
			vi.restoreAllMocks();
			restoreDirs();
		}
	});

	it("puts back the local:// override and MCP manager installed before a session when it ends", async () => {
		const first = await open("first");
		const second = await open("second");
		expect(unscoped()).toEqual({ local: "second", mcp: "second" });

		await end(second);
		expect(unscoped()).toEqual({ local: "first", mcp: "first" });

		await end(first);
		expect(unscoped()).toEqual(before);
	});

	it("keeps a session's local:// override and MCP manager for a retried dispose after a disposer throws", async () => {
		await open("first");
		const seen: { hook?: Reached } = {};
		const second = await open("second", {
			extensions: [
				api => {
					api.on("session_shutdown", () => {
						seen.hook = unscoped();
					});
				},
			],
		});
		second.addDisposer(() => {
			throw new Error("disposer failed");
		});
		live.splice(live.indexOf(second), 1);

		// The disposer throws before the teardown starts, so the session's shutdown hooks have not run yet.
		await expect(second.dispose()).rejects.toThrow("disposer failed");
		await second.dispose();

		expect(seen.hook).toEqual({ local: "second", mcp: "second" });
		expect(unscoped()).toEqual({ local: "first", mcp: "first" });
	});

	it("tears its subagents down again in a dispose retried after that teardown failed, then hands back its local:// override and MCP manager", async () => {
		await open("first");
		const second = await open("second");
		const dispose = AgentLifecycleManager.prototype.dispose;
		let failures = 1;
		const teardown = spyOn(AgentLifecycleManager.prototype, "dispose").mockImplementation(function (
			this: AgentLifecycleManager,
			...args: Parameters<AgentLifecycleManager["dispose"]>
		) {
			if (failures-- > 0) return Promise.reject(new Error("subagent teardown failed"));
			return dispose.apply(this, args);
		});
		live.splice(live.indexOf(second), 1);

		await expect(second.dispose()).rejects.toThrow("subagent teardown failed");
		expect(unscoped()).toEqual({ local: "second", mcp: "second" });
		await second.dispose();

		expect(teardown).toHaveBeenCalledTimes(2);
		expect(unscoped()).toEqual({ local: "first", mcp: "first" });
	});

	it.each([
		{
			replaced: "local:// override",
			install: () => LocalProtocolHandler.setOverride(mapping("other")),
			expected: { local: "other", mcp: "before" },
		},
		{
			replaced: "MCP manager",
			install: () => MCPManager.setInstance(manager("other")),
			expected: { local: "before", mcp: "other" },
		},
	])(
		"puts back only what is still its own when a session ends after the host replaced its $replaced",
		async ({ install, expected }) => {
			const session = await open("only");
			install();

			await end(session);

			expect(unscoped()).toEqual(expected);
		},
	);

	it("keeps the MCP manager a deferred load installs while a session runs when the session ends", async () => {
		MCPManager.setInstance(undefined);
		const loaded = Promise.withResolvers<MCPManager>();
		MCPManager.setDeferredInstance(() => loaded.promise);
		// The load starts with no manager installed, and finishes after the session installed its own.
		const loading = MCPManager.load();
		const session = await open("only");
		loaded.resolve(manager("loaded"));
		await loading;

		await end(session);

		expect(unscoped().mcp).toBe("loaded");
	});

	it("leaves a newer session's local:// override and MCP manager when an older session that shares them ends", async () => {
		const shared = { localProtocolOptions: mapping("shared"), mcpManager: manager("shared") };
		const first = await open("first", shared);
		await open("second", shared);

		await end(first);

		expect(unscoped()).toEqual({ local: "shared", mcp: "shared" });
	});

	it("lets a session's shutdown hooks read its own local:// mapping, and hands its MCP manager back before disconnecting it", async () => {
		const seen: { hook?: Reached; disconnect?: Reached } = {};
		const disconnectAll = MCPManager.prototype.disconnectAll;
		spyOn(MCPManager.prototype, "disconnectAll").mockImplementation(function (this: MCPManager) {
			if (names.get(this) === "own") seen.disconnect = unscoped();
			return disconnectAll.call(this);
		});
		const session = await open("own", {
			// The session creates the manager it owns; deferred interactive startup leaves it unconnected.
			mcpManager: undefined,
			hasUI: true,
			deferInteractiveStartupWork: true,
			extensions: [
				api => {
					api.on("session_shutdown", () => {
						seen.hook = unscoped();
					});
				},
			],
		});
		const owned = MCPManager.instance();
		if (owned) named("own", owned);

		await end(session);

		expect(seen).toEqual({ hook: { local: "own", mcp: "own" }, disconnect: { local: "own", mcp: "before" } });
		expect(unscoped()).toEqual(before);
	});

	it("puts back the values from before two sessions when the older one, which owned its manager, ends first", async () => {
		const disconnected = recordDisconnects();
		const a = await open("a", ownsItsManager);
		const owned = MCPManager.instance();
		if (owned) named("a's manager", owned);
		const b = await open("b");

		await end(a);
		expect({ reached: unscoped(), disconnected: [...disconnected] }).toEqual({
			reached: { local: "b", mcp: "b" },
			disconnected: ["a's manager"],
		});

		await end(b);
		expect(unscoped()).toEqual(before);
	});

	it("keeps a manager its ended owner installed connected while a newer session that installed it runs", async () => {
		const disconnected = recordDisconnects();
		const a = await open("a", ownsItsManager);
		const owned = MCPManager.instance();
		if (!(owned instanceof MCPManager)) throw new Error("session a installed no manager of its own");
		named("a's manager", owned);
		const b = await open("b", { mcpManager: owned });

		await end(a);
		expect({ reached: unscoped(), disconnected: [...disconnected] }).toEqual({
			reached: { local: "b", mcp: "a's manager" },
			disconnected: [],
		});

		await end(b);
		expect({ reached: unscoped(), disconnected }).toEqual({ reached: before, disconnected: ["a's manager"] });
	});

	/**
	 * Adopts an in-process subagent of `parentId` whose teardown waits for `release`, then records whose `local://`
	 * mapping and MCP manager callers that name no session reach, and the managers `disconnected` lists so far.
	 */
	function adoptHeldChild(parentId: string, disconnected: readonly string[]) {
		const disposing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const seen: { atTeardown?: Reached & { disconnected: string[] } } = {};
		const child = {
			dispose: async () => {
				disposing.resolve();
				await release.promise;
				seen.atTeardown = { ...unscoped(), disconnected: [...disconnected] };
			},
		} as unknown as AgentSession;
		const id = `${parentId}.child`;
		const ref = AgentRegistry.global().register({
			id,
			displayName: "child",
			kind: "sub",
			parentId,
			session: child,
			status: "idle",
		});
		AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0, revive: async () => child }, ref);
		return { disposing: disposing.promise, release: release.resolve, seen };
	}

	it("keeps a session's local:// override and MCP manager, and the manager it owns connected, until an overlapping dispose call finishes tearing down its adopted subagent", async () => {
		const rootDisconnecting = Promise.withResolvers<void>();
		const disconnected = recordDisconnects(name => {
			if (name === "root") rootDisconnecting.resolve();
		});
		const root = await open("root", ownsItsManager);
		const owned = MCPManager.instance();
		if (!(owned instanceof MCPManager)) throw new Error("session root installed no manager of its own");
		named("root", owned);
		const child = adoptHeldChild("root", disconnected);
		live.splice(live.indexOf(root), 1);

		const firstCall = root.dispose();
		await child.disposing;
		// A second call finds no subagent left to tear down. Unless it waits for the first call's teardown of the
		// subagent, it ends the session's own teardown meanwhile, which disconnects the manager the session owns.
		const secondCall = root.dispose();
		await Promise.race([secondCall, rootDisconnecting.promise, Bun.sleep(RACE_WINDOW_MS)]);
		child.release();
		await Promise.all([firstCall, secondCall]);

		expect(child.seen.atTeardown).toEqual({ local: "root", mcp: "root", disconnected: [] });
		expect({ reached: unscoped(), disconnected: [...new Set(disconnected)] }).toEqual({
			reached: before,
			disconnected: ["root"],
		});
	});

	it("keeps the MCP manager a session owns installed and connected until its adopted subagent's teardown ends when its deferred discovery finishes during that teardown", async () => {
		const rootDisconnecting = Promise.withResolvers<void>();
		const disconnected = recordDisconnects(name => {
			if (name === "root") rootDisconnecting.resolve();
		});
		const discoveryStarted = Promise.withResolvers<void>();
		const discovered = Promise.withResolvers<MCPLoadResult>();
		spyOn(MCPManager.prototype, "discoverAndConnect").mockImplementation(() => {
			discoveryStarted.resolve();
			return discovered.promise;
		});
		// The session creates the manager it owns and starts its discovery as its startup ends.
		const root = await open("root", { ...ownsItsManager, deferInteractiveStartupWork: false });
		await discoveryStarted.promise;
		const owned = MCPManager.instance();
		if (!(owned instanceof MCPManager)) throw new Error("session root installed no manager of its own");
		named("root", owned);
		const child = adoptHeldChild("root", disconnected);
		live.splice(live.indexOf(root), 1);

		const teardown = root.dispose();
		await child.disposing;
		// The discovery finishes on the disposed session, which gives back the server leases it took: unless it waits
		// for the subagent's teardown, it hands the manager back and disconnects it meanwhile.
		discovered.resolve({ tools: [], errors: new Map(), connectedServers: [], exaApiKeys: [] });
		await Promise.race([rootDisconnecting.promise, Bun.sleep(RACE_WINDOW_MS)]);
		child.release();
		await teardown;

		expect(child.seen.atTeardown).toEqual({ local: "root", mcp: "root", disconnected: [] });
		expect({ reached: unscoped(), disconnected: [...new Set(disconnected)] }).toEqual({
			reached: before,
			disconnected: ["root"],
		});
	});

	it("installs a guarded startup's local:// override and MCP manager before observers learn of its rules, and runs no extension of a startup whose agent id an observer takes back", async () => {
		await open("host");
		const agents = AgentRegistry.global();
		const seen: { atNotification?: Reached; extension?: Reached } = {};
		const stopObserving = onActiveRulesChange(() => {
			const ref = agents.get("guarded");
			if (!ref || seen.atNotification) return;
			seen.atNotification = unscoped();
			agents.unregister("guarded", ref);
		});
		try {
			await expect(
				open("guarded", {
					expectedAgentRef: null,
					extensions: [
						() => {
							seen.extension = unscoped();
						},
					],
				}),
			).rejects.toThrow('Agent "guarded" was replaced during session initialization.');

			expect(seen).toEqual({ atNotification: { local: "guarded", mcp: "guarded" } });
			expect(unscoped()).toEqual({ local: "host", mcp: "host" });
		} finally {
			stopObserving();
		}
	});

	it("installs neither the local:// override nor the MCP manager of a later revive of a parked ref that an earlier revive claimed", async () => {
		const agents = AgentRegistry.global();
		const parked = agents.register({
			id: "parked",
			displayName: "parked",
			kind: "main",
			session: null,
			status: "parked",
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-mcp-handback-tool-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const key = `omp.test.parked-revive.${Snowflake.next()}`;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const slots = globalThis as Record<symbol, unknown>;
		slots[Symbol.for(key)] = { entered: entered.resolve, gate: gate.promise };
		// A custom tool factory that holds the slow revive's startup while its tools load, after it installed its values.
		const module = path.join(dir, "held-revive.ts");
		await Bun.write(
			module,
			`export default async function () {
  const held = globalThis[Symbol.for(${JSON.stringify(key)})];
  held.entered();
  await held.gate;
  return [];
}
`,
		);
		// What a caller that names no session reaches right after each install while the revives start.
		const reached: Reached[] = [];
		const setOverride = LocalProtocolHandler.setOverride;
		spyOn(LocalProtocolHandler, "setOverride").mockImplementation((value, holder) => {
			setOverride(value, holder);
			reached.push(unscoped());
		});
		const setInstance = MCPManager.setInstance;
		spyOn(MCPManager, "setInstance").mockImplementation((value, holder) => {
			setInstance(value, holder);
			reached.push(unscoped());
		});
		const slow = open("slow", {
			agentId: "parked",
			expectedAgentRef: parked,
			preloadedCustomToolPaths: [{ path: module }],
		});
		const slowOutcome = slow.then(
			() => "attached",
			(error: Error) => error.message,
		);
		try {
			await entered.promise;
			const fast = await open("fast", { agentId: "parked", expectedAgentRef: parked }).then(
				() => "attached",
				(error: Error) => error.message,
			);

			expect(reached.filter(seen => seen.local === "fast" || seen.mcp === "fast")).toEqual([]);
			expect(fast).toContain("already owned by another session generation");
			gate.resolve();
			expect(await slowOutcome).toBe("attached");
			expect(parked.session).toBe(await slow);
			expect(unscoped()).toEqual({ local: "slow", mcp: "slow" });
		} finally {
			gate.resolve();
			await slowOutcome;
			delete slots[Symbol.for(key)];
		}
	});
});
