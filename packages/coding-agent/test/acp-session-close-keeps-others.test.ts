import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type AgentSideConnection, type McpServer, RequestError } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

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
		}) => Promise<void>,
	): Promise<void> {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const model = createMockModel({ handler: () => ({ content: ["done"] }) });
		const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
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
		const connection = {
			sessionUpdate: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(connection, async (cwd, options) => {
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
			});
		} finally {
			await acp.dispose();
			authStorage.close();
		}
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
			await expect(acp.prompt({ sessionId: moved, prompt: [{ type: "text", text: "still there?" }] })).rejects.toThrow(
				RequestError.resourceNotFound(moved).message,
			);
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

			// The teardown waited for the open, which ended its session as the exit instead of publishing it.
			expect(opened.isDisposed).toBe(true);
			expectReleased(ownAgents);
			await expect(opening).rejects.toThrow("The ACP connection closed while the session was opening");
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
});
