/**
 * A lazy MCP loader adds a tool while its call runs and announces it before it replies, so its result tells the
 * model the tool is there. The model's next request must then offer that tool: one without it makes the model
 * call a tool its request does not declare, or retry the load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { followMCPTools, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { __resetDirsFromEnvForTests, removeWithRetries } from "@oh-my-pi/pi-utils";
import { LOADED_TOOL, LOADER_TOOL } from "./fixtures/lazy-loader-mcp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "lazy-loader-mcp.ts");
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const MODEL = "fake/fake-model";
/** Sentinels no other prompt text contains: the session's own turns carry the marker, its task the load. */
const SCRIPT_ID = Bun.randomUUIDv7("hex");
const AGENT_MARKER = `omp-test-agent-${SCRIPT_ID}`;
const LOAD_TASK = `omp-test-scripted-load-${SCRIPT_ID}`;
const LOADED_WIRE_NAME = createMCPToolName("alpha", LOADED_TOOL);

const AGENT: AgentDefinition = {
	name: "task",
	description: "MCP loader test agent",
	systemPrompt: `You are a test agent (${AGENT_MARKER}).`,
	source: "bundled",
	tools: ["read"],
};

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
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
 * OpenAI-compatible model that scripts only the session's own turns: the load task calls alpha's loader, a
 * tool result is answered `done`. It keeps the tools offered by the request that follows the loader's result.
 */
class ScriptedModelServer {
	readonly #server: Bun.Server<undefined>;
	/** Tool names of each request that carried the loader's result. */
	readonly afterLoadTools: string[][] = [];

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
			const lastUser = messages.findLast(message => message.role === "user");
			if (messages.at(-1)?.role === "tool") {
				const tools = Array.isArray(body?.tools) ? body.tools : [];
				this.afterLoadTools.push(tools.map(tool => String(recordOf(recordOf(tool)?.function)?.name ?? "")));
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

describe("the request after a lazy MCP loader's call", () => {
	const releases: Array<() => unknown> = [];
	let root: string;
	let cwd: string;
	let server: ScriptedModelServer;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-mcp-loaded-tool-"));
		const created = root;
		releases.push(() => removeWithRetries(created));
		const home = path.join(root, "home");
		const agentDir = path.join(home, ".omp", "agent");
		// Under the isolated HOME, so project discovery stops there.
		cwd = path.join(home, "work");
		await fs.promises.mkdir(agentDir, { recursive: true });
		await fs.promises.mkdir(cwd, { recursive: true });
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
	}, 60_000);

	/** Runs every release, newest first; one that fails does not skip the others, and the test then fails. */
	afterEach(async () => {
		const errors: unknown[] = [];
		for (const release of releases.splice(0).reverse()) {
			try {
				await release();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 0) throw new AggregateError(errors, "test cleanup failed");
	}, 60_000);

	function runSettings(): Settings {
		return Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"task.completionProbe": false,
			"task.enableLsp": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"async.enabled": false,
			// Declare MCP tools directly rather than mounting them as shell commands.
			"tools.commands": false,
			// An owner session hosts its servers in this process, not in a shared daemon the test would start, and
			// its creation waits for them to connect, so its first request already offers their tools.
			"mcp.shared": false,
			"mcp.startupTimeoutMs": 0,
			modelRoles: { default: MODEL },
		});
	}

