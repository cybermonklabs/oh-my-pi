import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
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
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	createMCPProxyTools,
	type ExecutorOptions,
	followMCPTools,
	type MCPToolFollower,
	type MCPToolFollowerSession,
	type MCPToolView,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import { type McpManagerProtocol, RemoteMCPManager } from "@oh-my-pi/pi-coding-agent/thread/services/mcp-remote";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries } from "@oh-my-pi/pi-utils";
import { LATE_LOADER_TOOL, LIST_DELAY_ENV, LOADED_TOOL, LOADER_TOOL, UNLOADER_TOOL } from "./fixtures/lazy-loader-mcp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { Cleanups, runEach } from "./helpers/cleanup";
import { localSession } from "./helpers/local-session";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-loader-mcp.ts");
const TOOLS_LIST_CHANGED = "notifications/tools/list_changed";
const ctx = {} as CustomToolContext;

function mcpToolNames(tools: readonly { mcpToolName?: string }[]): string[] {
	return tools.map(tool => tool.mcpToolName ?? "");
}

function findTool(tools: readonly CustomTool[], mcpToolName: string): CustomTool {
	const tool = tools.find(candidate => candidate.mcpToolName === mcpToolName);
	if (!tool?.execute) throw new Error(`expected ${mcpToolName}`);
	return tool;
}

/** Call `mcpToolName` as the session whose view is `scope` would. */
async function callAs(manager: MCPManager, scope: string, mcpToolName: string, toolCallId: string): Promise<void> {
	await findTool(createMCPProxyTools(manager, scope), mcpToolName).execute!(toolCallId, {}, undefined, ctx);
}

function lazyLoaderConfig(env: Record<string, string> = {}): MCPStdioServerConfig {
	return { type: "stdio", command: process.execPath, args: [FIXTURE_PATH], env };
}

/** `server/tool` of the tools in `tools` that a server added while a call ran (the fixture's {@link LOADED_TOOL}). */
function loadedTools(tools: readonly { mcpServerName?: string; mcpToolName?: string }[]): string[] {
	return tools
		.filter(tool => tool.mcpToolName === LOADED_TOOL)
		.map(tool => `${tool.mcpServerName}/${tool.mcpToolName}`)
		.sort();
}

/** `server`'s `mcpToolName` among `tools`. */
function findServerTool(tools: readonly CustomTool[], server: string, mcpToolName: string): CustomTool {
	const tool = tools.find(candidate => candidate.mcpServerName === server && candidate.mcpToolName === mcpToolName);
	if (!tool?.execute) throw new Error(`expected ${server}/${mcpToolName}`);
	return tool;
}

/** Call `server`'s `mcpToolName` as the session whose view is `scope` would. */
async function callOn(
	manager: MCPManager,
	scope: string,
	server: string,
	mcpToolName: string,
	toolCallId: string,
): Promise<void> {
	await findServerTool(createMCPProxyTools(manager, scope), server, mcpToolName).execute!(
		toolCallId,
		{},
		undefined,
		ctx,
	);
}

const ALPHA_LOADED = `alpha/${LOADED_TOOL}`;
const BETA_LOADED = `beta/${LOADED_TOOL}`;
/** A scope no session opened: a view opened from it starts with no grants. */
const EMPTY_SEED = "never-opened";

/** A child session as its follower sees it: `dispose` runs each registered disposer once, as `AgentSession`'s does. */
class FollowedSession implements MCPToolFollowerSession {
	readonly #disposers: Array<() => void> = [];

	async refreshMCPTools(): Promise<void> {}

	addDisposer(dispose: () => void): void {
		this.#disposers.push(dispose);
	}

