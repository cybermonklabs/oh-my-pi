import { type MessagePort, parentPort } from "node:worker_threads";
import { Agent, type AgentTool, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { CursorExecHandlers } from "../../src/cursor";
import { getEnabledEvalPreludes } from "../../src/eval/preludes";
import type { CustomTool, CustomToolContext } from "../../src/extensibility/custom-tools/types";
import { bindPreparedExtensions } from "../../src/extensibility/extensions/loader";
import type { PreparedExtension } from "../../src/extensibility/extensions/types";
import { HelpProtocolHandler } from "../../src/internal-urls/help-protocol";
import { type LocalProtocolOptions, resolveLocalRoot } from "../../src/internal-urls/local-protocol";
import { McpProtocolHandler } from "../../src/internal-urls/mcp-protocol";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import type { ResolveContext } from "../../src/internal-urls/types";
import { MCPEvalNamespaceCatalog, type MCPResourceSource } from "../../src/mcp/eval-namespaces";
import { MCPManager, type MCPManagerApi } from "../../src/mcp/manager";
import * as sdk from "../../src/sdk";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { createMCPProxyTools, type ExecutorOptions } from "../../src/task/executor";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { agentsThreadService } from "../../src/thread/services/agents";
import { authService } from "../../src/thread/services/auth";
import { integrationsThreadService } from "../../src/thread/services/integrations";
import { RemoteMCPManager } from "../../src/thread/services/mcp-remote";
import { settingsThreadService } from "../../src/thread/services/settings";
import { getEvalDocTopics } from "../../src/tools/eval-doc-topics";
import { RESOURCE_TEXT, RESOURCE_URI } from "./instructions-mcp";

/**
 * A read of main's MCP catalogs that {@link IntegrationsProbe.mcpPreparedCall} makes through the code a turn runs:
 * `resource` reads the advertised {@link RESOURCE_URI} through the `mcp://` handler, `listing` lists the catalogs
 * (a bare `mcp://`), `missing` reads a URI no server advertises, `cursor` lists the resources as a Cursor resource
 * frame does, and `eval-docs` reads the server's MCP eval namespace docs (`help://eval/<namespace>`).
 */
export type McpCatalogRead = "resource" | "listing" | "missing" | "cursor" | "eval-docs";

/** Outcome of one tool call made from the worker. */
export interface ToolCallOutcome {
	text: string;
	updates: string[];
	error?: string;
	errorName?: string;
}

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface IntegrationsProbe {
	/** What the worker's `MCPManager` statics report. */
	mcpGlobal(): Promise<{ available: boolean; remote: boolean; servers: string[]; tools: string[] }>;
	/** Each scope's MCP tool names as this worker reads them, in order, through one `RemoteMCPManager`. */
	mcpViews(scopes: string[]): Promise<string[][]>;
	/** Call an MCP tool through `createMCPProxyTools(MCPManager.instance())`, as a child session would. */
	mcpCall(
		registry: ModelRegistry,
		toolName: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<ToolCallOutcome>;
	/** Call as `scope`, pausing after attribution until both participating workers have tracked their call. */
	mcpScopedCall(scope: string, toolName: string, toolCallId: string, barrier: Int32Array): Promise<ToolCallOutcome>;
	/** Open the MCP view `scope` on main, as a subagent's spawn does, and call `server`'s `toolName` as that view. */
	mcpCallInView(scope: string, server: string, toolName: string): Promise<ToolCallOutcome>;
	/** Open the MCP view `scope` on main and nothing more, as a subagent's MCP follower does before its session exists. */
	mcpOpenView(scope: string): Promise<void>;
	/**
	 * Open a session of agent `agentId` here, as a subagent's spawn does: first its MCP view on main (the session's
	 * id), then the session, which the agents service publishes to main. Returns the session's key and the view's scope.
	 */
	openAgentSession(agentId: string, registry: ModelRegistry): Promise<{ key: string; scope: string }>;
	/** Subscribe to the remote manager's tool changes; the returned promise settles on the first one. */
	watchTools(): Promise<{ changed: Promise<void> }>;
	/**
	 * Read from this worker's `MCPManager` as a session does inside a turn, timed: the server instructions (read at
	 * every step), whether `server` is dormant (read at a step that finds a known server's instructions gone), or the
	 * connected servers and `server`'s detail (blocking calls to main). The value of a dormant read is `[server]` when
	 * it is dormant, else `[]`. The first call takes the manager; later ones reuse it, so they make no other call to
	 * main.
	 */
	mcpTimedRead(
		what: "instructions" | "servers" | "dormant" | "detail",
		server?: string,
	): Promise<{ value: string[]; ms: number }>;
	/**
	 * A step boundary's work on the instructions, timed: start a refresh without waiting for it (as `SessionTools`
	 * does), then read the copy. {@link mcpInstructionsSettled} waits for that refresh.
	 */
	mcpInstructionsStep(): Promise<{ value: string[]; ms: number }>;
	/** Wait for the refresh the last {@link mcpInstructionsStep} started; the copy after it. */
	mcpInstructionsSettled(): Promise<{ changed: boolean; value: string[] }>;
	/** Open view `scope` and build its proxy of `toolName` with main free, for {@link mcpPreparedCall}. */
	mcpPrepareCall(scope: string, toolName: string): Promise<void>;
	/**
	 * Call the prepared proxy, as a turn does, and watch this thread meanwhile: `blockingWaits` counts its parks on
	 * `Atomics.wait`, where every blocking call to main waits for main's reply, and `maxGapMs` is the longest gap
	 * between ticks of a 5 ms timer (a blocking call holds the thread, and every session on it, while main is busy).
	 * With `blockingRead` `true` (the control) the window also holds one blocking read of main's connected servers;
	 * with a {@link McpCatalogRead} it first makes that read, which throws unless it answers from main's catalog.
	 */
	mcpPreparedCall(
		blockingRead: boolean | McpCatalogRead,
	): Promise<{ outcome: ToolCallOutcome; maxGapMs: number; blockingWaits: number }>;
	/** Execute a main-defined custom tool with a worker-side context; optionally abort on its first update. */
	customCall(
		tool: CustomTool,
		registry: ModelRegistry,
		args: Record<string, unknown>,
		abortOnUpdate?: boolean,
	): Promise<ToolCallOutcome & { abortsSeen: number }>;
	/** Read bridged executor options synchronously, as the child does. */
	readOptions(options: ExecutorOptions): Promise<{
		roots: unknown;
		localRoot: string;
		approvalTargets: readonly string[] | undefined;
	}>;
	/** Read local-protocol getters synchronously, twice with an awaited gap the test fills. */
	localRoot(options: LocalProtocolOptions): Promise<string>;
	/** Bind prepared extensions in this thread and list the commands they registered. */
	bindExtensions(prepared: PreparedExtension[], cwd: string): Promise<{ commands: string[]; errors: string[] }>;
}

function isTestGlobals(value: unknown): value is { ready(probe: IntegrationsProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

function resultText(result: AgentToolResult<unknown>): string {
	return result.content.map(part => (part.type === "text" ? part.text : `[${part.type}]`)).join("");
}

async function runTool(
	tool: CustomTool,
	ctx: CustomToolContext,
	args: Record<string, unknown>,
	abort: AbortSignal | "on-update" | undefined,
	toolCallId = "call-1",
): Promise<ToolCallOutcome> {
	const updates: string[] = [];
	const controller = new AbortController();
	const signal = abort instanceof AbortSignal ? abort : controller.signal;
	try {
		const result = await tool.execute(
			toolCallId,
			args,
			partial => {
				updates.push(resultText(partial));
				if (abort === "on-update") controller.abort();
			},
			ctx,
			signal,
		);
		return { text: resultText(result), updates };
	} catch (error) {
		return {
			text: "",
			updates,
			error: error instanceof Error ? error.message : String(error),
			errorName: error instanceof Error ? error.name : undefined,
		};
	}
}

function workerContext(registry: ModelRegistry, onAbort: () => void): CustomToolContext {
	return {
		sessionManager: SessionManager.inMemory("/tmp/worker-cwd"),
		modelRegistry: registry,
		model: undefined,
		isIdle: () => false,
		hasQueuedMessages: () => true,
		abort: onAbort,
		localProtocolOptions: { getArtifactsDir: () => "/tmp/worker-artifacts", getSessionId: () => "worker-session" },
	};
}

/**
 * Make `read` (see {@link McpCatalogRead}) with `manager`; `tool` is one of the server's MCP tools, for its eval
 * namespace. Throws unless the read answers from main's catalog, which advertises {@link RESOURCE_URI}.
 */
async function readCatalog(manager: MCPManagerApi, read: McpCatalogRead, tool: CustomTool): Promise<void> {
	let answer: string;
	if (read === "cursor") {
		const mcpResources = sdk.cursorMcpResourceAdapter(manager);
		const handlers = new CursorExecHandlers({ cwd: "/tmp/worker-cwd", tools: new Map(), mcpResources });
		answer = JSON.stringify(await handlers.listMcpResources({}));
	} else if (read === "eval-docs") {
		const namespaces = new MCPEvalNamespaceCatalog({ resources: () => manager });
		const preludes = namespaces.preludes([tool as unknown as AgentTool], { taken: new Set(), groupAbove: 0 });
		const context = { session: { getEvalPreludes: () => preludes } } as unknown as ResolveContext;
		const url = parseInternalUrl(`help://eval/${preludes[0]?.name}`);
		answer = String((await new HelpProtocolHandler().resolve(url, context)).content);
	} else {
		const context = { session: { mcpManager: manager } } as unknown as ResolveContext;
		const url = parseInternalUrl(read === "listing" ? "mcp://" : read === "missing" ? "review://none" : RESOURCE_URI);
		try {
			const { content } = await new McpProtocolHandler().resolve(url, context);
			answer = read === "missing" ? "" : String(content);
		} catch (error) {
			// A URI no server advertises is refused with the list of the ones they do.
			if (read !== "missing") throw error;
			answer = String(error);
		}
	}
	if (!answer.includes(read === "resource" ? RESOURCE_TEXT : RESOURCE_URI)) {
		throw new Error(`MCP ${read} read did not answer from main's catalog: ${answer}`);
	}
}

/**
 * Render the eval docs of `tool`'s namespace once from an empty catalog, which reads nothing of main. The first render
 * in a thread compiles the docs' templates, a cost of the thread's first read of any eval docs and not of the catalog
 * reads that {@link IntegrationsProbe.mcpPreparedCall} watches. The catalog answers every read the docs may make, the
 * sync one too, so docs that read the live catalogs synchronously fail in the watched read, not here.
 */
function warmEvalDocs(tool: CustomTool): void {
	const empty: MCPResourceSource & Pick<MCPManagerApi, "getServerResources"> = {
		getResourceCatalogsAsync: async () => [],
		ensureServerResources: async () => {},
		getServerResources: () => undefined,
	};
	const namespaces = new MCPEvalNamespaceCatalog({ resources: () => empty });
	const preludes = namespaces.preludes([tool as unknown as AgentTool], { taken: new Set(), groupAbove: 0 });
	getEvalDocTopics({ preludes: getEnabledEvalPreludes(preludes) });
}

/** The sessions `openAgentSession` built, kept for the worker's life: the session directory holds them weakly. */
const agentSessions: AgentSession[] = [];

function buildProbe(): IntegrationsProbe {
	let unwatch: (() => void) | undefined;
	let timedManager: MCPManagerApi | undefined;
	let stepRefresh: Promise<boolean> | undefined;
	let prepared: CustomTool | undefined;
	const timed = (): MCPManagerApi => {
		timedManager ??= MCPManager.instance();
		if (!timedManager) throw new Error("no MCP manager in worker");
		return timedManager;
	};
	const instructionLines = (manager: MCPManagerApi) =>
		[...manager.getServerInstructions()].map(([name, text]) => `${name}: ${text}`);
	return {
		mcpGlobal: async () => {
			const manager = MCPManager.instance();
			return {
				available: MCPManager.available(),
				remote: manager instanceof RemoteMCPManager,
				servers: manager?.getConnectedServers() ?? [],
				tools: manager?.getTools().map(tool => tool.name) ?? [],
			};
		},
		mcpViews: async scopes => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			return scopes.map(scope => manager.getTools(scope).map(tool => tool.mcpToolName ?? ""));
		},
		mcpCall: async (registry, toolName, args, signal) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope("worker-child");
			const tool = createMCPProxyTools(manager, "worker-child").find(candidate => candidate.name === toolName);
			if (!tool) throw new Error(`no proxy for ${toolName}`);
			return runTool(
				tool,
				workerContext(registry, () => {}),
				args,
				signal,
			);
		},
		mcpScopedCall: async (scope, toolName, toolCallId, barrier) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope(scope);
			const tool = createMCPProxyTools(manager, scope).find(candidate => candidate.mcpToolName === toolName);
			if (!tool) throw new Error(`no proxy for ${toolName}`);
			const trackToolCallAsync = manager.trackToolCallAsync;
			manager.trackToolCallAsync = async (callScope, callId) => {
				const release = await trackToolCallAsync.call(manager, callScope, callId);
				Atomics.add(barrier, 0, 1);
				Atomics.notify(barrier, 0);
				while (true) {
					const count = Atomics.load(barrier, 0);
					if (count >= 2) break;
					Atomics.wait(barrier, 0, count);
				}
				return release;
			};
			try {
				return await runTool(tool, {} as CustomToolContext, {}, undefined, toolCallId);
			} finally {
				manager.trackToolCallAsync = trackToolCallAsync;
			}
		},
		mcpCallInView: async (scope, server, toolName) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope(scope);
			const tool = createMCPProxyTools(manager, scope).find(
				candidate => candidate.mcpServerName === server && candidate.mcpToolName === toolName,
			);
			if (!tool) throw new Error(`no proxy for ${server}/${toolName}`);
			return runTool(tool, {} as CustomToolContext, {}, undefined);
		},
		mcpOpenView: async scope => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			manager.openToolScope(scope);
		},
		openAgentSession: async (agentId, registry) => {
			const manager = MCPManager.instance();
			if (!manager) throw new Error("no MCP manager in worker");
			const sessionManager = SessionManager.inMemory();
			const scope = sessionManager.getSessionId();
			manager.openToolScope(scope);
			const session = new AgentSession({
				agent: new Agent(),
				sessionManager,
				settings: Settings.isolated(),
				modelRegistry: registry,
				agentId,
			});
			agentSessions.push(session);
			return { key: session.instanceKey, scope };
		},
		watchTools: async () => {
			unwatch?.();
			const { promise, resolve } = Promise.withResolvers<void>();
			unwatch = MCPManager.instance()?.addToolsChangedListener(() => resolve());
			return { changed: promise };
		},
		mcpTimedRead: async (what, server = "") => {
			const manager = timed();
			const start = performance.now();
			const value =
				what === "instructions"
					? instructionLines(manager)
					: what === "servers"
						? manager.getConnectedServers()
						: (what === "dormant" ? manager.isServerDormant(server) : manager.describeServer(server)?.dormant)
							? [server]
							: [];
			return { value, ms: performance.now() - start };
		},
		mcpInstructionsStep: async () => {
			const manager = timed();
			const start = performance.now();
			stepRefresh = manager.refreshServerInstructions();
			const value = instructionLines(manager);
			return { value, ms: performance.now() - start };
		},
		mcpInstructionsSettled: async () => {
			if (!stepRefresh) throw new Error("no refresh started");
			const changed = await stepRefresh;
			return { changed, value: instructionLines(timed()) };
		},
		mcpPrepareCall: async (scope, toolName) => {
			const manager = timed();
			manager.openToolScope(scope);
			prepared = createMCPProxyTools(manager, scope).find(candidate => candidate.mcpToolName === toolName);
			if (!prepared) throw new Error(`no proxy for ${toolName}`);
		},
		mcpPreparedCall: async blockingRead => {
			if (!prepared) throw new Error("no prepared call");
			if (blockingRead === "eval-docs") warmEvalDocs(prepared);
			let last = performance.now();
			let maxGapMs = 0;
			let blockingWaits = 0;
			const ticker = setInterval(() => {
				const now = performance.now();
				maxGapMs = Math.max(maxGapMs, now - last);
				last = now;
			}, 5);
			const wait = Atomics.wait;
			Atomics.wait = new Proxy(wait, {
				apply(target, thisArg, args) {
					blockingWaits++;
					return Reflect.apply(target, thisArg, args);
				},
			});
			try {
				if (blockingRead === true) timed().getConnectedServers();
				else if (blockingRead) await readCatalog(timed(), blockingRead, prepared);
				const outcome = await runTool(prepared, {} as CustomToolContext, {}, undefined);
				maxGapMs = Math.max(maxGapMs, performance.now() - last);
				return { outcome, maxGapMs, blockingWaits };
			} finally {
				Atomics.wait = wait;
				clearInterval(ticker);
			}
		},
		customCall: async (tool, registry, args, abortOnUpdate) => {
			let abortsSeen = 0;
			const outcome = await runTool(
				tool,
				workerContext(registry, () => {
					abortsSeen++;
				}),
				args,
				abortOnUpdate ? "on-update" : undefined,
			);
			return { ...outcome, abortsSeen };
		},
		readOptions: async options => ({
			roots: options.extensionRoots?.(),
			localRoot: options.localProtocolOptions ? resolveLocalRoot(options.localProtocolOptions) : "",
			approvalTargets: options.customTools?.[0]?.approvalCacheTargets?.({ path: "a.txt" }),
		}),
		localRoot: async options => resolveLocalRoot(options),
		bindExtensions: async (prepared, cwd) => {
			const result = await bindPreparedExtensions(prepared, cwd);
			return {
				commands: result.extensions.flatMap(extension => [...extension.commands.keys()]),
				errors: result.errors.map(entry => entry.error),
			};
		},
	};
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "integrations-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	// In `THREAD_SERVICES` order: codecs and exported classes are matched in install order.
	const services = [settingsThreadService, authService, agentsThreadService, integrationsThreadService];
	for (const service of services) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of services) {
			// The agents service runs only where the test installed its main half, which sent its globals.
			if (service === agentsThreadService && globals.agents === undefined) continue;
			await service.boot?.(globals[service.name], link);
		}
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("integrations fixture: missing test globals");
		await test.ready(buildProbe());
	});
	port.postMessage({ ready: true });
});
