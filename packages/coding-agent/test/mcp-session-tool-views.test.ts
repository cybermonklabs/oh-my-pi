import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { MCPManager, type MCPToolGrant, type MCPToolScope } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	createMCPProxyTools,
	followMCPTools,
	type MCPToolFollowerSession,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { type McpManagerProtocol, RemoteMCPManager } from "@oh-my-pi/pi-coding-agent/thread/services/mcp-remote";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { LATE_LOADER_TOOL, LIST_DELAY_ENV, LOADED_TOOL, LOADER_TOOL, UNLOADER_TOOL } from "./fixtures/lazy-loader-mcp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-loader-mcp.ts");
const TOOLS_LIST_CHANGED = "notifications/tools/list_changed";
const ctx = {} as CustomToolContext;

/**
 * The lazy-loader fixture as server `name`. The variable naming it keeps two servers of one manager
 * apart: equal configurations share one server process, so a load on one would load on both.
 */
function fixtureServer(name: string, env: Record<string, string> = {}): MCPStdioServerConfig {
	return {
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
		env: { ...env, OMP_TEST_MCP_SERVER: name },
	};
}

function mcpToolNames(tools: readonly { mcpToolName?: string }[]): string[] {
	return tools.map(tool => tool.mcpToolName ?? "");
}

/** Each tool as `server:tool`, so same-named tools of two servers stay apart. */
function serverToolNames(tools: readonly { mcpServerName?: string; mcpToolName?: string }[]): string[] {
	return tools.map(tool => `${tool.mcpServerName ?? ""}:${tool.mcpToolName ?? ""}`);
}

function findTool(tools: readonly CustomTool[], mcpToolName: string, server = "alpha"): CustomTool {
	const tool = tools.find(candidate => candidate.mcpServerName === server && candidate.mcpToolName === mcpToolName);
	if (!tool?.execute) throw new Error(`expected ${server}:${mcpToolName}`);
	return tool;
}

/** Call `mcpToolName` as the session whose view is `scope` would. */
async function callAs(
	manager: MCPManager,
	scope: string,
	mcpToolName: string,
	toolCallId: string,
	server = "alpha",
): Promise<void> {
	await findTool(createMCPProxyTools(manager, scope), mcpToolName, server).execute!(toolCallId, {}, undefined, ctx);
}