	async function connectedManager(): Promise<MCPManager> {
		const manager = new MCPManager(cwd);
		releases.push(() => manager.disconnectAll());
		await manager.connectServers(
			{ alpha: { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] } },
			{},
			undefined,
			0,
		);
		return manager;
	}

	function expectLoadedToolOffered(): void {
		expect(server.afterLoadTools).toHaveLength(1);
		expect(server.afterLoadTools[0]).toContain(LOADED_WIRE_NAME);
	}

	/** A session that discovers alpha from the project's `.mcp.json`, so it owns the manager. */
	async function ownerSession(): Promise<AgentSession> {
		await Bun.write(
			path.join(cwd, ".mcp.json"),
			JSON.stringify({ mcpServers: { alpha: { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] } } }),
		);
		const model = modelRegistry.find("fake", "fake-model");
		if (!model) throw new Error("fake model missing from the registry");
		const { session } = await createAgentSession({
			cwd,
			model,
			authStorage,
			modelRegistry,
			settings: runSettings(),
			sessionManager: SessionManager.inMemory(cwd),
			systemPrompt: [AGENT.systemPrompt],
			enableLsp: false,
			hasUI: false,
		});
		// The session discovered its own manager and installed it as the process's.
		releases.push(async () => {
			await session.dispose();
			MCPManager.setInstance(undefined);
		});
		expect(session.getActiveToolNames()).toContain(createMCPToolName("alpha", LOADER_TOOL));
		return session;
	}

	it("offers the loaded tool to the session that owns the MCP servers", async () => {
		const session = await ownerSession();
		expect(session.getActiveToolNames()).not.toContain(LOADED_WIRE_NAME);

		await session.prompt(LOAD_TASK);
		await session.waitForIdle();

		expectLoadedToolOffered();
	}, 60_000);

	it("ends the owning session's loader call at its abort while the session's tool refresh is held", async () => {
		const session = await ownerSession();
		const refresh = session.refreshMCPTools.bind(session);
		const reached = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const gate = vi.spyOn(session, "refreshMCPTools").mockImplementation(async tools => {
			if (tools.some(tool => tool.name === LOADED_WIRE_NAME)) {
				reached.resolve();
				await held.promise;
			}
			return refresh(tools);
		});
		releases.push(() => {
			held.resolve();
			gate.mockRestore();
		});
		const prompting = session.prompt(LOAD_TASK);
		await reached.promise;

		// A call that waits out the held refresh holds the abort with it, until the test times out.
		await session.abort();
		await prompting;
		expect(server.afterLoadTools).toEqual([]);
	}, 30_000);

	it("ends a subagent's loader call with no signal when its session is disposed while its tool refresh is held", async () => {
		const manager = await connectedManager();
		const model = modelRegistry.find("fake", "fake-model");
		if (!model) throw new Error("fake model missing from the registry");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: [AGENT.systemPrompt], tools: [] }, convertToLlm }),
			sessionManager: SessionManager.inMemory(cwd),
			settings: runSettings(),
			modelRegistry,
		});
		releases.push(() => session.dispose());
		const follower = followMCPTools(manager, { scope: "disposed-subagent" });
		follower.bind(session);
		// The session's tool-registry queue is held, so the follower's refresh cannot land before the dispose.
		const locked = Promise.withResolvers<void>();
		const unlock = Promise.withResolvers<void>();
		const holding = session.runToolRegistryMutation(async () => {
			locked.resolve();
			await unlock.promise;
		});
		releases.push(async () => {
			unlock.resolve();
			await holding;
		});
		await locked.promise;
		const refresh = session.refreshMCPTools.bind(session);
		const queued = Promise.withResolvers<void>();
		const spy = vi.spyOn(session, "refreshMCPTools").mockImplementation(tools => {
			queued.resolve();
			return refresh(tools);
		});
		releases.push(() => spy.mockRestore());
		const loader = follower.proxyTools().find(tool => tool.mcpToolName === LOADER_TOOL);
		if (!loader?.execute) throw new Error("expected alpha's loader proxy");

		// No call signal: only the dispose can end the wait, or the call waits until the test times out.
		const call = loader.execute("disposed-load", {}, undefined, {} as CustomToolContext);
		await queued.promise;
		await session.dispose();

		expect((await call).content).toEqual([{ type: "text", text: "ok" }]);
	}, 30_000);

	it.each(["the main thread", "a worker"] as const)(
		"offers the loaded tool to a subagent on %s",
		async placement => {
			const manager = await connectedManager();
			releases.push(() => AgentLifecycleManager.global().dispose());
			if (placement === "a worker") {
				// A worker-homed subagent follows main's manager through the cross-thread bridge.
				const pool = new SubagentWorkerPool({
					maxWorkers: () => 1,
					idleMs: 600_000,
					hostsOnMain: false,
					worker: { initTimeoutMs: 60_000 },
				});
				setSubagentWorkerPoolForTests(pool);
				releases.push(() => {
					setSubagentWorkerPoolForTests(undefined);
					pool.dispose();
				});
			}
			const result = await runSubprocess({
				cwd,
				agent: AGENT,
				task: LOAD_TASK,
				index: 0,
				id: "Loader",
				description: "lazy load",
				modelOverride: MODEL,
				settings: runSettings(),
				authStorage,
				modelRegistry,
				artifactsDir: path.join(root, "artifacts"),
				enableLsp: false,
				enableMCP: true,
				mcpManager: manager,
				taskDepth: 0,
			});
			expect(result.error).toBeUndefined();
			expect(result.output).toBe("done");
			const home = AgentRegistry.global().get("Loader")?.session;
			expect(home instanceof RemoteAgentSession).toBe(placement === "a worker");

			expectLoadedToolOffered();
		},
		120_000,
	);
});
