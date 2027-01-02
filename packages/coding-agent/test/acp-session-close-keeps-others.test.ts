import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionWorktree from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { type AgentSideConnection, type McpServer, RequestError } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

/** An update an ACP server sends its client. */
type SessionNotification = Parameters<AgentSideConnection["sessionUpdate"]>[0];

/** A live subagent session: the lifecycle only ever disposes it. */
function liveSessionStub() {
	let disposeCalls = 0;
	const session = {
		dispose: async () => {
			disposeCalls++;
		},
	} as unknown as AgentSession;
	return { session, disposeCalls: () => disposeCalls };
}

/** A server the client declares; the rows stand in for every MCP manager's connect, so nothing is started. */
const clientServer = { name: "client-tools", command: "client-tools", args: [], env: [] } as McpServer;

/**
 * Stands in for the connect and disconnect of every MCP manager. A connect answers at once with no tools; one that
 * `holdConnect` holds answers once its manager is disconnected, as a real connect ends when `disconnectAll` stops it,
 * or on `releaseConnects`. With `connectOutlivesStop` a held connect answers only on `releaseConnects`, as one whose
 * host attach is still under way when `disconnectAll` stops it; `stopped` settles with the first manager stopped
 * while its connect is held. A disconnect that `holdDisconnect` holds waits for `releaseDisconnect`. `log` records, in
 * order, each manager a session is given (`install`, with no manager when one is taken away) and each disconnect.
 */
function fakeMcpServers(
	options: { holdConnect?: () => boolean; holdDisconnect?: () => boolean; connectOutlivesStop?: boolean } = {},
) {
	const log: Array<{ event: "install" | "disconnect"; manager: unknown }> = [];
	const connecting = Promise.withResolvers<MCPManager>();
	const stopped = Promise.withResolvers<MCPManager>();
	const disconnecting = Promise.withResolvers<void>();
	const releaseDisconnect = Promise.withResolvers<void>();
	const heldConnects = new Map<MCPManager, () => void>();
	vi.spyOn(MCPManager.prototype, "connectServers").mockImplementation(async function (this: MCPManager) {
		if (options.holdConnect?.()) {
			const answered = Promise.withResolvers<void>();
			heldConnects.set(this, answered.resolve);
			connecting.resolve(this);
			await answered.promise;
		}
		return { tools: [], errors: new Map(), connectedServers: [], exaApiKeys: [] };
	});
	const disconnectAll = MCPManager.prototype.disconnectAll;
	vi.spyOn(MCPManager.prototype, "disconnectAll").mockImplementation(async function (this: MCPManager) {
		log.push({ event: "disconnect", manager: this });
		const answer = heldConnects.get(this);
		if (answer && options.connectOutlivesStop) stopped.resolve(this);
		else answer?.();
		if (options.holdDisconnect?.()) {
			disconnecting.resolve();
			await releaseDisconnect.promise;
		}
		return disconnectAll.call(this);
	});
	const setHostMcpManager = AgentSession.prototype.setHostMcpManager;
	vi.spyOn(AgentSession.prototype, "setHostMcpManager").mockImplementation(function (
		this: AgentSession,
		...args: Parameters<AgentSession["setHostMcpManager"]>
	) {
		log.push({ event: "install", manager: args[0] });
		return setHostMcpManager.apply(this, args);
	});
	return {
		log,
		connecting: connecting.promise,
		stopped: stopped.promise,
		disconnecting: disconnecting.promise,
		releaseDisconnect: () => releaseDisconnect.resolve(),
		releaseConnects: () => {
			for (const answer of heldConnects.values()) answer();
		},
	};
}

/**
 * Stands in for the directory an ACP server looks up a stored session in, as `sessionsDir`; with `held`, each lookup
 * waits for it first. `reached(n)` settles once `n` lookups began; `began()` counts them, and `answered()` those
 * `held` let through.
 */
function storedSessionsIn(sessionsDir: string, held?: Promise<void>) {
	let began = 0;
	let answered = 0;
	const waiters: Array<{ count: number; resolve: () => void }> = [];
	vi.spyOn(SessionManager, "getDefaultSessionDirAsync").mockImplementation(async () => {
		began++;
		for (const waiter of waiters) if (began >= waiter.count) waiter.resolve();
		await held;
		answered++;
		return sessionsDir;
	});
	return {
		reached: (count: number): Promise<void> => {
			if (began >= count) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ count, resolve });
			return promise;
		},
		began: () => began,
		answered: () => answered,
	};
}