/** Run every release, newest first; one that fails does not skip the others. */
async function releaseAll(releases: Array<() => unknown>): Promise<void> {
	const failures: unknown[] = [];
	for (const release of releases.splice(0).reverse()) {
		try {
			await release();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw new AggregateError(failures, "a test release failed");
}

/** A child session as its follower sees it; `dispose` runs what the follower bound to it, as a disposed session does. */
function followerSession(): MCPToolFollowerSession & { dispose(): void } {
	const disposers: Array<() => void> = [];
	return {
		refreshMCPTools: async () => {},
		addDisposer: dispose => {
			disposers.push(dispose);
		},
		dispose: () => {
			for (const dispose of disposers.splice(0)) dispose();
		},
	};
}

/**
 * A worker's link to main's manager inside one thread: each call runs on `target` at once, as a
 * synchronous call does. It keeps the scope of every `tools` fetch, and can deliver a change of
 * main's tools to the listeners the worker subscribed.
 */
class InThreadManagerLink implements RemoteObject<McpManagerProtocol> {
	readonly id = 1;
	/** The scope each `tools` fetch named, in order. */
	readonly toolsFetches: Array<MCPToolScope | undefined> = [];
	readonly #listeners = new Set<() => void>();
	readonly #serve: {
		[K in keyof McpManagerProtocol]?: (...args: McpManagerProtocol[K]["args"]) => McpManagerProtocol[K]["result"];
	};

	constructor(target: MCPManager) {
		this.#serve = {
			tools: (knownVersion, scope) => {
				this.toolsFetches.push(scope);
				const version = target.toolViewsRevision;
				return version === knownVersion ? { version } : { version, tools: target.getTools(scope) };
			},
			openToolScope: (scope, seed) => target.openToolScope(scope, seed),
			closeToolScope: scope => target.closeToolScope(scope),
			grantToolScope: (scope, tools) => target.grantToolScope(scope, tools),
			onToolsChanged: listener => {
				this.#listeners.add(listener);
				const unsubscribe = target.addToolsChangedListener(listener);
				return () => {
					this.#listeners.delete(listener);
					unsubscribe();
				};
			},
		};
	}

	/** Deliver a change of main's tools to every listener still subscribed. */
	fireToolsChanged(): void {
		for (const listener of this.#listeners) listener();
	}

	callSync<K extends keyof McpManagerProtocol & string>(
		method: K,
		...args: McpManagerProtocol[K]["args"]
	): McpManagerProtocol[K]["result"] {
		const serve = this.#serve[method];
		if (!serve) throw new Error(`the in-thread link serves no ${method}`);
		return serve(...args);
	}

	async call<K extends keyof McpManagerProtocol & string>(
		method: K,
		...args: McpManagerProtocol[K]["args"]
	): Promise<McpManagerProtocol[K]["result"]> {
		return this.callSync(method, ...args);
	}

	notify<K extends keyof McpManagerProtocol & string>(method: K, ...args: McpManagerProtocol[K]["args"]): void {
		this.callSync(method, ...args);
	}
}

describe("per-session MCP tool views", () => {
	const releases: Array<() => unknown> = [];
	let manager: MCPManager;
	let ownerSnapshots: string[][];

	async function connect(env: Record<string, string> = {}, servers: readonly string[] = ["alpha"]): Promise<void> {
		const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-scope-"));
		releases.push(() => removeSyncWithRetries(workDir));
		const created = new MCPManager(workDir);
		manager = created;
		releases.push(() => created.disconnectAll());
		ownerSnapshots = [];
		manager.setOnToolsChanged(tools => {
			ownerSnapshots.push(mcpToolNames(tools));
		});
		// No startup deadline: the slow-list case must not fall back to cached tools.
		await manager.connectServers(
			Object.fromEntries(servers.map(name => [name, fixtureServer(name, env)])),
			{},
			undefined,
			0,
		);
	}

	function viewOf(scope?: string): string[] {
		return serverToolNames(manager.getTools(scope));
	}

	afterEach(() => releaseAll(releases), 30_000);

	it("shows tools a session's call loads to that session alone until another session calls the server", async () => {
		await connect();
		manager.openToolScope("loader");
		manager.openToolScope("sibling");

		await callAs(manager, "loader", LOADER_TOOL, "a-load");

		// The call returns only after its refresh landed, with the tool in its own view.
		expect(mcpToolNames(manager.getTools("loader"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools("sibling"))).not.toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools())).not.toContain(LOADED_TOOL);
		expect(ownerSnapshots.some(names => names.includes(LOADED_TOOL))).toBe(false);

		// The sibling's own call reaches the server; nothing changes there, yet it now sees the tool.
		await callAs(manager, "sibling", LOADER_TOOL, "b-load");
		expect(mcpToolNames(manager.getTools("sibling"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools())).not.toContain(LOADED_TOOL);

		// The owner's call does the same for the owner.
		await findTool(manager.getTools(), LOADER_TOOL).execute!("owner-load", {}, undefined, ctx);
		expect(mcpToolNames(manager.getTools())).toContain(LOADED_TOOL);
		expect(ownerSnapshots.at(-1)).toContain(LOADED_TOOL);
	});

	it("keeps a reopened view's tools and starts a new view from its spawner's", async () => {
		await connect();
		manager.openToolScope("parent");
		await callAs(manager, "parent", LOADER_TOOL, "parent-load");

		// A revived session reopens its view: the seed is ignored and its own grants stay.
		manager.openToolScope("parent", "unrelated");
		expect(mcpToolNames(manager.getTools("parent"))).toContain(LOADED_TOOL);

		// A child spawned by that session starts from its view; one spawned by the owner does not.
		manager.openToolScope("nested", "parent");
		manager.openToolScope("top-level");
		expect(mcpToolNames(manager.getTools("nested"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools("top-level"))).not.toContain(LOADED_TOOL);
	});

	it("a disposed session's view leaves the manager, and its revive sees exactly its own tools", async () => {
		await connect({}, ["alpha", "beta", "gamma", "delta"]);
		const sessionTool = `alpha:${LOADED_TOOL}`;
		const ownerTool = `beta:${LOADED_TOOL}`;
		const trackToolCall = vi.spyOn(manager, "trackToolCall");
		releases.push(() => trackToolCall.mockRestore());

		const closes: Array<readonly MCPToolGrant[]> = [];
		const session = followerSession();
		const follower = followMCPTools(manager, { scope: "S", onClose: grants => closes.push(grants) });
		releases.push(() => follower.dispose());
		follower.bind(session);
		manager.openToolScope("sibling");

		// A call in S loads a tool only S sees; a call of the owner loads one only the owner sees.
		await callAs(manager, "S", LOADER_TOOL, "s-load");
		await findTool(manager.getTools(), LOADER_TOOL, "beta").execute!("owner-load", {}, undefined, ctx);
		expect(viewOf("S")).toContain(sessionTool);
		expect(viewOf("S")).not.toContain(ownerTool);
		expect(viewOf()).toContain(ownerTool);

		// S's session is disposed: its close hands over exactly the tools S saw.
		session.dispose();
		expect(closes).toEqual([
			[{ server: "alpha", tool: LOADED_TOOL, entry: expect.any(Number), issuer: expect.any(String) }],
		]);
		// The tool S alone saw keeps its set, now empty: no other view sees it, not even one opened since.
		manager.openToolScope("later");
		expect(viewOf("sibling")).not.toContain(sessionTool);
		expect(viewOf()).not.toContain(sessionTool);
		expect(viewOf("later")).not.toContain(sessionTool);
		// S is no longer a known view: reopened with no seed, it shows none of its earlier tools.
		manager.openToolScope("S", null);
		expect(viewOf("S")).not.toContain(sessionTool);
		expect(manager.closeToolScope("S")).toEqual([]);

		// The revive, given the recorded pair, sees exactly the view S had: its tool, not the owner's.
		const revived = followMCPTools(manager, { scope: "S", grants: closes[0] });
		releases.push(() => revived.dispose());
		expect(viewOf("S")).toContain(sessionTool);
		expect(viewOf("S")).not.toContain(ownerTool);

		// A call in a view, still running when the view closes and ending after the close, grants it nothing.
		// This view and the two below open with no seed, so each holds no grant before its call.
		manager.openToolScope("ending", null);
		const gamma = manager.getConnection("gamma")?.transport;
		const deliver = gamma?.onNotification;
		if (!gamma || !deliver) throw new Error("expected gamma's transport onNotification to be wired");
		const closedMidCall: Array<readonly MCPToolGrant[]> = [];
		const notices = vi.spyOn(gamma, "onNotification").mockImplementation((method, params) => {
			// The load announces its tool while its call runs: the view closes before the manager hears of it.
			if (method === TOOLS_LIST_CHANGED) closedMidCall.push(manager.closeToolScope("ending"));
			deliver.call(gamma, method, params);
		});
		releases.push(() => notices.mockRestore());
		await callAs(manager, "ending", LOADER_TOOL, "ending-load", "gamma");
		expect(closedMidCall).toEqual([[]]);
		expect(viewOf("ending")).not.toContain(`gamma:${LOADED_TOOL}`);
		expect(viewOf()).not.toContain(`gamma:${LOADED_TOOL}`);

		// A call attributed to a view before its close, whose observer starts after it, grants neither it nor the owner.
		manager.openToolScope("starting", null);
		const releaseStarting = manager.trackToolCall("starting", "starting-load");
		releases.push(releaseStarting);
		expect(manager.closeToolScope("starting")).toEqual([]);
		await findTool(manager.getTools(), LOADER_TOOL, "delta").execute!("starting-load", {}, undefined, ctx);
		releaseStarting();
		expect(viewOf("starting")).not.toContain(`delta:${LOADED_TOOL}`);
		expect(viewOf()).not.toContain(`delta:${LOADED_TOOL}`);

		// A call attributed to a view before its close that never starts: its release runs after the close.
		manager.openToolScope("never", null);
		const releaseNever = manager.trackToolCall("never", "never-started");
		releases.push(releaseNever);
		expect(manager.closeToolScope("never")).toEqual([]);
		releaseNever();

		// Once every call settled, none is still attributed to a closed view: each call id, reused by an
		// owner call, now counts as the owner's, which gains the tool the server added for the closed view.
		const endingCallId = trackToolCall.mock.calls.find(([scope]) => scope === "ending")?.[1];
		if (!endingCallId) throw new Error("expected the ending call to be tracked");
		await findTool(manager.getTools(), LOADER_TOOL, "gamma").execute!(endingCallId, {}, undefined, ctx);
		expect(viewOf()).toContain(`gamma:${LOADED_TOOL}`);
		await findTool(manager.getTools(), LOADER_TOOL, "delta").execute!("starting-load", {}, undefined, ctx);
		expect(viewOf()).toContain(`delta:${LOADED_TOOL}`);
		await findTool(manager.getTools(), LOADER_TOOL, "alpha").execute!("never-started", {}, undefined, ctx);
		expect(viewOf()).toContain(sessionTool);
	}, 30_000);

	it("a call aborted after its view closed grants the owner nothing and leaves no call entry", async () => {
		// If this regresses, a disposed session's late call grants its tools to the owner or leaves its
		// attribution behind.
		await connect();
		const loadedTool = `alpha:${LOADED_TOOL}`;
		const trackToolCall = vi.spyOn(manager, "trackToolCall");
		releases.push(() => trackToolCall.mockRestore());
		// A sibling's call loads a tool only the sibling sees: a later call to the server grants it to its view.
		manager.openToolScope("sibling");
		await callAs(manager, "sibling", LOADER_TOOL, "sibling-load");
		expect(viewOf("sibling")).toContain(loadedTool);

		// L's session is disposed while its calls are in flight: one ends after the close, one is aborted after it.
		const session = followerSession();
		const follower = followMCPTools(manager, { scope: "L" });
		releases.push(() => follower.dispose());
		follower.bind(session);
		const load = findTool(createMCPProxyTools(manager, "L"), LOADER_TOOL);
		const endsAfterClose = load.execute!("ends-after-close", {}, undefined, ctx);
		const abort = new AbortController();
		const abortedAfterClose = load.execute!("aborted-after-close", {}, undefined, ctx, abort.signal).then(
			() => "settled",
			() => "aborted",
		);
		session.dispose();
		abort.abort();
		expect(await abortedAfterClose).toBe("aborted");
		await endsAfterClose;

		// L's calls leave L no known view and grant the owner nothing.
		expect(viewOf()).not.toContain(loadedTool);
		manager.openToolScope("L", null);
		expect(viewOf("L")).not.toContain(loadedTool);
		expect(manager.closeToolScope("L")).toEqual([]);

		// Once they settled, no call of L's keeps an entry: an untracked call with its id is the owner's.
		const lCallIds = trackToolCall.mock.calls.filter(([scope]) => scope === "L").map(([, toolCallId]) => toolCallId);
		expect(lCallIds).toHaveLength(2);
		for (const toolCallId of lCallIds) {
			manager.openToolScope("L", null);
			await findTool(manager.getTools(), LOADER_TOOL).execute!(toolCallId, {}, undefined, ctx);
			expect(viewOf("L")).not.toContain(loadedTool);
			expect(manager.closeToolScope("L")).toEqual([]);
		}
		expect(viewOf()).toContain(loadedTool);
	}, 30_000);

	it("scopes a load whose notice lands while an unrelated refresh is still listing", async () => {
		await connect({ [LIST_DELAY_ENV]: "300" });
		manager.openToolScope("loader");
		const connection = manager.getConnection("alpha");
		if (!connection?.transport.onNotification) throw new Error("expected transport onNotification to be wired");

		// A server-initiated change starts a refresh whose list predates the load below.
		void connection.transport.onNotification("notifications/tools/list_changed", {});
		await callAs(manager, "loader", LOADER_TOOL, "a-load");

		expect(mcpToolNames(manager.getTools("loader"))).toContain(LOADED_TOOL);
		expect(mcpToolNames(manager.getTools())).not.toContain(LOADED_TOOL);
		expect(ownerSnapshots.some(names => names.includes(LOADED_TOOL))).toBe(false);
	});

	it("shows every session a change the server announces while no call to it runs", async () => {
		await connect();
		manager.openToolScope("loader");
		const { promise: announced, resolve } = Promise.withResolvers<void>();
		const off = manager.addToolsChangedListener(() => {
			if (mcpToolNames(manager.getTools()).includes(LOADED_TOOL)) resolve();
		});
		try {
			await callAs(manager, "loader", LATE_LOADER_TOOL, "late-load");
			await announced;
		} finally {
			off();
		}

		manager.openToolScope("later");
		expect(mcpToolNames(manager.getTools("later"))).toContain(LOADED_TOOL);
		expect(ownerSnapshots.at(-1)).toContain(LOADED_TOOL);
	});

	it("a call of a view that closes and reopens while it runs grants the reopened view nothing", async () => {
		await connect();
		const loadedTool = `alpha:${LOADED_TOOL}`;
		// The view opens with no seed, so it holds no grant before its call.
		manager.openToolScope("reopened", null);
		const alpha = manager.getConnection("alpha")?.transport;
		const deliver = alpha?.onNotification;
		if (!alpha || !deliver) throw new Error("expected alpha's transport onNotification to be wired");
		const reopenedMidCall: Array<readonly MCPToolGrant[]> = [];
		const notices = vi.spyOn(alpha, "onNotification").mockImplementation((method, params) => {
			// The load announces its tool while its call runs: before the manager hears of it, the view's
			// session is disposed and a revive opens the view again under the same id.
			if (method === TOOLS_LIST_CHANGED) {
				reopenedMidCall.push(manager.closeToolScope("reopened"));
				manager.openToolScope("reopened", null);
			}
			deliver.call(alpha, method, params);
		});
		releases.push(() => notices.mockRestore());
		await callAs(manager, "reopened", LOADER_TOOL, "reopened-load");
		expect(reopenedMidCall).toEqual([[]]);
		// The call belongs to the view that closed: the reopened view sees only what its revive gave it.
		expect(viewOf("reopened")).not.toContain(loadedTool);
		expect(viewOf()).not.toContain(loadedTool);
	}, 30_000);

	it("a revived view takes back no grant for a tool its server dropped and another session's call added again", async () => {
		await connect();
		const loadedTool = `alpha:${LOADED_TOOL}`;
		const closes: Array<readonly MCPToolGrant[]> = [];
		const session = followerSession();
		const follower = followMCPTools(manager, { scope: "S", onClose: grants => closes.push(grants) });
		releases.push(() => follower.dispose());
		follower.bind(session);
		manager.openToolScope("sibling");

		// S's call loads the tool into S's view alone; S's session is then disposed, and S's grant is kept.
		await callAs(manager, "S", LOADER_TOOL, "s-load");
		expect(viewOf("S")).toContain(loadedTool);
		expect(viewOf("sibling")).not.toContain(loadedTool);
		session.dispose();
		expect(closes).toMatchObject([[{ server: "alpha", tool: LOADED_TOOL }]]);

		// While S is parked, the server drops the tool, and the sibling's call makes it add one of that name again.
		await findTool(manager.getTools(), UNLOADER_TOOL).execute!("owner-unload", {}, undefined, ctx);
		await callAs(manager, "sibling", LOADER_TOOL, "sibling-load");
		expect(viewOf("sibling")).toContain(loadedTool);

		// S's revive gets back none of it: the tool S was granted is gone, and the one served now is the sibling's.
		const revived = followMCPTools(manager, { scope: "S", grants: closes[0] });
		releases.push(() => revived.dispose());
		expect(viewOf("S")).not.toContain(loadedTool);
		expect(viewOf("sibling")).toContain(loadedTool);
	}, 30_000);

	it("a manager takes back no grant another manager issued, though it names an entry of the same number", async () => {
		// If this regresses, a session revived on a manager other than the one that closed its view sees a tool that
		// only another session of that manager loaded.
		// On manager A, S's call loads the tool into S's view alone; S's view then closes, and S's grant is kept.
		await connect();
		const loadedTool = `alpha:${LOADED_TOOL}`;
		const issuing = manager;
		issuing.openToolScope("S");
		await callAs(issuing, "S", LOADER_TOOL, "s-load");
		const grants = issuing.closeToolScope("S");
		expect(grants).toMatchObject([{ server: "alpha", tool: LOADED_TOOL }]);

		// Manager B, made since, serves a server of the same name, and a sibling's call loads the tool of that name
		// into the sibling's view alone: B's first scoped entry, as the one S was granted was A's.
		await connect();
		manager.openToolScope("sibling");
		await callAs(manager, "sibling", LOADER_TOOL, "sibling-load");

		// S's revive on B, given A's grant, sees none of it: the tool B serves is the sibling's alone.
		manager.openToolScope("S", null);
		manager.grantToolScope("S", grants);
		expect(viewOf("S")).not.toContain(loadedTool);
		expect(viewOf("sibling")).toContain(loadedTool);

		// B ignored the grant for its issuer alone: B's own grant of that tool names the same server, tool, and entry,
		// and B takes it back.
		manager.openToolScope("probe", "sibling");
		const [own] = manager.closeToolScope("probe");
		const [foreign] = grants;
		expect(own).toEqual({ ...foreign, issuer: expect.any(String) });
		expect(own.issuer).not.toBe(foreign.issuer);
		manager.grantToolScope("S", [own]);
		expect(viewOf("S")).toContain(loadedTool);
	}, 30_000);

	it("a tools change queued at dispose fetches no tools for the closed view", async () => {
		await connect();
		// The follower runs in a worker: its manager reaches main's over the link.
		const link = new InThreadManagerLink(manager);
		const session = followerSession();
		const follower = followMCPTools(new RemoteMCPManager(link), { scope: "S" });
		releases.push(() => follower.dispose());
		// The spawn mints the session's tools from its view, then binds the session.
		follower.proxyTools();
		follower.bind(session);
		expect(link.toolsFetches).toEqual(["S"]);

		// A change reaches the worker, and the session is disposed before the rebind it queued runs.
		link.fireToolsChanged();
		session.dispose();
		// The rebind is a queued microtask, and no signal says it ran: each zero-delay turn drains the queue.
		for (let turn = 0; turn < 3; turn++) await Bun.sleep(0);

		// The queued rebind found no session: nothing fetched the closed view's tools into the worker again.
		expect(link.toolsFetches).toEqual(["S"]);
	}, 30_000);
});

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
const AGENT_ID = "Scoped";
/** Sentinels no other prompt text contains: the run's own turns carry the marker, its first task the load. */
const SCRIPT_ID = Bun.randomUUIDv7("hex");
const AGENT_MARKER = `omp-test-agent-${SCRIPT_ID}`;
const LOAD_TASK = `omp-test-scripted-load-${SCRIPT_ID}`;

const AGENT: AgentDefinition = {
	name: "task",
	description: "MCP tool scope test agent",
	systemPrompt: `You are a test agent (${AGENT_MARKER}).`,
	source: "bundled",
	tools: ["read"],
};

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
	} else {
		process.env[key] = value;
		Bun.env[key] = value;
	}
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * OpenAI-compatible model the worker's registry also finds through `models.yml`. Only the agent's own
 * turns are scripted: the load task calls alpha's loader, a tool result is answered `done`, anything
 * else `pong`. It keeps the tool names each of the agent's requests offered.
 */
class ScriptedModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly runTurnTools: string[][] = [];

	constructor() {
		this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.#fetch(request) });
	}

	async writeModelsYml(agentDir: string): Promise<string> {
		const file = path.join(agentDir, "models.yml");
		await Bun.write(
			file,
			[
				"providers:",
				"  fake:",
				`    baseUrl: http://127.0.0.1:${this.#server.port}/v1`,
				"    auth: none",
				"    api: openai-completions",
				"    models:",
				"      - id: fake-model",
				"        name: Fake Model",
				"        reasoning: false",
				"",
			].join("\n"),
		);
		return file;
	}

	stop(): void {
		this.#server.stop(true);
	}

	async #fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body = recordOf(await request.json());
		const messages = (Array.isArray(body?.messages) ? body.messages : []).flatMap(message => {
			const record = recordOf(message);
			return typeof record?.role === "string" ? [{ role: record.role, content: record.content }] : [];
		});
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		let delta: Record<string, unknown> = { role: "assistant", content: "pong" };
		if (systemText.includes(AGENT_MARKER)) {
			const tools = Array.isArray(body?.tools) ? body.tools : [];
			this.runTurnTools.push(tools.map(tool => String(recordOf(recordOf(tool)?.function)?.name ?? "")));
			const lastUser = messages.findLast(message => message.role === "user");
			if (messages.at(-1)?.role === "tool") {
				delta = { role: "assistant", content: "done" };
			} else if (messageText(lastUser?.content).includes(LOAD_TASK)) {
				const name = createMCPToolName("alpha", LOADER_TOOL);
				delta = {
					role: "assistant",
					tool_calls: [{ index: 0, id: "call_load", type: "function", function: { name, arguments: "{}" } }],
				};
			}
		}
		const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
		const finish = "tool_calls" in delta ? "tool_calls" : "stop";
		const frames = [
			{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
			{ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
			{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		];
		const stream = `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
		return new Response(stream, { headers: { "content-type": "text/event-stream" } });
	}
}

describe("a parked subagent's MCP tool view", () => {
	const releases: Array<() => unknown> = [];
	let root: string;
	let cwd: string;
	let server: ScriptedModelServer;
	let manager: MCPManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-mcp-scope-record-"));
		const created = root;
		releases.push(() => removeWithRetries(created));
		const home = path.join(root, "home");
		const agentDir = path.join(home, ".omp", "agent");
		cwd = path.join(root, "work");
		await fs.promises.mkdir(agentDir, { recursive: true });
		await fs.promises.mkdir(cwd, { recursive: true });
		// Workers read these at start-up, so they are set before any pool spawns one.
		const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		releases.push(() => {
			for (const key of ENV_KEYS) setEnv(key, savedEnv[key]);
			__resetDirsFromEnvForTests();
		});
		setEnv("HOME", home);
		setEnv("PI_CODING_AGENT_DIR", agentDir);
		setEnv("OMP_PROFILE", undefined);
		setEnv("PI_PROFILE", undefined);
		__resetDirsFromEnvForTests();
		releases.push(() => {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
			AgentStorage.close();
			closeModelCache();
		});
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();

		const modelServer = new ScriptedModelServer();
		server = modelServer;
		releases.push(() => modelServer.stop());
		const modelsPath = await server.writeModelsYml(agentDir);
		const auth = createInMemoryAuthStorage();
		authStorage = auth;
		releases.push(() => auth.close());
		modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();

		const mcp = new MCPManager(cwd);
		manager = mcp;
		releases.push(() => mcp.disconnectAll());
		await manager.connectServers({ alpha: fixtureServer("alpha"), beta: fixtureServer("beta") }, {}, undefined, 0);
	}, 60_000);

	afterEach(() => releaseAll(releases), 60_000);

	/** Settings of the subagent's run, which a cold revive's factory also takes. */
	function runSettings(): Settings {
		return Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"task.completionProbe": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"async.enabled": false,
			// Every tool top-level, so each request lists the MCP tools the session offers, not xd:// devices.
			"tools.xdev": false,
			modelRoles: { default: MODEL },
		});
	}

	/** A pool that homes every subagent in a worker, removed after the test. */
	function useWorkerPool(): SubagentWorkerPool {
		const pool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000 },
		});
		setSubagentWorkerPoolForTests(pool);
		releases.push(() => {
			setSubagentWorkerPoolForTests(undefined);
			return pool.dispose();
		});
		return pool;
	}

	/** The subagent's run: its call loads alpha's extra tool into its own view. */
	function spawnScopedLoad(settings: Settings) {
		return runSubprocess({
			cwd,
			agent: AGENT,
			task: LOAD_TASK,
			index: 0,
			id: AGENT_ID,
			description: "scoped load",
			modelOverride: MODEL,
			// The run's result is its last reply: no `yield` tool to call.
			structured: false,
			settings,
			authStorage,
			modelRegistry,
			artifactsDir: path.join(root, "artifacts"),
			enableLsp: false,
			enableMCP: true,
			mcpManager: manager,
			taskDepth: 0,
		});
	}

	/** Parks the subagent and checks that its record holds the tools its view saw. */
	async function parkWithGrants(): Promise<void> {
		await AgentLifecycleManager.global().park(AGENT_ID);
		const parked = AgentRegistry.global().get(AGENT_ID);
		expect(parked?.status).toBe("parked");
		expect(parked?.history?.mcpToolGrants).toEqual([
			{ server: "alpha", tool: LOADED_TOOL, entry: expect.any(Number), issuer: expect.any(String) },
		]);
	}

	/** While the subagent is parked, the owner loads a tool only the owner sees. */
	async function ownerLoadsBeta(): Promise<void> {
		await findTool(manager.getTools(), LOADER_TOOL, "beta").execute!("owner-load", {}, undefined, ctx);
		expect(serverToolNames(manager.getTools())).toContain(`beta:${LOADED_TOOL}`);
	}

	/** Revives agent `id` for a follow-up and checks it offers its model exactly the tools its view had at the park. */
	async function followUpSeesItsOwnTools(id = AGENT_ID): Promise<void> {
		const followUp = await runSubagentFollowUpTurn({
			id,
			agent: AGENT,
			message: "again",
			structured: false,
			storeMaskCwd: cwd,
		});
		expect(followUp.error).toBeUndefined();
		expect(followUp.output).toBe("pong");
		const revivedTools = server.runTurnTools.at(-1);
		expect(revivedTools).toContain(createMCPToolName("alpha", LOADED_TOOL));
		expect(revivedTools).not.toContain(createMCPToolName("beta", LOADED_TOOL));
	}

	/** Installs the cold reviver main.ts installs: a revive whose parent is the root takes the process-global manager. */
	function useColdReviver(settings: Settings): void {
		MCPManager.setInstance(manager);
		releases.push(() => MCPManager.setInstance(undefined));
		const rootModel = modelRegistry.find("fake", "fake-model");
		if (!rootModel) throw new Error("fake model missing from the registry");
		const rootSession = new AgentSession({
			agent: new Agent({ initialState: { model: rootModel, systemPrompt: ["root"], tools: [] }, convertToLlm }),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			modelRegistry,
			agentId: MAIN_AGENT_ID,
		});
		releases.push(() => rootSession.dispose());
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: rootSession,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			}),
			() => 0,
		);
	}

	it.each(["the main thread", "a worker"] as const)(
		"a spawn's record keeps its grants and a revive takes them, on %s",
		async placement => {
			if (placement === "a worker") useWorkerPool();
			releases.push(() => AgentLifecycleManager.global().dispose());

			const result = await spawnScopedLoad(runSettings());
			expect(result.error).toBeUndefined();
			expect(result.output).toBe("done");
			// A worker-homed session reaches main as its mirror: the worker's follower spoke through mcp-remote.
			expect(AgentRegistry.global().get(AGENT_ID)?.session instanceof RemoteAgentSession).toBe(
				placement === "a worker",
			);

			await parkWithGrants();
			await ownerLoadsBeta();
			await followUpSeesItsOwnTools();
		},
		120_000,
	);

	it.each(["a new worker", "the main thread"] as const)(
		"a cold revive from the record, after the parked subagent's worker exited, takes its grants, in %s",
		async placement => {
			const pool = useWorkerPool();
			releases.push(() => AgentLifecycleManager.global().dispose());
			const settings = runSettings();

			const result = await spawnScopedLoad(settings);
			expect(result.error).toBeUndefined();
			expect(result.output).toBe("done");
			const home = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!(home instanceof RemoteAgentSession)) throw new Error("expected a worker-homed subagent");

			await parkWithGrants();
			// The subagent's worker exits after the park, and its warm reviver with it: the revive is cold.
			const worker = pool.forThread(home.home);
			if (!worker) throw new Error("expected the subagent's home worker");
			worker.terminate("worker exited after the park");
			expect(worker.alive).toBe(false);
			await withTimeout(worker.ended, 5_000, `Worker ${worker.threadId} did not exit before cold tool-view revival`);
			if (placement === "the main thread") setSubagentWorkerPoolForTests(undefined);
			await ownerLoadsBeta();

			useColdReviver(settings);

			await followUpSeesItsOwnTools();
			const revived = AgentRegistry.global().get(AGENT_ID)?.session;
			if (placement === "a new worker") {
				expect(revived instanceof RemoteAgentSession && revived.home !== home.home).toBe(true);
			} else {
				expect(revived).toBeInstanceOf(AgentSession);
			}
		},
		120_000,
	);

	it("a parked /tan clone keeps its grants and its revive takes them", async () => {
		releases.push(() => AgentLifecycleManager.global().dispose());
		const jobs = new AsyncJobManager({});
		releases.push(() => jobs.dispose());
		let runClone: ((ctx: { signal: AbortSignal }) => Promise<string>) | undefined;
		let cloneId: string | undefined;
		const register = vi.spyOn(jobs, "register").mockImplementation((_type, _label, run, options) => {
			runClone = run as typeof runClone;
			cloneId = options?.agentId;
			return "tan-job";
		});
		releases.push(() => register.mockRestore());
		const sessionManager = SessionManager.create(cwd, path.join(root, "tan-parent"));
		releases.push(() => sessionManager.close());
		const settings = runSettings().overlay({ "task.enableLsp": false });
		const model = modelRegistry.find("fake", "fake-model");
		if (!model) throw new Error("fake model missing from the registry");
		// The owner's tools as the clone copies them: its prompt carries the marker, so its turns are scripted.
		const tools = ["read", ...manager.getTools().map(tool => tool.name)];
		const owner = {
			applyPendingPrompt: async (_reason: string) => {},
			model,
			modelRegistry,
			asyncJobManager: jobs,
			agent: {},
			sessionId: sessionManager.getSessionId(),
			configuredThinkingLevel: () => undefined,
			systemPrompt: [AGENT.systemPrompt],
			getActiveToolNames: () => tools,
			getEnabledToolNames: () => tools,
			getMountedXdevToolNames: () => [],
			getAgentId: () => MAIN_AGENT_ID,
			sendCustomMessage: async () => {},
			isStreaming: false,
		};
		const controller = new TanCommandController({
			session: owner,
			sessionManager,
			settings,
			mcpManager: manager,
			showStatus: () => {},
			showError: (error: string) => {
				throw new Error(error);
			},
			rebuildChatFromMessages: () => {},
		} as unknown as InteractiveModeContext);

		// The clone's call loads alpha's extra tool into its own view; its job's end parks it.
		expect(await controller.start(LOAD_TASK)).toBe(true);
		if (!runClone || !cloneId) throw new Error("/tan dispatched no clone");
		expect(await runClone({ signal: new AbortController().signal })).toBe("done");
		const parked = AgentRegistry.global().get(cloneId);
		expect(parked?.status).toBe("parked");
		expect(parked?.session).toBeNull();
		await ownerLoadsBeta();

		// A /tan clone offers its model the tools it started with until the manager's tools change; then its MCP
		// tools become its view's. Revived, it follows the manager from the view its record kept: a re-list of
		// alpha's tools must give it the tool its own call loaded, never the one the owner loaded while it was parked.
		useColdReviver(settings);
		const revived = await AgentLifecycleManager.global().ensureLive(cloneId);
		if (!(revived instanceof AgentSession)) throw new Error("expected the clone revived on the main thread");
		await manager.refreshServerTools("alpha");
		// The clone applies the change in its tool-registry queue; its follow-up turn starts after it.
		await revived.runToolRegistryMutation(async () => {});
		await followUpSeesItsOwnTools(cloneId);
	}, 120_000);
});