	dispose(): void {
		for (const dispose of this.#disposers.splice(0)) dispose();
	}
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
	let workDir: string;
	let manager: MCPManager;
	let ownerSnapshots: string[][];

	async function connect(env: Record<string, string> = {}, servers: readonly string[] = ["alpha"]): Promise<void> {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mcp-scope-"));
		manager = new MCPManager(workDir);
		ownerSnapshots = [];
		manager.setOnToolsChanged(tools => {
			ownerSnapshots.push(mcpToolNames(tools));
		});
		// No startup deadline: the slow-list case must not fall back to cached tools.
		await manager.connectServers(
			Object.fromEntries(servers.map(server => [server, lazyLoaderConfig(env)])),
			{},
			undefined,
			0,
		);
	}

	/** Releases of the followers and spies a case took, each run on its own before the manager disconnects. */
	const cleanups = new Cleanups();

	afterEach(
		() => runEach([() => cleanups.run(), () => manager.disconnectAll(), () => removeSyncWithRetries(workDir)]),
		30_000,
	);

	/** Follow `view` into a session of its own; teardown disposes the session unless the case did. */
	function follow(view: MCPToolView): { follower: MCPToolFollower; session: FollowedSession } {
		const follower = followMCPTools(manager, view);
		const session = new FollowedSession();
		let bound = false;
		cleanups.add(() => (bound ? session.dispose() : follower.dispose()));
		follower.bind(session);
		bound = true;
		return { follower, session };
	}

	/** The scoped tools `scope` sees once a follower reopens it from `seed` (omitted: the owner's), then closes it. */
	function reopenedFrom(scope: string, seed?: string): string[] {
		const probe = follow({ scope, seed });
		try {
			return loadedTools(probe.follower.proxyTools());
		} finally {
			probe.session.dispose();
		}
	}

	/**
	 * Where a closed `scope` is, read through reopening it: a scope in neither map opens anew, so from an empty seed
	 * it sees no scoped tool and from the owner's exactly the owner's. A scope still in `#toolScopes` ignores the
	 * seed, and one still in a set of `#scopedTools` keeps that tool.
	 */
	function whereClosed(scope: string): { fromEmptySeed: string[]; fromOwner: string[] } {
		return { fromEmptySeed: reopenedFrom(scope, EMPTY_SEED), fromOwner: reopenedFrom(scope) };
	}

	/**
	 * The scoped tools `scope`, reopened from an empty seed, sees after an untracked call to alpha's loader with
	 * `toolCallId`. The manager credits a call to the scope its `#toolCallScopes` entry names, else to the owner, so
	 * `scope` gains alpha's tool only while an entry for `toolCallId` is left.
	 */
	async function seenAfterUntrackedCall(scope: string, toolCallId: string): Promise<string[]> {
		const probe = follow({ scope, seed: EMPTY_SEED });
		try {
			await findServerTool(manager.getTools(), "alpha", LOADER_TOOL).execute!(toolCallId, {}, undefined, ctx);
			return loadedTools(manager.getTools(scope));
		} finally {
			probe.session.dispose();
		}
	}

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

	it("a disposed session's view leaves the manager, and its revive sees exactly its own tools", async () => {
		// If this regresses, the manager keeps the view of every finished subagent for the life of the process, a
		// revived subagent sees tools other than those its earlier requests were cached against, or a disposed
		// session's late call grants its tools to the owner or leaves its attribution behind.
		await connect({}, ["alpha", "beta"]);
		const tracked = vi.spyOn(manager, "trackToolCall");
		cleanups.add(() => tracked.mockRestore());
		manager.openToolScope("sibling");
		const handedOver: MCPToolGrant[][] = [];
		const s = follow({ scope: "S", onClose: grants => handedOver.push(grants) });
		await callOn(manager, "S", "alpha", LOADER_TOOL, "s-load");
		await findServerTool(manager.getTools(), "beta", LOADER_TOOL).execute!("owner-load", {}, undefined, ctx);
		// S alone sees the tool its call loaded; the owner alone sees the tool the owner's call loaded.
		expect({
			S: loadedTools(manager.getTools("S")),
			owner: loadedTools(manager.getTools()),
			sibling: loadedTools(manager.getTools("sibling")),
		}).toEqual({ S: [ALPHA_LOADED], owner: [BETA_LOADED], sibling: [] });

		// S's session is disposed: its one grant goes to the callback, and S leaves both maps. Alpha's tool, which S
		// alone saw, stays hidden from the owner and the sibling: its set stays in the map, empty.
		s.session.dispose();
		const afterClose = {
			handedOver: handedOver.map(grants => [...grants]),
			owner: loadedTools(manager.getTools()),
			sibling: loadedTools(manager.getTools("sibling")),
			S: whereClosed("S"),
		};
		// Revived from that grant: S sees its own tool and not the owner's.
		const revived = loadedTools(follow({ scope: "S", grants: handedOver[0] }).follower.proxyTools());

		// L's session is disposed while its calls are in flight: one ends after the close, one is aborted after it,
		// one is tracked before the close and starts after it, and one is tracked and never starts.
		const l = follow({ scope: "L" });
		const lLoad = findServerTool(createMCPProxyTools(manager, "L"), "alpha", LOADER_TOOL);
		const endsAfterClose = lLoad.execute!("ends-after-close", {}, undefined, ctx);
		const abort = new AbortController();
		const abortedAfterClose = lLoad.execute!("aborted-after-close", {}, undefined, ctx, abort.signal).then(
			() => "settled",
			() => "aborted",
		);
		const releaseStartsAfterClose = manager.trackToolCall("L", "starts-after-close");
		cleanups.add(releaseStartsAfterClose);
		const releaseNeverStarts = manager.trackToolCall("L", "never-starts");
		cleanups.add(releaseNeverStarts);
		l.session.dispose();
		abort.abort();
		expect(await abortedAfterClose).toBe("aborted");
		await endsAfterClose;
		await findServerTool(manager.getTools(), "alpha", LOADER_TOOL).execute!("starts-after-close", {}, undefined, ctx);
		releaseStartsAfterClose();
		releaseNeverStarts();
		// L's calls leave L in neither map and grant the owner nothing.
		const afterLateCalls = { owner: loadedTools(manager.getTools()), L: whereClosed("L") };
		// Once they settled, no call of L's keeps an entry: an untracked call with its id is the owner's.
		const lCallIds = tracked.mock.calls.filter(([scope]) => scope === "L").map(([, toolCallId]) => toolCallId);
		expect(lCallIds).toHaveLength(4);
		const stillCreditedToL: string[] = [];
		for (const toolCallId of lCallIds) {
			if ((await seenAfterUntrackedCall("L", toolCallId)).length > 0) stillCreditedToL.push(toolCallId);
		}
		const ownerAfterUntrackedCalls = loadedTools(manager.getTools());

		expect({ afterClose, revived, afterLateCalls, stillCreditedToL, ownerAfterUntrackedCalls }).toEqual({
			afterClose: {
				handedOver: [
					[{ server: "alpha", tool: LOADED_TOOL, entry: expect.any(Number), issuer: expect.any(String) }],
				],
				owner: [BETA_LOADED],
				sibling: [],
				S: { fromEmptySeed: [], fromOwner: [BETA_LOADED] },
			},
			revived: [ALPHA_LOADED],
			afterLateCalls: { owner: [BETA_LOADED], L: { fromEmptySeed: [], fromOwner: [BETA_LOADED] } },
			stillCreditedToL: [],
			ownerAfterUntrackedCalls: [ALPHA_LOADED, BETA_LOADED],
		});
	}, 60_000);
	it("a call of a view that closes and reopens while it runs grants the reopened view nothing", async () => {
		await connect();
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
		cleanups.add(() => notices.mockRestore());
		await callAs(manager, "reopened", LOADER_TOOL, "reopened-load");
		expect(reopenedMidCall).toEqual([[]]);
		// The call belongs to the view that closed: the reopened view sees only what its revive gave it.
		expect(loadedTools(manager.getTools("reopened"))).not.toContain(ALPHA_LOADED);
		expect(loadedTools(manager.getTools())).not.toContain(ALPHA_LOADED);
	}, 30_000);

	it("a revived view takes back no grant for a tool its server dropped and another session's call added again", async () => {
		await connect();
		const closes: Array<readonly MCPToolGrant[]> = [];
		const s = follow({ scope: "S", onClose: grants => closes.push(grants) });
		manager.openToolScope("sibling");

		// S's call loads the tool into S's view alone; S's session is then disposed, and S's grant is kept.
		await callAs(manager, "S", LOADER_TOOL, "s-load");
		expect(loadedTools(manager.getTools("S"))).toContain(ALPHA_LOADED);
		expect(loadedTools(manager.getTools("sibling"))).not.toContain(ALPHA_LOADED);
		s.session.dispose();
		expect(closes).toMatchObject([[{ server: "alpha", tool: LOADED_TOOL }]]);

		// While S is parked, the server drops the tool, and the sibling's call makes it add one of that name again.
		await findTool(manager.getTools(), UNLOADER_TOOL).execute!("owner-unload", {}, undefined, ctx);
		await callAs(manager, "sibling", LOADER_TOOL, "sibling-load");
		expect(loadedTools(manager.getTools("sibling"))).toContain(ALPHA_LOADED);

		// S's revive gets back none of it: the tool S was granted is gone, and the one served now is the sibling's.
		follow({ scope: "S", grants: closes[0] });
		expect(loadedTools(manager.getTools("S"))).not.toContain(ALPHA_LOADED);
		expect(loadedTools(manager.getTools("sibling"))).toContain(ALPHA_LOADED);
	}, 30_000);

	it("a manager takes back no grant another manager issued, though it names an entry of the same number", async () => {
		// If this regresses, a session revived on a manager other than the one that closed its view sees a tool that
		// only another session of that manager loaded.
		// On manager A, S's call loads the tool into S's view alone; S's view then closes, and S's grant is kept.
		await connect();
		const issuing = manager;
		const issuingDir = workDir;
		cleanups.add(() => runEach([() => issuing.disconnectAll(), () => removeSyncWithRetries(issuingDir)]));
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
		expect(loadedTools(manager.getTools("S"))).not.toContain(ALPHA_LOADED);
		expect(loadedTools(manager.getTools("sibling"))).toContain(ALPHA_LOADED);

		// B ignored the grant for its issuer alone: B's own grant of that tool names the same server, tool, and entry,
		// and B takes it back.
		manager.openToolScope("probe", "sibling");
		const [own] = manager.closeToolScope("probe");
		const [foreign] = grants;
		expect(own).toEqual({ ...foreign, issuer: expect.any(String) });
		expect(own.issuer).not.toBe(foreign.issuer);
		manager.grantToolScope("S", [own]);
		expect(loadedTools(manager.getTools("S"))).toContain(ALPHA_LOADED);
	}, 30_000);

	it("a tools change queued at dispose fetches no tools for the closed view", async () => {
		await connect();
		// The follower runs in a worker: its manager reaches main's over the link.
		const link = new InThreadManagerLink(manager);
		const session = new FollowedSession();
		const follower = followMCPTools(new RemoteMCPManager(link), { scope: "S" });
		cleanups.add(() => follower.dispose());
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

const GRANTS_MODEL = "fake/fake-model";
const GRANTS_ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const SCRIPT_ID = Bun.randomUUIDv7("hex");
/** In the subagent's system prompt only, so a request without it is never the subagent's own turn. */
const AGENT_MARKER = `omp-test-agent-${SCRIPT_ID}`;
/** A subagent's turn, by the text its last user message carries: its task, or its follow-up. */
const TURN_PATTERN = new RegExp(`omp-test-(task|follow-up)-(\\w+)-${SCRIPT_ID}`);
const GRANTS_HOOK_TIMEOUT_MS = 60_000;
const GRANTS_TEST_TIMEOUT_MS = 240_000;

function taskOf(name: string): string {
	return `omp-test-task-${name}-${SCRIPT_ID}`;
}

function answerOf(name: string): string {
	return `omp-test-answer-${name}-${SCRIPT_ID}`;
}

function followUpOf(name: string): string {
	return `omp-test-follow-up-${name}-${SCRIPT_ID}`;
}

function followedUp(name: string): string {
	return `omp-test-followed-up-${name}-${SCRIPT_ID}`;
}

interface ChatMessage {
	role: string;
	content?: unknown;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

function isChatMessage(value: unknown): value is ChatMessage {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "role") === "string";
}

/** The function names a chat-completions request body offers the model. */
function offeredToolNames(body: unknown): string[] {
	const tools: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "tools") : undefined;
	if (!Array.isArray(tools)) return [];
	return tools.flatMap(tool => {
		const fn: unknown = typeof tool === "object" && tool !== null ? Reflect.get(tool, "function") : undefined;
		const name: unknown = typeof fn === "object" && fn !== null ? Reflect.get(fn, "name") : undefined;
		return typeof name === "string" ? [name] : [];
	});
}

type ScriptedReply = { text: string } | { tool: string };

function sseChunks(reply: ScriptedReply): string {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const delta =
		"text" in reply
			? { role: "assistant", content: reply.text }
			: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: `call_${reply.tool}`,
							type: "function",
							function: { name: reply.tool, arguments: "{}" },
						},
					],
				};
	const frames = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" }] },
		{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
	];
	return `${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
}

/**
 * Scripted OpenAI-compatible model. A subagent's own turn (its system prompt carries {@link AGENT_MARKER}) is read
 * from its last messages: its task → a call to alpha's loader; that call's result → {@link answerOf} when the
 * fixture answered `ok`, else `tool failed: <result>`; its follow-up → {@link followedUp}, recording the tools the
 * request offered. Everything else → `pong`.
 */
class GrantsModelServer {
	readonly #server: Bun.Server<undefined>;
	readonly #followUpTools = new Map<string, string[]>();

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
				"        cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }",
				"",
			].join("\n"),
		);
		return file;
	}

	/** The MCP tools `name`'s follow-up request offered the model, sorted; none before that request. */
	followUpMcpTools(name: string): string[] {
		return (this.#followUpTools.get(name) ?? []).filter(tool => tool.startsWith("mcp__")).sort();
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
		const body: unknown = await request.json();
		const rawMessages: unknown =
			typeof body === "object" && body !== null ? Reflect.get(body, "messages") : undefined;
		const messages = Array.isArray(rawMessages) ? rawMessages.filter(isChatMessage) : [];
		const systemText = messages
			.filter(message => message.role === "system" || message.role === "developer")
			.map(message => messageText(message.content))
			.join("\n");
		const lastUser = messageText(messages.findLast(message => message.role === "user")?.content);
		const turn = systemText.includes(AGENT_MARKER) ? TURN_PATTERN.exec(lastUser) : null;
		let reply: ScriptedReply = { text: "pong" };
		if (turn?.[1] === "follow-up") {
			this.#followUpTools.set(turn[2]!, offeredToolNames(body));
			reply = { text: followedUp(turn[2]!) };
		} else if (turn && messages.at(-1)?.role === "tool") {
			const result = messageText(messages.at(-1)?.content).trim();
			reply = { text: result === "ok" ? answerOf(turn[2]!) : `tool failed: ${result}` };
		} else if (turn) {
			reply = { tool: `mcp__alpha_${LOADER_TOOL}` };
		}
		return new Response(sseChunks(reply), { headers: { "content-type": "text/event-stream" } });
	}
}

const GRANTS_AGENT: AgentDefinition = {
	name: "task",
	description: "MCP grants test agent",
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

/** `history.mcpToolGrants` of `id`'s registry record. */
function recordedGrants(id: string): unknown {
	const history = AgentRegistry.global().get(id)?.history;
	return history !== undefined && "mcpToolGrants" in history ? history.mcpToolGrants : undefined;
}

describe("an MCP tool scope's grants across a park", () => {
	let root: string;
	let cwd: string;
	let server: GrantsModelServer;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let settings: Settings;
	let manager: MCPManager;
	/** Each resource `beforeEach` takes, released newest first, each on its own. */
	const teardown = new Cleanups();

	beforeEach(async () => {
		const savedEnv = Object.fromEntries(GRANTS_ENV_KEYS.map(key => [key, process.env[key]]));
		teardown.add(() => {
			for (const key of GRANTS_ENV_KEYS) setEnv(key, savedEnv[key]);
			__resetDirsFromEnvForTests();
		});
		root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-mcp-scope-grants-"));
		teardown.add(() => removeWithRetries(root));
		const home = path.join(root, "home");
		const agentDir = path.join(home, ".omp", "agent");
		cwd = path.join(root, "work");
		await fs.promises.mkdir(agentDir, { recursive: true });
		await fs.promises.mkdir(cwd, { recursive: true });
		// Workers read these at start-up, so set them before the pool spawns one.
		setEnv("HOME", home);
		setEnv("PI_CODING_AGENT_DIR", agentDir);
		setEnv("OMP_PROFILE", undefined);
		setEnv("PI_PROFILE", undefined);
		__resetDirsFromEnvForTests();
		AgentRegistry.resetGlobalForTests();
		teardown.add(() => AgentRegistry.resetGlobalForTests());
		AgentLifecycleManager.resetGlobalForTests();
		teardown.add(() => AgentLifecycleManager.resetGlobalForTests());
		IrcBus.resetGlobalForTests();
		teardown.add(() => IrcBus.resetGlobalForTests());
		teardown.add(() => AgentStorage.close());
		teardown.add(() => closeModelCache());

		server = new GrantsModelServer();
		teardown.add(() => server.stop());
		const modelsPath = await server.writeModelsYml(agentDir);
		authStorage = createInMemoryAuthStorage();
		teardown.add(() => authStorage.close());
		modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();
		settings = Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"task.completionProbe": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			// MCP tools top-level, as functions the scripted model calls, rather than `xd://` devices.
			"tools.xdev": false,
			"async.enabled": false,
			modelRoles: { default: GRANTS_MODEL },
		});
		// Every run whose storage crosses the worker boundary goes to the pool's one worker.
		const pool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000 },
		});
		teardown.add(() => pool.dispose());
		setSubagentWorkerPoolForTests(pool);
		teardown.add(() => setSubagentWorkerPoolForTests(undefined));
		manager = new MCPManager(cwd);
		teardown.add(() => manager.disconnectAll());
		await manager.connectServers({ alpha: lazyLoaderConfig() }, {}, undefined, 0);
		teardown.add(() => AgentLifecycleManager.global().dispose());
	}, GRANTS_HOOK_TIMEOUT_MS);

	afterEach(() => teardown.run(), GRANTS_HOOK_TIMEOUT_MS);

	function runOptions(name: string, extra: Partial<ExecutorOptions>): ExecutorOptions {
		return {
			cwd,
			agent: GRANTS_AGENT,
			task: taskOf(name),
			index: 0,
			id: name,
			description: `MCP grants ${name}`,
			modelOverride: GRANTS_MODEL,
			structured: false,
			settings,
			authStorage,
			modelRegistry,
			costGate: new CostGate(settings, 0, () => {}),
			eventBus: new EventBus(),
			artifactsDir: path.join(root, "artifacts"),
			enableLsp: false,
			enableMCP: true,
			mcpManager: manager,
			taskDepth: 0,
			...extra,
		};
	}

	/**
	 * Run `name`, whose one MCP call loads alpha's tool into its view, on `home`; park it; then revive it with a
	 * follow-up. Returns the grants its record holds after the park and the MCP tools its revived turn offered.
	 */
	async function parkAndRevive(
		name: string,
		home: "main" | "worker",
		extra: Partial<ExecutorOptions> = {},
	): Promise<{ recordedGrants: unknown; revivedMcpTools: string[] }> {
		const result = await runSubprocess(runOptions(name, extra));
		expect(result.error ?? result.output).toBe(answerOf(name));
		const live = AgentRegistry.global().get(name)?.session;
		expect({
			home: live instanceof RemoteAgentSession ? "worker" : live instanceof AgentSession ? "main" : "none",
		}).toEqual({
			home,
		});
		await AgentLifecycleManager.global().park(name);
		const recorded = recordedGrants(name);
		const followUp = await runSubagentFollowUpTurn({
			id: name,
			agent: GRANTS_AGENT,
			message: followUpOf(name),
			structured: false,
			storeMaskCwd: cwd,
		});
		expect(followUp.error ?? followUp.output).toBe(followedUp(name));
		return { recordedGrants: recorded, revivedMcpTools: server.followUpMcpTools(name) };
	}

	it(
		"a spawn's record keeps its grants and a revive takes them",
		async () => {
			// If this regresses, a parked subagent's revive loses the MCP tools its own calls loaded (once its view
			// leaves the manager at park), so its next request offers other tools than its cached prefix holds.
			const inline = await parkAndRevive("Inline", "main", { sessionStorage: new MemorySessionStorage() });
			const onWorker = await parkAndRevive("OnWorker", "worker");
			const ownView = {
				recordedGrants: [
					{ server: "alpha", tool: LOADED_TOOL, entry: expect.any(Number), issuer: expect.any(String) },
				],
				revivedMcpTools: [
					`mcp__alpha_${LOADED_TOOL}`,
					`mcp__alpha_${LOADER_TOOL}`,
					`mcp__alpha_${LATE_LOADER_TOOL}`,
					`mcp__alpha_${UNLOADER_TOOL}`,
				].sort(),
			};
			expect({ inline, onWorker }).toEqual({ inline: ownView, onWorker: ownView });
		},
		GRANTS_TEST_TIMEOUT_MS,
	);
	it("a parked /tan revives with the tools its own view had, not the owner's", async () => {
		await manager.connectServers({ beta: lazyLoaderConfig() }, {}, undefined, 0);
		setSubagentWorkerPoolForTests(undefined);
		const model = modelRegistry.find("fake", "fake-model");
		if (!model) throw new Error(`expected ${GRANTS_MODEL} in the model registry`);
		const tanSettings = Settings.isolated({
			"async.enabled": true,
			"task.agentIdleTtlMs": 0,
			"task.enableLsp": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"tools.xdev": false,
			modelRoles: { default: GRANTS_MODEL },
		});
		// The interactive session `/tan` runs in: it owns the manager and offers the owner's MCP tools.
		const { session: owner } = await createAgentSession({
			cwd,
			authStorage,
			modelRegistry,
			model,
			settings: tanSettings,
			sessionManager: SessionManager.create(cwd, path.join(root, "sessions")),
			systemPrompt: [GRANTS_AGENT.systemPrompt],
			toolNames: ["read"],
			mcpManager: manager,
			mcpTools: manager.getTools(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			enableLsp: false,
			hasUI: false,
		});
		teardown.add(() => owner.dispose());
		teardown.add(() => MCPManager.resetForTests());
		const jobs = owner.asyncJobManager;
		if (!jobs) throw new Error("expected the owner's async job manager");
		let runJob: (() => Promise<unknown>) | undefined;
		let tanId: string | undefined;
		const register = vi.spyOn(jobs, "register").mockImplementation((_type, _label, run, options) => {
			tanId = options?.agentId;
			runJob = () =>
				run({
					jobId: "tan-job",
					signal: new AbortController().signal,
					reportProgress: async () => {},
					markRunning: () => {},
				});
			return "tan-job";
		});
		teardown.add(() => register.mockRestore());
		// Cold revive is how a parked /tan comes back: from its transcript, bound to the owner.
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: owner,
				authStorage,
				modelRegistry,
				settings: tanSettings,
				enableLsp: false,
				mcpManager: () => manager,
			}),
			() => 0,
		);
		const context = {
			session: owner,
			sessionManager: owner.sessionManager,
			settings: tanSettings,
			mcpManager: manager,
			showError: (message: string) => {
				throw new Error(message);
			},
			showWarning: () => {},
			showStatus: () => {},
			showHookConfirm: async () => true,
			rebuildChatFromMessages: () => {},
		} as unknown as InteractiveModeContext;

		// The tan's call loads alpha's extra tool into its own view; the tan then finishes and parks.
		expect(await new TanCommandController(context).start(taskOf("Tan"))).toBe(true);
		if (!runJob || !tanId) throw new Error("expected /tan to register its job");
		expect(await runJob()).toBe(answerOf("Tan"));
		expect(AgentRegistry.global().get(tanId)?.status).toBe("parked");

		// While it is parked, the owner loads a tool only the owner sees.
		await findServerTool(manager.getTools(), "beta", LOADER_TOOL).execute!("owner-load", {}, undefined, ctx);
		expect(loadedTools(manager.getTools())).toContain(BETA_LOADED);

		// Woken, it holds the MCP tools its own view had at the park: its tool, not the owner's. This reads the
		// session's tools, not its request list: a cold revive presents only the tools its transcript's
		// `session_init` names, written before any call loaded one, so neither extra tool reaches a request.
		const revived = localSession(await AgentLifecycleManager.global().ensureLive(tanId));
		expect(revived.getToolByName(createMCPToolName("alpha", LOADED_TOOL))).toBeDefined();
		expect(revived.getToolByName(createMCPToolName("beta", LOADED_TOOL))).toBeUndefined();
	}, 120_000);
});