// One `omp acp` process serves every session its client opens. Dropping one of them (a close, a reload, a
// `session/new` that fails once its session is built) ends that session and the agents under it; the other
// sessions' adopted and parked agents stay theirs. Only the process exit tears every agent down.
describe("an ACP server that drops one of its sessions", () => {
	const workspace = useMockWorkspace("@omp-acp-session-drop-", "test/acp-session-close-keeps-others");

	async function withServer(
		run: (server: {
			acp: AcpAgent;
			cwd: string;
			roots: AgentSession[];
			failNextWith: (rawArgs: string[]) => void;
			/** Calls of the server's session factory so far. */
			factoryCalls: () => number;
			/** Runs `handler` on each update the server sends the client, before the client answers it. */
			onSessionUpdate: (handler: ((notification: SessionNotification) => Promise<void>) | undefined) => void;
		}) => Promise<void>,
		serverOptions: { extensions?: ExtensionFactory[] } = {},
	): Promise<void> {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const model = createMockModel({ handler: () => ({ content: ["done"] }) });
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
		// A load of a stored session restores the model its transcript names, by that name.
		const find = modelRegistry.find.bind(modelRegistry);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : find(provider, id),
		);
		const settings = quietWorkerSettings({
			"task.workerThreads": 0,
			"task.isolation.enabled": false,
			"task.enableLsp": false,
			"todo.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		});
		// Every session the server builds, also one it then discards.
		const roots: AgentSession[] = [];
		// `omp acp` builds every `session/new` with this factory; `rawArgs` are the launch flags it re-reads.
		const factoryFor = (rawArgs: string[]) =>
			createAcpSessionFactory({
				baseOptions: {
					model,
					disableExtensionDiscovery: true,
					extensions: serverOptions.extensions,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					rules: [],
					enableLsp: false,
					enableIrc: false,
					skipPythonPreflight: true,
				},
				settings,
				sessionDir: workspace.join("sessions"),
				authStorage,
				modelRegistry,
				parsedArgs: { invalidFlagValues: [] },
				rawArgs,
				createSession: async options => {
					const created = await createAgentSession(options);
					roots.push(created.session);
					return created;
				},
			});
		const factory = factoryFor([]);
		let failingRawArgs: string[] | undefined;
		let factoryCalls = 0;
		let sessionUpdateHandler: ((notification: SessionNotification) => Promise<void>) | undefined;
		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				await sessionUpdateHandler?.(notification);
			},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(connection, async (cwd, options) => {
			factoryCalls++;
			const rawArgs = failingRawArgs;
			failingRawArgs = undefined;
			return (rawArgs ? factoryFor(rawArgs) : factory)(cwd, options);
		});
		try {
			await run({
				acp,
				cwd: workspace.join("home", "work"),
				roots,
				failNextWith: rawArgs => {
					failingRawArgs = rawArgs;
				},
				factoryCalls: () => factoryCalls,
				onSessionUpdate: handler => {
					sessionUpdateHandler = handler;
				},
			});
		} finally {
			await acp.dispose();
			authStorage.close();
		}
	}

	/** A session the server stored and no longer serves: opened, prompted once (so its close keeps it), closed. */
	async function storeSession(acp: AcpAgent, cwd: string): Promise<string> {
		const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
		await acp.prompt({ sessionId, prompt: [{ type: "text", text: "remember this" }] });
		await acp.closeSession({ sessionId });
		return sessionId;
	}

	/** Gives `parent` an adopted parked agent and an adopted agent whose revived turn still runs. */
	function adoptAgentsUnder(parent: AgentSession, prefix: string) {
		const parentId = parent.getAgentId();
		if (!parentId) throw new Error("Expected an ACP session with an agent id");
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const running = liveSessionStub();
		registry.register({
			id: `${prefix}Parked`,
			displayName: `${prefix}Parked`,
			kind: "sub",
			parentId,
			session: null,
			sessionFile: workspace.join(`${prefix}Parked.jsonl`),
			status: "parked",
		});
		lifecycle.adopt(`${prefix}Parked`, { idleTtlMs: 0 });
		registry.register({
			id: `${prefix}Running`,
			displayName: `${prefix}Running`,
			kind: "sub",
			parentId,
			session: running.session,
			sessionFile: workspace.join(`${prefix}Running.jsonl`),
			status: "running",
		});
		lifecycle.adopt(`${prefix}Running`, { idleTtlMs: 0 });
		return { parked: `${prefix}Parked`, running: `${prefix}Running`, runningDisposeCalls: running.disposeCalls };
	}

	function expectKept(agents: ReturnType<typeof adoptAgentsUnder>) {
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		expect(registry.get(agents.parked)).toMatchObject({ status: "parked" });
		expect(lifecycle.has(agents.parked)).toBe(true);
		expect(registry.get(agents.running)).toMatchObject({ status: "running" });
		expect(lifecycle.has(agents.running)).toBe(true);
		expect(agents.runningDisposeCalls()).toBe(0);
	}

	function expectReleased(agents: ReturnType<typeof adoptAgentsUnder>) {
		const registry = AgentRegistry.global();
		expect(registry.get(agents.parked)).toBeUndefined();
		expect(registry.get(agents.running)).toBeUndefined();
		expect(agents.runningDisposeCalls()).toBe(1);
	}

	it("closing one session releases its own agents and keeps another session's", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const { sessionId: closed } = await acp.newSession({ cwd, mcpServers: [] });
			await acp.newSession({ cwd, mcpServers: [] });
			const [closing, staying] = roots;
			if (!closing || !staying) throw new Error("Expected two concurrent ACP sessions");
			const closingAgents = adoptAgentsUnder(closing, "Closing");
			const stayingAgents = adoptAgentsUnder(staying, "Staying");

			await acp.closeSession({ sessionId: closed });

			expect(closing.isDisposed).toBe(true);
			expectReleased(closingAgents);
			expectKept(stayingAgents);
		});
	}, 60_000);

	it("a session/new whose launch flags fail once its session is built keeps another session's agents", async () => {
		await withServer(async ({ acp, cwd, roots, failNextWith }) => {
			await acp.newSession({ cwd, mcpServers: [] });
			const [staying] = roots;
			if (!staying) throw new Error("Expected an ACP session");
			const stayingAgents = adoptAgentsUnder(staying, "Staying");

			failNextWith(["--tools", "no-such-tool"]);
			await expect(acp.newSession({ cwd, mcpServers: [] })).rejects.toThrow(/no-such-tool/);

			expect(roots[1]?.isDisposed).toBe(true);
			expectKept(stayingAgents);
		});
	}, 60_000);

	it("a session/new whose start fails once its session is built keeps another session's agents", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			await acp.newSession({ cwd, mcpServers: [] });
			const [staying] = roots;
			if (!staying) throw new Error("Expected an ACP session");
			const stayingAgents = adoptAgentsUnder(staying, "Staying");

			// A late step of `createAgentSession`, after its dispose wrapper is installed.
			vi.spyOn(AgentSession.prototype, "startMemoryBackend").mockImplementationOnce(() => {
				throw new Error("late startup failure");
			});
			await expect(acp.newSession({ cwd, mcpServers: [] })).rejects.toThrow("late startup failure");

			expectKept(stayingAgents);
		});
	}, 60_000);

	it("a session/new the server refuses after building it keeps another session's agents", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			await acp.newSession({ cwd, mcpServers: [] });
			const [staying] = roots;
			if (!staying) throw new Error("Expected an ACP session");
			const stayingAgents = adoptAgentsUnder(staying, "Staying");

			const unsupported = { type: "acp", name: "channel", id: "channel" } as unknown as McpServer;
			await expect(acp.newSession({ cwd, mcpServers: [unsupported] })).rejects.toThrow(
				"Unsupported MCP server transport",
			);

			expect(roots[1]?.isDisposed).toBe(true);
			expectKept(stayingAgents);
		});
	}, 60_000);

	it("a /move whose rollback fails ends its own session and keeps another session's agents", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const { sessionId: moved } = await acp.newSession({ cwd, mcpServers: [] });
			await acp.newSession({ cwd, mcpServers: [] });
			const [moving, staying] = roots;
			if (!moving || !staying) throw new Error("Expected two concurrent ACP sessions");
			const stayingAgents = adoptAgentsUnder(staying, "Staying");
			const target = workspace.join("home", "target");
			await fs.mkdir(target, { recursive: true });

			// The process cannot enter the target, nor go back: the move, its rollback and the re-alignment all fail.
			const chdir = vi.spyOn(process, "chdir").mockImplementation(() => {
				throw new Error("chdir denied");
			});
			vi.spyOn(SessionManager.prototype, "rollbackMove").mockRejectedValue(new Error("rollback denied"));
			try {
				await acp.prompt({ sessionId: moved, prompt: [{ type: "text", text: `/move ${target}` }] });
			} finally {
				chdir.mockRestore();
			}

			expect(moving.isDisposed).toBe(true);
			// The server no longer knows the session, as after a `session/close`: a later request on it is refused.
			await expect(
				acp.prompt({ sessionId: moved, prompt: [{ type: "text", text: "still there?" }] }),
			).rejects.toThrow(RequestError.resourceNotFound(moved).message);
			expectKept(stayingAgents);
		});
	}, 60_000);

	it("a session still opening when the connection ends is not kept, and the teardown waits for it", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			// Hold the opening session's MCP setup, the last step before the server publishes it.
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const refresh = AgentSession.prototype.refreshMCPTools;
			const held = vi.spyOn(AgentSession.prototype, "refreshMCPTools").mockImplementation(async function (
				this: AgentSession,
				...args: Parameters<AgentSession["refreshMCPTools"]>
			) {
				if (this === roots[0]) {
					reached.resolve();
					await release.promise;
				}
				return refresh.apply(this, args);
			});
			const opening = acp.newSession({ cwd, mcpServers: [] });
			opening.catch(() => {});
			await reached.promise;
			const [opened] = roots;
			if (!opened) throw new Error("Expected the opening session");
			const ownAgents = adoptAgentsUnder(opened, "Opening");

			// The connection's teardown begins while the session opens, then the open goes on.
			const teardown = acp.dispose();
			release.resolve();
			await teardown;
			held.mockRestore();

			// The teardown waited for the open, which ended its session instead of publishing it.
			expect(opened.isDisposed).toBe(true);
			expectReleased(ownAgents);
			await expect(opening).rejects.toThrow("The ACP connection closed while the session was opening");
		});
	}, 60_000);

	it("a load and a fork still preparing their stored session when the connection ends publish nothing, and the teardown waits for them", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const stored = await storeSession(acp, cwd);
			storedSessionsIn(workspace.join("sessions"));
			const before = roots.length;
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let held = 0;
			const switchSession = AgentSession.prototype.switchSession;
			// Holds each new session's switch to the stored transcript, the first step of its preparation.
			vi.spyOn(AgentSession.prototype, "switchSession").mockImplementation(async function (
				this: AgentSession,
				...args: Parameters<AgentSession["switchSession"]>
			) {
				if (roots.indexOf(this) >= before) {
					held++;
					if (held === 2) reached.resolve();
					await release.promise;
				}
				return switchSession.apply(this, args);
			});
			const opens = [
				acp.loadSession({ sessionId: stored, cwd, mcpServers: [] }),
				acp.unstable_forkSession({ sessionId: stored, cwd, mcpServers: [] }),
			];
			let settled = 0;
			for (const open of opens) {
				open.then(
					() => settled++,
					() => settled++,
				);
			}
			await reached.promise;

			let settledAtTeardown = -1;
			const teardown = acp.dispose().then(() => {
				settledAtTeardown = settled;
			});
			try {
				// A real wait, only for a teardown that does not wait for the opens: it is done within it.
				await Bun.sleep(50);
			} finally {
				release.resolve();
			}
			for (const open of opens) {
				await expect(open).rejects.toThrow("The ACP connection closed while the session was opening");
			}
			await teardown;

			// Both opens ended the session they prepared, before the teardown was done.
			expect(settledAtTeardown).toBe(opens.length);
			const prepared = roots.slice(before);
			expect(prepared).toHaveLength(opens.length);
			for (const session of prepared) expect(session.isDisposed).toBe(true);
		});
	}, 60_000);

	it("the process exit still releases every agent, also one under no session", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			await acp.newSession({ cwd, mcpServers: [] });
			const [only] = roots;
			if (!only) throw new Error("Expected an ACP session");
			const ownAgents = adoptAgentsUnder(only, "Own");
			AgentRegistry.global().register({
				id: "Unowned",
				displayName: "Unowned",
				kind: "sub",
				session: null,
				sessionFile: workspace.join("Unowned.jsonl"),
				status: "parked",
			});
			AgentLifecycleManager.global().adopt("Unowned", { idleTtlMs: 0 });

			// The connection's teardown, as the process exit runs it.
			await acp.dispose();

			expect(only.isDisposed).toBe(true);
			expectReleased(ownAgents);
			expect(AgentRegistry.global().get("Unowned")).toBeUndefined();
		});
	}, 60_000);

	/**
	 * Begins the connection's teardown while the end of `session` is held, then lets that end go on (`release`);
	 * returns whether the session had ended when the teardown was done.
	 */
	async function tearDownWhileHeld(acp: AcpAgent, session: AgentSession, release: () => void): Promise<boolean> {
		let endedAtTeardown = false;
		const teardown = acp.dispose().then(() => {
			endedAtTeardown = session.isDisposed;
		});
		try {
			// A real wait, only for a teardown that does not wait for the held end: it is done within it. Nothing
			// signals a teardown that rightly waits on.
			await Bun.sleep(50);
		} finally {
			release();
		}
		await teardown;
		return endedAtTeardown;
	}

	it("a session/close still disconnecting MCP servers when the connection ends: the teardown waits for it", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			let holding = false;
			const mcp = fakeMcpServers({ holdDisconnect: () => holding });
			const { sessionId: closed } = await acp.newSession({ cwd, mcpServers: [clientServer] });
			const [closing] = roots;
			if (!closing) throw new Error("Expected an ACP session");
			const ownAgents = adoptAgentsUnder(closing, "Closing");

			holding = true;
			const close = acp.closeSession({ sessionId: closed });
			await mcp.disconnecting;
			holding = false;
			const endedAtTeardown = await tearDownWhileHeld(acp, closing, mcp.releaseDisconnect);
			await close;

			// The close was part of the teardown's work, so the session had ended when the teardown was done.
			expect(endedAtTeardown).toBe(true);
			expectReleased(ownAgents);
		});
	}, 60_000);

	it("a /move rollback still disconnecting MCP servers when the connection ends: the teardown waits for it", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			let holding = false;
			const mcp = fakeMcpServers({ holdDisconnect: () => holding });
			const { sessionId: moved } = await acp.newSession({ cwd, mcpServers: [clientServer] });
			const [moving] = roots;
			if (!moving) throw new Error("Expected an ACP session");
			const ownAgents = adoptAgentsUnder(moving, "Moving");
			const target = workspace.join("home", "target");
			await fs.mkdir(target, { recursive: true });
			// The process cannot enter the target, nor go back: the move ends its session.
			const chdir = vi.spyOn(process, "chdir").mockImplementation(() => {
				throw new Error("chdir denied");
			});
			vi.spyOn(SessionManager.prototype, "rollbackMove").mockRejectedValue(new Error("rollback denied"));

			holding = true;
			const prompt = acp.prompt({ sessionId: moved, prompt: [{ type: "text", text: `/move ${target}` }] });
			prompt.catch(() => {});
			try {
				await mcp.disconnecting;
			} finally {
				holding = false;
				chdir.mockRestore();
			}
			const endedAtTeardown = await tearDownWhileHeld(acp, moving, mcp.releaseDisconnect);
			await prompt.catch(() => {});

			expect(endedAtTeardown).toBe(true);
			expectReleased(ownAgents);
		});
	}, 60_000);

	it("a /move a session_start handler sends whose rollback fails ends that session before it is published", async () => {
		let startupInput: string | undefined;
		let denyChdir = false;
		// Sends its input from the `session_start` of the next session the server opens.
		const sendOnStart: ExtensionFactory = pi => {
			pi.on("session_start", async () => {
				const text = startupInput;
				startupInput = undefined;
				if (!text) return;
				denyChdir = true;
				try {
					await pi.sendUserInput(text);
				} finally {
					denyChdir = false;
				}
			});
		};
		await withServer(
			async ({ acp, cwd, roots }) => {
				await acp.newSession({ cwd, mcpServers: [] });
				const [staying] = roots;
				if (!staying) throw new Error("Expected an ACP session");
				const stayingAgents = adoptAgentsUnder(staying, "Staying");
				const target = workspace.join("home", "target");
				await fs.mkdir(target, { recursive: true });
				const chdir = process.chdir.bind(process);
				vi.spyOn(process, "chdir").mockImplementation(directory => {
					if (denyChdir) throw new Error("chdir denied");
					chdir(directory);
				});
				const rollbackMove = vi
					.spyOn(SessionManager.prototype, "rollbackMove")
					.mockRejectedValue(new Error("rollback denied"));

				startupInput = `/move ${target}`;
				await expect(acp.newSession({ cwd, mcpServers: [] })).rejects.toThrow(
					"The ACP session ended while it was opening",
				);

				expect(rollbackMove).toHaveBeenCalledTimes(1);
				expect(roots[1]?.isDisposed).toBe(true);
				expectKept(stayingAgents);
			},
			{ extensions: [sendOnStart] },
		);
	}, 60_000);

	it("a load, resume or fork still looking up its stored session when the connection ends starts no session", async () => {
		await withServer(async ({ acp, cwd, factoryCalls }) => {
			const stored = await storeSession(acp, cwd);
			const lookupHeld = Promise.withResolvers<void>();
			const lookups = storedSessionsIn(workspace.join("sessions"), lookupHeld.promise);
			const callsBefore = factoryCalls();
			const opens = [
				acp.loadSession({ sessionId: stored, cwd, mcpServers: [] }),
				acp.resumeSession({ sessionId: stored, cwd, mcpServers: [] }),
				acp.unstable_forkSession({ sessionId: stored, cwd, mcpServers: [] }),
			];
			for (const open of opens) open.catch(() => {});
			await lookups.reached(opens.length);

			let answeredAtTeardown = -1;
			let beganAtTeardown = -1;
			const teardown = acp.dispose().then(() => {
				answeredAtTeardown = lookups.answered();
				beganAtTeardown = lookups.began();
			});
			try {
				// A real wait, only for a teardown that does not wait for the lookups: it is done within it.
				await Bun.sleep(50);
			} finally {
				lookupHeld.resolve();
			}
			for (const open of opens) {
				await expect(open).rejects.toThrow("The ACP connection closed while the session was opening");
			}
			await teardown;

			// The teardown waited for every lookup (an open may look in more than one place), and no open started a
			// session once it had begun.
			expect(beganAtTeardown).toBeGreaterThanOrEqual(opens.length);
			expect(answeredAtTeardown).toBe(beganAtTeardown);
			expect(factoryCalls()).toBe(callsBefore);
			// Nor does an open that arrives after it began, which does not even look its session up.
			await expect(acp.newSession({ cwd, mcpServers: [] })).rejects.toThrow(
				"The ACP connection closed while the session was opening",
			);
			await expect(acp.loadSession({ sessionId: stored, cwd, mcpServers: [] })).rejects.toThrow(
				"The ACP connection closed while the session was opening",
			);
			expect(lookups.began()).toBe(beganAtTeardown);
			expect(factoryCalls()).toBe(callsBefore);
		});
	}, 60_000);

	it("a session/close while a load reconfigures its MCP servers disconnects the servers that load gives it", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			let holding = false;
			const mcp = fakeMcpServers({ holdConnect: () => holding });
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");

			holding = true;
			const loading = acp.loadSession({ sessionId, cwd, mcpServers: [clientServer] });
			loading.catch(() => {});
			const candidate = await mcp.connecting;
			holding = false;
			// The close stops the connects rather than wait them out; a close that leaves them running lets them
			// answer only now.
			await acp.closeSession({ sessionId });
			mcp.releaseConnects();
			await loading.catch(() => {});

			expect(session.isDisposed).toBe(true);
			// Whatever the load gave the session was disconnected after it was given.
			expect(mcp.log.filter(entry => entry.manager === candidate).at(-1)?.event).toBe("disconnect");
			// The load answers as for a session the server no longer serves.
			await expect(loading).rejects.toThrow(RequestError.resourceNotFound(sessionId).message);
		});
	}, 60_000);

	it("two loads of one stored session at once serve one session and end the other", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const stored = await storeSession(acp, cwd);
			storedSessionsIn(workspace.join("sessions"));
			const before = roots.length;

			const loads = await Promise.allSettled([
				acp.loadSession({ sessionId: stored, cwd, mcpServers: [] }),
				acp.loadSession({ sessionId: stored, cwd, mcpServers: [] }),
			]);

			const loaded = roots.slice(before);
			expect(loaded).toHaveLength(2);
			const outcomes = loads.map(load => (load.status === "fulfilled" ? "served" : String(load.reason))).sort();
			expect(outcomes).toEqual([`Error: ACP session ${stored} was opened by another request meanwhile`, "served"]);
			// The refused load's session ended; a close of the handle ends the one the server serves.
			await acp.closeSession({ sessionId: stored });
			for (const session of loaded) expect(session.isDisposed).toBe(true);
		});
	}, 60_000);

	it("a session opening with MCP servers still connecting when the connection ends: the teardown stops the connects", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			// Every connect holds until its manager is disconnected: only a stop answers it.
			const mcp = fakeMcpServers({ holdConnect: () => true });
			const opening = acp.newSession({ cwd, mcpServers: [clientServer] });
			opening.catch(() => {});
			const candidate = await mcp.connecting;
			const [opened] = roots;
			if (!opened) throw new Error("Expected the opening session");

			// A teardown that waits the connects out does not end here.
			await acp.dispose();

			await expect(opening).rejects.toThrow("The ACP connection closed while the session was opening");
			expect(opened.isDisposed).toBe(true);
			// The connects were stopped before they answered, and what the open then gave the session was disconnected.
			const events = mcp.log.filter(entry => entry.manager === candidate).map(entry => entry.event);
			expect(events[0]).toBe("disconnect");
			expect(events.at(-1)).toBe("disconnect");
		});
	}, 60_000);

	it("a losing load whose session_start moves its session leaves the handle where the winning load's start moved it, also once the winning load closed", async () => {
		let opened: AgentSession[] = [];
		// The next `movesOnStart` sessions to start each move to a new durable session; `holdStart` holds the first.
		let movesOnStart = 0;
		let holdStart: Promise<void> | undefined;
		const startHeld = Promise.withResolvers<void>();
		const moveOnStart: ExtensionFactory = pi => {
			pi.on("session_start", async () => {
				if (movesOnStart === 0) return;
				movesOnStart--;
				const own = opened.at(-1);
				if (!own) throw new Error("Expected the starting session");
				const held = holdStart;
				holdStart = undefined;
				if (held) {
					startHeld.resolve();
					await held;
				}
				// As extension ctx.newSession does: the session goes on under a new durable id, with a conversation.
				await own.newSession();
				own.sessionManager.appendMessage({ role: "user", content: "moved here", timestamp: Date.now() });
				await own.sessionManager.ensureOnDisk();
				await own.sessionManager.flush();
			});
		};
		await withServer(
			async ({ acp, cwd, roots }) => {
				opened = roots;
				const stored = await storeSession(acp, cwd);
				storedSessionsIn(workspace.join("sessions"));
				const releaseLoser = Promise.withResolvers<void>();
				holdStart = releaseLoser.promise;
				movesOnStart = 2;

				const losing = acp.loadSession({ sessionId: stored, cwd, mcpServers: [] });
				losing.catch(() => {});
				await startHeld.promise;
				const loser = roots.at(-1);
				await acp.loadSession({ sessionId: stored, cwd, mcpServers: [] });
				const winner = roots.at(-1);
				if (!loser || !winner || loser === winner) throw new Error("Expected two loaded sessions");
				const winnerMovedTo = winner.sessionId;
				expect(winnerMovedTo).not.toBe(stored);
				// The winning load's session closes while the losing load still starts: no record serves the handle, and
				// the stored session the losing load looked up is not where the handle points now.
				await acp.closeSession({ sessionId: stored });
				releaseLoser.resolve();
				await expect(losing).rejects.toThrow(`ACP session ${stored} was opened by another request meanwhile`);
				expect(loser.isDisposed).toBe(true);

				// Loading the handle reopens the conversation the winning load's session went on under.
				await acp.loadSession({ sessionId: stored, cwd, mcpServers: [] });
				expect(roots.at(-1)?.sessionId).toBe(winnerMovedTo);
			},
			{ extensions: [moveOnStart] },
		);
	}, 60_000);

	it("a /move rollback still recovering when the connection ends: the session ends after the recovery", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const { sessionId: moved } = await acp.newSession({ cwd, mcpServers: [] });
			const [moving] = roots;
			if (!moving) throw new Error("Expected an ACP session");
			const target = workspace.join("home", "target");
			await fs.mkdir(target, { recursive: true });
			const rollbackReached = Promise.withResolvers<void>();
			const releaseRollback = Promise.withResolvers<void>();
			let rollbackFailed = false;
			let recovered = false;
			let disposedAtRecovery: boolean | undefined;
			// The process cannot enter the target, nor go back: the move fails, its rollback fails once released, and
			// the recovery that re-aligns the workspace after it fails too.
			const chdir = vi.spyOn(process, "chdir").mockImplementation(() => {
				if (rollbackFailed && !recovered) {
					recovered = true;
					disposedAtRecovery = moving.isDisposed;
				}
				throw new Error("chdir denied");
			});
			vi.spyOn(SessionManager.prototype, "rollbackMove").mockImplementation(async () => {
				rollbackReached.resolve();
				await releaseRollback.promise;
				rollbackFailed = true;
				throw new Error("rollback denied");
			});

			try {
				const prompt = acp.prompt({ sessionId: moved, prompt: [{ type: "text", text: `/move ${target}` }] });
				prompt.catch(() => {});
				await rollbackReached.promise;
				let recoveredAtTeardown = false;
				const teardown = acp.dispose().then(() => {
					recoveredAtTeardown = recovered;
				});
				try {
					// A real wait, only for a teardown that does not wait for the command's workspace change: it is done
					// within it. Nothing signals a teardown that rightly waits on.
					await Bun.sleep(50);
				} finally {
					releaseRollback.resolve();
				}
				await teardown;
				await prompt.catch(() => {});

				// The session ended only after the command's recovery, which ran on the live session.
				expect(recoveredAtTeardown).toBe(true);
				expect(disposedAtRecovery).toBe(false);
				expect(moving.isDisposed).toBe(true);
			} finally {
				chdir.mockRestore();
			}
		});
	}, 60_000);

	it("a session/close while a load's MCP connect outlives its stop: the load installs nothing, and the close waits for its cleanup", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			let holding = false;
			const mcp = fakeMcpServers({ holdConnect: () => holding, connectOutlivesStop: true });
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");

			holding = true;
			const loading = acp.loadSession({ sessionId, cwd, mcpServers: [clientServer] });
			loading.catch(() => {});
			const candidate = await mcp.connecting;
			holding = false;
			let connectAnswered = false;
			const closedAfterAnswer = acp.closeSession({ sessionId }).then(() => connectAnswered);
			// The close stopped the connect, which goes on until its attach answers.
			expect(await mcp.stopped).toBe(candidate);
			try {
				// A real wait, only for a close that does not wait for the stopped connect's cleanup: it ends within it.
				await Bun.sleep(50);
			} finally {
				connectAnswered = true;
				mcp.releaseConnects();
			}

			expect(await closedAfterAnswer).toBe(true);
			await expect(loading).rejects.toThrow(RequestError.resourceNotFound(sessionId).message);
			expect(session.isDisposed).toBe(true);
			// The session was never given what the stopped connect opened, and that was disconnected once it answered.
			const events = mcp.log.filter(entry => entry.manager === candidate).map(entry => entry.event);
			expect(events).not.toContain("install");
			expect(events.at(-1)).toBe("disconnect");
		});
	}, 60_000);

	it("a load still replaying history the client does not read answers as for a closed session once its session closes, and the teardown does not wait for the send", async () => {
		await withServer(async ({ acp, cwd, onSessionUpdate }) => {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			await acp.prompt({ sessionId, prompt: [{ type: "text", text: "remember this" }] });
			const replaying = Promise.withResolvers<void>();
			let closed = false;
			let replayedAfterClose = 0;
			// The client reads nothing after the first history message the load replays: that send never settles.
			onSessionUpdate(async notification => {
				const kind = notification.update.sessionUpdate;
				if (kind !== "user_message_chunk" && kind !== "agent_message_chunk") return;
				if (closed) {
					replayedAfterClose++;
					return;
				}
				replaying.resolve();
				await Promise.withResolvers<void>().promise;
			});

			const loading = acp.loadSession({ sessionId, cwd, mcpServers: [] });
			const outcome = loading.then(
				() => "served",
				(error: unknown) => String(error),
			);
			await replaying.promise;
			await acp.closeSession({ sessionId });
			closed = true;
			// A real wait, only for a load still waiting on the send: it has settled within the close.
			const settled = await Promise.race([outcome, Bun.sleep(50).then(() => "still waiting on the send")]);

			expect(settled).toContain(RequestError.resourceNotFound(sessionId).message);
			expect(replayedAfterClose).toBe(0);
			// Nothing the connection's teardown waits for waits on the send either.
			await acp.dispose();
		});
	}, 60_000);

	it("a load whose reply is still being prepared when its session closes answers as for a closed session", async () => {
		await withServer(async ({ acp, cwd }) => {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const preparing = Promise.withResolvers<void>();
			const releaseReply = Promise.withResolvers<void>();
			let holdNext = false;
			// Holds the next model refresh the server waits for, the one a load's reply waits for after its replay.
			vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockImplementation(async () => {
				if (!holdNext) return;
				holdNext = false;
				preparing.resolve();
				await releaseReply.promise;
			});

			holdNext = true;
			const loading = acp.loadSession({ sessionId, cwd, mcpServers: [] });
			loading.catch(() => {});
			await preparing.promise;
			// The close claims the session at once; its retirement can wait for what the load still holds.
			const closing = acp.closeSession({ sessionId });
			releaseReply.resolve();
			await closing;

			await expect(loading).rejects.toThrow(RequestError.resourceNotFound(sessionId).message);
		});
	}, 60_000);

	it("a /move an extension sends while another /move of the session still rolls back is refused, and the session ends after the first one's recovery", async () => {
		let api: Parameters<ExtensionFactory>[0] | undefined;
		const captureApi: ExtensionFactory = pi => {
			api = pi;
		};
		await withServer(
			async ({ acp, cwd, roots }) => {
				const { sessionId: moved } = await acp.newSession({ cwd, mcpServers: [] });
				const [moving] = roots;
				if (!moving || !api) throw new Error("Expected an ACP session and its extension API");
				const sendUserInput = api.sendUserInput.bind(api);
				const target = workspace.join("home", "target");
				await fs.mkdir(target, { recursive: true });
				const rollbackReached = Promise.withResolvers<void>();
				const releaseRollback = Promise.withResolvers<void>();
				let rollbackFailed = false;
				let recovered = false;
				let disposedAtRecovery: boolean | undefined;
				// As in the row above: the move fails, its rollback fails once released, and so does the recovery after it.
				const chdir = vi.spyOn(process, "chdir").mockImplementation(() => {
					if (rollbackFailed && !recovered) {
						recovered = true;
						disposedAtRecovery = moving.isDisposed;
					}
					throw new Error("chdir denied");
				});
				let rollbacks = 0;
				vi.spyOn(SessionManager.prototype, "rollbackMove").mockImplementation(async () => {
					rollbacks++;
					if (rollbacks === 1) {
						rollbackReached.resolve();
						await releaseRollback.promise;
					}
					rollbackFailed = true;
					throw new Error("rollback denied");
				});

				try {
					const prompt = acp.prompt({ sessionId: moved, prompt: [{ type: "text", text: `/move ${target}` }] });
					prompt.catch(() => {});
					await rollbackReached.promise;

					// The extension's /move starts while the first one still rolls back: the server refuses it.
					await expect(sendUserInput(`/move ${target}`)).rejects.toThrow(
						"Another /move or /wt of this session is still running",
					);
					releaseRollback.resolve();
					await prompt.catch(() => {});

					// The first /move's failure ended the session, after its recovery, which ran on the live session.
					expect(rollbacks).toBe(1);
					expect(disposedAtRecovery).toBe(false);
					expect(moving.isDisposed).toBe(true);
				} finally {
					chdir.mockRestore();
				}
			},
			{ extensions: [captureApi] },
		);
	}, 60_000);

	it("a session/close while /wt runs its post-checkout hook ends the session after the hook and the rescan it runs", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");
			const worktree = workspace.join("home", "worktree");
			await fs.mkdir(worktree, { recursive: true });
			const hookReached = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			let hookDone = false;
			let disposedAtRescan: boolean | undefined;
			// The worktree exists already; the post-checkout hook holds until released.
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockResolvedValue({
				path: worktree,
				branch: "feature",
				sourceCwd: cwd,
				baseCommit: "HEAD",
				keptChanges: false,
			});
			vi.spyOn(vcs, "runPostCheckoutHook").mockImplementation(async () => {
				hookReached.resolve();
				await releaseHook.promise;
				hookDone = true;
				return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
			});
			const rescan = session.refreshSkillsAndCommands.bind(session);
			vi.spyOn(session, "refreshSkillsAndCommands").mockImplementation(async () => {
				disposedAtRescan = session.isDisposed;
				await rescan();
			});
			const projectDir = getProjectDir();

			try {
				const prompt = acp.prompt({ sessionId, prompt: [{ type: "text", text: "/wt feature" }] });
				prompt.catch(() => {});
				await hookReached.promise;
				let hookDoneAtClose = false;
				const closing = acp.closeSession({ sessionId }).then(() => {
					hookDoneAtClose = hookDone;
				});
				try {
					// A real wait, only for a close that does not wait for the hook: it is done within it.
					await Bun.sleep(50);
				} finally {
					releaseHook.resolve();
				}
				await closing;
				await prompt.catch(() => {});

				expect(hookDoneAtClose).toBe(true);
				expect(disposedAtRescan).toBe(false);
				expect(session.isDisposed).toBe(true);
			} finally {
				setProjectDir(projectDir);
			}
		});
	}, 60_000);

	it("the connection's teardown waits for a handle write still in flight", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			await acp.newSession({ cwd, mcpServers: [] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");
			const writeHeld = Promise.withResolvers<void>();
			const releaseWrite = Promise.withResolvers<void>();
			let written = false;
			const realWrite = Bun.write.bind(Bun);
			// Holds the write of the server's handle file; every other write goes through at once.
			vi.spyOn(Bun, "write").mockImplementation(async (destination, content) => {
				const handles = String(destination).endsWith("acp-session-handles.json");
				if (handles) {
					writeHeld.resolve();
					await releaseWrite.promise;
				}
				const bytes = await realWrite(destination as string, content as string);
				if (handles) written = true;
				return bytes;
			});
			// The session goes on under a new durable id: the server records where its handle points.
			await session.newSession();
			await writeHeld.promise;

			let writtenAtTeardown = false;
			const teardown = acp.dispose().then(() => {
				writtenAtTeardown = written;
			});
			try {
				// A real wait, only for a teardown that does not wait for the handle write: it is done within it.
				await Bun.sleep(50);
			} finally {
				releaseWrite.resolve();
			}
			await teardown;

			expect(writtenAtTeardown).toBe(true);
		});
	}, 60_000);

	it("a session/close while /wt's post-checkout hook never exits stops the hook and ends the session without the rescan", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");
			const worktree = workspace.join("home", "worktree");
			await fs.mkdir(worktree, { recursive: true });
			const hookReached = Promise.withResolvers<void>();
			const hookEnded = Promise.withResolvers<void>();
			let stopped = false;
			let hookBegan = false;
			let rescans = 0;
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockResolvedValue({
				path: worktree,
				branch: "feature",
				sourceCwd: cwd,
				baseCommit: "HEAD",
				keptChanges: false,
			});
			// The hook never exits by itself: only a stop through its signal ends it.
			vi.spyOn(vcs, "runPostCheckoutHook").mockImplementation(async (_root, _head, signal) => {
				hookBegan = true;
				hookReached.resolve();
				signal?.addEventListener(
					"abort",
					() => {
						stopped = true;
						hookEnded.resolve();
					},
					{ once: true },
				);
				await hookEnded.promise;
				return { exitCode: 143, stdout: new Uint8Array(), stderr: new Uint8Array() };
			});
			const rescan = session.refreshSkillsAndCommands.bind(session);
			// The move into the worktree rescans too; only a rescan after the hook counts.
			vi.spyOn(session, "refreshSkillsAndCommands").mockImplementation(async () => {
				if (hookBegan) rescans++;
				else await rescan();
			});
			const projectDir = getProjectDir();

			try {
				const prompt = acp.prompt({ sessionId, prompt: [{ type: "text", text: "/wt feature" }] });
				prompt.catch(() => {});
				await hookReached.promise;
				const closing = acp.closeSession({ sessionId });
				// A real bound, only for a close that waits for the hook to exit by itself: the close is done well
				// within it.
				const closed = await Promise.race([closing.then(() => true), Bun.sleep(5_000).then(() => false)]);
				hookEnded.resolve();
				await closing;
				await prompt.catch(() => {});

				expect(closed).toBe(true);
				expect(stopped).toBe(true);
				expect(rescans).toBe(0);
				expect(session.isDisposed).toBe(true);
			} finally {
				hookEnded.resolve();
				setProjectDir(projectDir);
			}
		});
	}, 60_000);

	it("a session/close while /wt's summary waits on a client that reads none of it ends the session without waiting for the summary", async () => {
		await withServer(async ({ acp, cwd, roots, onSessionUpdate }) => {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");
			const worktree = workspace.join("home", "worktree");
			await fs.mkdir(worktree, { recursive: true });
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockResolvedValue({
				path: worktree,
				branch: "feature",
				sourceCwd: cwd,
				baseCommit: "HEAD",
				keptChanges: false,
			});
			vi.spyOn(vcs, "runPostCheckoutHook").mockResolvedValue({
				exitCode: 0,
				stdout: new Uint8Array(),
				stderr: new Uint8Array(),
			});
			const summaryReached = Promise.withResolvers<void>();
			const clientReads = Promise.withResolvers<void>();
			// The client reads nothing from the /wt summary on: that send settles only once the row lets it.
			onSessionUpdate(async notification => {
				const update = notification.update;
				if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return;
				if (!update.content.text.startsWith(`Moved to worktree ${worktree}`)) return;
				summaryReached.resolve();
				await clientReads.promise;
			});
			const projectDir = getProjectDir();

			try {
				const prompt = acp.prompt({ sessionId, prompt: [{ type: "text", text: "/wt feature" }] });
				prompt.catch(() => {});
				await summaryReached.promise;
				const closing = acp.closeSession({ sessionId });
				// A real bound, only for a close that waits for the summary to be read: the close is done well within
				// it.
				const closed = await Promise.race([closing.then(() => true), Bun.sleep(5_000).then(() => false)]);
				clientReads.resolve();
				await closing;
				await prompt.catch(() => {});

				expect(closed).toBe(true);
				expect(session.isDisposed).toBe(true);
			} finally {
				clientReads.resolve();
				setProjectDir(projectDir);
			}
		});
	}, 60_000);

	it("a session/close while the session goes on under a new durable session: a load during the close and one after it open the new one", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			let holding = false;
			const mcp = fakeMcpServers({ holdDisconnect: () => holding });
			const { sessionId: handle } = await acp.newSession({ cwd, mcpServers: [clientServer] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");
			await acp.prompt({ sessionId: handle, prompt: [{ type: "text", text: "remember this" }] });
			storedSessionsIn(workspace.join("sessions"));

			holding = true;
			const closing = acp.closeSession({ sessionId: handle });
			await mcp.disconnecting;
			holding = false;
			// As an extension's ctx.newSession that commits while the close runs: the session goes on under a new
			// durable id, with a conversation, and its notice finds the record no longer served.
			await session.newSession();
			session.sessionManager.appendMessage({ role: "user", content: "moved here", timestamp: Date.now() });
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const movedTo = session.sessionManager.getSessionId();
			expect(movedTo).not.toBe(handle);

			const loading = acp.loadSession({ sessionId: handle, cwd, mcpServers: [] });
			loading.catch(() => {});
			try {
				// A real wait, only for a load that does not wait for the close: it has looked the handle up within it.
				await Bun.sleep(50);
			} finally {
				mcp.releaseDisconnect();
			}
			await closing;
			await loading;
			expect(roots.at(-1)?.sessionManager.getSessionId()).toBe(movedTo);

			await acp.closeSession({ sessionId: handle });
			await acp.loadSession({ sessionId: handle, cwd, mcpServers: [] });
			expect(roots.at(-1)?.sessionManager.getSessionId()).toBe(movedTo);
		});
	}, 60_000);

	it("a load whose reply waits on a model refresh that does not settle answers as for a closed session once its session closes, and the teardown does not wait for the refresh", async () => {
		await withServer(async ({ acp, cwd }) => {
			const { sessionId } = await acp.newSession({ cwd, mcpServers: [] });
			const preparing = Promise.withResolvers<void>();
			const releaseRefresh = Promise.withResolvers<void>();
			let holdNext = false;
			// Holds the next model refresh the server waits for, the one a load's reply waits for after its replay, as
			// a provider whose catalog does not answer.
			vi.spyOn(ModelRegistry.prototype, "awaitBackgroundRefresh").mockImplementation(async () => {
				if (!holdNext) return;
				holdNext = false;
				preparing.resolve();
				await releaseRefresh.promise;
			});

			try {
				holdNext = true;
				const outcome = acp.loadSession({ sessionId, cwd, mcpServers: [] }).then(
					() => "served",
					(error: unknown) => String(error),
				);
				await preparing.promise;
				await acp.closeSession({ sessionId });
				// A real wait, only for a load still waiting on the refresh: it has settled within the close.
				const settled = await Promise.race([outcome, Bun.sleep(50).then(() => "still waiting on the refresh")]);
				expect(settled).toContain(RequestError.resourceNotFound(sessionId).message);

				// Nothing the connection's teardown waits for waits on the refresh either.
				const tornDown = await Promise.race([acp.dispose().then(() => true), Bun.sleep(5_000).then(() => false)]);
				expect(tornDown).toBe(true);
			} finally {
				releaseRefresh.resolve();
			}
		});
	}, 60_000);

	it("a cancel whose cleanup times out after its session closed and another load serves the handle leaves that load's session served", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const { sessionId: handle } = await acp.newSession({ cwd, mcpServers: [] });
			const [first] = roots;
			if (!first) throw new Error("Expected an ACP session");
			await acp.prompt({ sessionId: handle, prompt: [{ type: "text", text: "remember this" }] });
			storedSessionsIn(workspace.join("sessions"));
			acp.setCancelCleanupTimeoutForTesting(3_000);
			// A run of the session's own whose abort never ends: the cancel's cleanup times out and closes the session.
			Object.defineProperty(first, "isStreaming", { configurable: true, get: () => true });
			const abort = vi.spyOn(first, "abort").mockImplementation(() => Promise.withResolvers<void>().promise);
			let cancelled = false;
			const cancelling = acp.cancel({ sessionId: handle }).then(() => {
				cancelled = true;
			});
			// The cancel has started its abort: the session is idle again for its close.
			Reflect.deleteProperty(first, "isStreaming");
			abort.mockRestore();

			await acp.closeSession({ sessionId: handle });
			await acp.loadSession({ sessionId: handle, cwd, mcpServers: [] });
			const second = roots.at(-1);
			if (!second || second === first) throw new Error("Expected the load's own session");
			expect(cancelled).toBe(false);
			await cancelling;

			expect(second.isDisposed).toBe(false);
			await expect(
				acp.prompt({ sessionId: handle, prompt: [{ type: "text", text: "still here" }] }),
			).resolves.toMatchObject({ stopReason: "end_turn" });
		});
	}, 60_000);

	it("a session that moved to a new durable session and then began a fresh provider session keeps its handle on the moved session after its close", async () => {
		await withServer(async ({ acp, cwd, roots }) => {
			const { sessionId: handle } = await acp.newSession({ cwd, mcpServers: [] });
			const [session] = roots;
			if (!session) throw new Error("Expected an ACP session");
			await acp.prompt({ sessionId: handle, prompt: [{ type: "text", text: "remember this" }] });
			storedSessionsIn(workspace.join("sessions"));
			// As an extension's ctx.newSession: the session goes on under a new durable id, with a conversation.
			await session.newSession();
			session.sessionManager.appendMessage({ role: "user", content: "moved here", timestamp: Date.now() });
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const movedTo = session.sessionManager.getSessionId();
			// A fresh provider session: the session's provider id changes, its durable session does not.
			expect(session.freshSession()).toBeDefined();
			expect(session.sessionId).not.toBe(movedTo);

			await acp.closeSession({ sessionId: handle });
			await acp.loadSession({ sessionId: handle, cwd, mcpServers: [] });
			expect(roots.at(-1)?.sessionManager.getSessionId()).toBe(movedTo);
		});
	}, 60_000);
});
