import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClients from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import * as embedClient from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import type { MnemopiEmbedCall, MnemopiEmbedWorkerOutbound } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-protocol";
import type { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as titleClient from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import type { TinyWorkerRequest, TinyWorkerResponse } from "@oh-my-pi/pi-coding-agent/tiny/title-protocol";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const modelSpec: ModelSpec<Api> = {
	id: "tiny-client-dispose",
	name: "Tiny client dispose",
	api: "test-tiny-client-dispose",
	provider: "managed-primary",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 1024,
};
const model = buildModel(modelSpec);

const TINY_MODEL = "qwen3-1.7b";
const EMBED_MODEL = "fast-bge-base-en-v1.5";

/** Stands in for the tiny-model worker; replies only when the test emits one. */
class FakeTinyWorker {
	#messageHandlers = new Set<(message: TinyWorkerResponse) => void>();
	#requests: TinyWorkerRequest[] = [];
	#waiters: Array<(request: TinyWorkerRequest) => void> = [];

	send(message: TinyWorkerRequest): void {
		if (message.type === "ping") return;
		const waiter = this.#waiters.shift();
		if (waiter) waiter(message);
		else this.#requests.push(message);
	}

	/** Resolves with the next non-ping request the client sends. */
	nextRequest(): Promise<TinyWorkerRequest> {
		const queued = this.#requests.shift();
		if (queued) return Promise.resolve(queued);
		const { promise, resolve } = Promise.withResolvers<TinyWorkerRequest>();
		this.#waiters.push(resolve);
		return promise;
	}

	onMessage(handler: (message: TinyWorkerResponse) => void): () => void {
		this.#messageHandlers.add(handler);
		return () => this.#messageHandlers.delete(handler);
	}

	async terminate(): Promise<void> {}

	emit(message: TinyWorkerResponse): void {
		for (const handler of this.#messageHandlers) handler(message);
	}
}

/** Stands in for the machine-shared embedding unit; answers only when the test emits a reply. */
class FakeEmbedServer {
	#handlers = new Set<(message: MnemopiEmbedWorkerOutbound) => void>();
	#waiters: Array<(id: string) => void> = [];
	terminated = false;

	send(message: MnemopiEmbedCall): void {
		if (message.type === "embed") this.#waiters.shift()?.(message.id);
	}

	/** Resolves with the id of the next embed request the client sends. */
	nextEmbed(): Promise<string> {
		const { promise, resolve } = Promise.withResolvers<string>();
		this.#waiters.push(resolve);
		return promise;
	}

	onMessage(handler: (message: MnemopiEmbedWorkerOutbound) => void): () => void {
		this.#handlers.add(handler);
		return () => this.#handlers.delete(handler);
	}

	emit(message: MnemopiEmbedWorkerOutbound): void {
		for (const handler of this.#handlers) handler(message);
	}

	async terminate(): Promise<void> {
		this.terminated = true;
	}
}

/** A scripted worker behind a daemon tunnel. */
interface ScriptedWorker<Request, Response> {
	send(message: Request): void;
	onMessage(handler: (message: Response) => void): () => void;
	terminate(): Promise<void>;
}

/** Daemon tunnels around the scripted workers, using the live JSON-lines protocol: embedding units to `embed`. */
function connectDaemonWorkers(workers: {
	tiny?: ScriptedWorker<TinyWorkerRequest, TinyWorkerResponse>;
	embed?: ScriptedWorker<MnemopiEmbedCall, MnemopiEmbedWorkerOutbound>;
}): void {
	const client = {
		open: async (request: { key: string }) => ({ unit: { id: request.key }, lease: request.key }),
		attach: async (unitId: string) => {
			const worker: ScriptedWorker<unknown, unknown> | undefined = unitId.startsWith("embed:")
				? workers.embed
				: workers.tiny;
			if (!worker) throw new Error(`No scripted worker for unit ${unitId}`);
			let unsubscribe: (() => void) | undefined;
			return {
				unref: () => {},
				start: (onData: (chunk: Uint8Array) => void) => {
					unsubscribe = worker.onMessage(message => onData(Buffer.from(`${JSON.stringify(message)}\n`)));
				},
				send: (data: string | Uint8Array) => {
					worker.send(JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString()));
					return true;
				},
				close: () => {
					unsubscribe?.();
					void worker.terminate();
				},
			};
		},
		release: async () => {},
		onReconnect: () => () => {},
	};
	vi.spyOn(daemonClients, "daemonClient").mockResolvedValue(client as unknown as DaemonClient);
}

const acpClient: Client = {
	requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
	sessionUpdate: async () => {},
	createTerminal: async () => ({ terminalId: "test-terminal" }),
};

// The tiny-model client and the Mnemopi embedding client are process singletons; terminating
// one fails every request in flight, so only the process exit may shut them down. An ACP server
// serves several top-level sessions in one process, and closing one of them is not that exit.
describe("process-wide model clients on session dispose", () => {
	const sessions: AgentSession[] = [];
	const teardowns: Array<() => Promise<void>> = [];

	afterEach(async () => {
		for (const teardown of teardowns.splice(0)) await teardown();
		for (const session of sessions.splice(0)) {
			if (!session.isDisposed) await session.dispose();
		}
		await titleClient.tinyTitleClient.terminate();
		await embedClient.mnemopiEmbedClient.terminate();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/**
	 * An ACP server over an in-process connection whose `session/new` makes a real top-level session, which binds
	 * process state as `omp acp`'s do, with the agent id `acp:<n>`.
	 */
	const acpServer = async (
		tempDir: TempDir,
		options: {
			extensions?: (agentId: string) => ExtensionFactory[];
			/** Runs on each session the factory makes, before the server prepares it. */
			onCreated?: (session: AgentSession) => void;
			/**
			 * Opens sessions through `omp acp`'s own factory ({@link createAcpSessionFactory}), which checks the requested
			 * `tools` against the session it made; `beforeCreate` runs before it makes each session.
			 */
			launchFactory?: { tools: string[]; beforeCreate?: () => Promise<void> };
		} = {},
	) => {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const settings = Settings.isolated({ "compaction.enabled": false });
		const opened: Array<{ session: AgentSession; agentId: string }> = [];
		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		const client = new ClientSideConnection(() => acpClient, {
			writable: clientToAgent.writable,
			readable: agentToClient.readable,
		});
		let acp: AcpAgent | undefined;
		const launchFactory = options.launchFactory;
		const createSession = launchFactory
			? createAcpSessionFactory({
					baseOptions: {
						agentDir: tempDir.path(),
						model,
						disableExtensionDiscovery: true,
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						rules: [],
						enableLsp: false,
						skipPythonPreflight: true,
					},
					settings,
					sessionDir: tempDir.join("sessions"),
					authStorage,
					modelRegistry,
					parsedArgs: { invalidFlagValues: [], tools: launchFactory.tools },
					rawArgs: [],
					createSession: async createOptions => {
						await launchFactory.beforeCreate?.();
						const created = await createAgentSession(createOptions);
						sessions.push(created.session);
						opened.push({ session: created.session, agentId: createOptions.agentId ?? "" });
						return created;
					},
				})
			: async (cwd: string) => {
					const agentId = `acp:${opened.length + 1}`;
					const { session } = await createAgentSession({
						cwd,
						agentDir: tempDir.path(),
						sessionManager: SessionManager.inMemory(cwd),
						authStorage,
						modelRegistry,
						settings: await settings.cloneForCwd(cwd),
						model,
						agentId,
						disableExtensionDiscovery: true,
						extensions: options.extensions?.(agentId),
						skills: [],
						contextFiles: [],
						promptTemplates: [],
						slashCommands: [],
						rules: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
					});
					sessions.push(session);
					opened.push({ session, agentId });
					options.onCreated?.(session);
					return session;
				};
		const server = createAcpConnection(
			{ writable: agentToClient.writable, readable: clientToAgent.readable },
			createSession,
			undefined,
			created => {
				acp = created;
			},
		);
		teardowns.push(async () => {
			await acp?.dispose();
			await Promise.allSettled([clientToAgent.writable.close(), agentToClient.writable.close()]);
			await Promise.allSettled([client.closed, server.closed]);
			authStorage.close();
		});
		await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
		return {
			/** Opens a session through `session/new`; returns its protocol id, its top-level agent id and the session. */
			open: async () => {
				const { sessionId } = await client.newSession({ cwd: tempDir.path(), mcpServers: [] });
				const last = opened.at(-1);
				if (!last) throw new Error("Expected the ACP session factory to have opened a session");
				return { sessionId, agentId: last.agentId, session: last.session };
			},
			/** Closes a session through `session/close`, as an ACP client does while the server goes on. */
			close: async (sessionId: string) => {
				if (!acp) throw new Error("Expected the ACP agent to be initialized");
				await acp.closeSession({ sessionId });
			},
			/** Ends the connection as `omp acp`'s exit does: every session closes, then the process-wide state goes, once. */
			teardown: async () => {
				if (!acp) throw new Error("Expected the ACP agent to be initialized");
				await acp.dispose();
			},
		};
	};

	/** Registers a parked subagent under `parentId` and adopts it into the global agent lifecycle, as a kept-alive task. */
	const adoptUnder = (tempDir: TempDir, id: string, parentId: string) => {
		const ref = AgentRegistry.global().register({
			id,
			displayName: "task",
			kind: "sub",
			parentId,
			session: null,
			sessionFile: tempDir.join(`${id}.jsonl`),
			status: "parked",
		});
		AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0 }, ref);
	};

	it("keeps pending requests alive when a session that binds process state ends while the process goes on", async () => {
		// If this regresses, closing one ACP session (`session/close`) drops the tiny-model client's connections as
		// the process exit does: a tiny-model request another session the server serves has in flight fails.
		using tempDir = TempDir.createSync("@pi-tiny-client-stop-");
		const worker = new FakeTinyWorker();
		vi.spyOn(titleClient, "tinyWorkerUsesMlx").mockReturnValue(false);
		connectDaemonWorkers({ tiny: worker });
		const server = await acpServer(tempDir);
		const closed = await server.open();
		await server.open();

		const pending = titleClient.tinyTitleClient.complete(TINY_MODEL, "the kept session's request");
		const request = await worker.nextRequest();
		await server.close(closed.sessionId);
		worker.emit({ type: "text", id: request.id, text: "kept" });
		expect(await pending).toBe("kept");
	});

	it("keeps the other session's embedding request answered when an ACP session closes beside it", async () => {
		// If this regresses, closing one ACP session (`session/close`) drops the embedding-server connections as the
		// process exit does: a memory request the session the server goes on serving has in flight fails.
		using tempDir = TempDir.createSync("@pi-embed-client-acp-close-");
		const embedServer = new FakeEmbedServer();
		connectDaemonWorkers({ embed: embedServer });
		const server = await acpServer(tempDir);
		const closed = await server.open();
		await server.open();

		const sent = embedServer.nextEmbed();
		const vectors = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		const id = await sent;
		await server.close(closed.sessionId);
		embedServer.emit({ type: "vectors", id, vectors: [[0.25]] });

		expect(await vectors).toEqual([[0.25]]);
		expect(embedServer.terminated).toBe(false);
	});

	it("releases only the closed ACP session's own kept-alive subagents", async () => {
		// If this regresses, closing one ACP session tears the global agent lifecycle down: every other session's
		// kept-alive subagents are released and their revivers dropped, so the session the server goes on serving
		// can no longer reach them.
		using tempDir = TempDir.createSync("@pi-acp-close-own-tree-");
		const server = await acpServer(tempDir);
		const closed = await server.open();
		const kept = await server.open();
		adoptUnder(tempDir, "0-ClosedChild", closed.agentId);
		adoptUnder(tempDir, "0-KeptChild", kept.agentId);

		await server.close(closed.sessionId);

		expect(AgentLifecycleManager.global().has("0-ClosedChild")).toBe(false);
		expect(AgentLifecycleManager.global().has("0-KeptChild")).toBe(true);
		expect(AgentRegistry.global().get("0-KeptChild")?.parentId).toBe(kept.agentId);
	});

	it("tears the process-wide state down when the connection ends, the process exit", async () => {
		// If this regresses, `omp acp`'s exit treats its sessions' ends as closes: the agent lifecycle keeps its
		// subagents and the tiny-model client keeps its connections past the exit.
		using tempDir = TempDir.createSync("@pi-acp-teardown-exit-");
		const worker = new FakeTinyWorker();
		vi.spyOn(titleClient, "tinyWorkerUsesMlx").mockReturnValue(false);
		connectDaemonWorkers({ tiny: worker });
		const server = await acpServer(tempDir);
		const first = await server.open();
		await server.open();
		adoptUnder(tempDir, "0-ExitChild", first.agentId);

		const pending = titleClient.tinyTitleClient.complete(TINY_MODEL, "a request in flight at the exit");
		await worker.nextRequest();
		await server.teardown();

		expect(await pending).toBeNull();
		expect(AgentLifecycleManager.global().has("0-ExitChild")).toBe(false);
	});

	it("tears the process-wide state down when the connection ends after its last session closed", async () => {
		// If this regresses, `omp acp`'s exit after a client closed every session (`session/close`) has no session left
		// to dispose: the agent lifecycle keeps its subagents and both model clients keep their connections.
		using tempDir = TempDir.createSync("@pi-acp-teardown-after-close-");
		const worker = new FakeTinyWorker();
		const embedServer = new FakeEmbedServer();
		vi.spyOn(titleClient, "tinyWorkerUsesMlx").mockReturnValue(false);
		connectDaemonWorkers({ tiny: worker, embed: embedServer });
		const server = await acpServer(tempDir);
		const last = await server.open();
		adoptUnder(tempDir, "0-OtherTreeChild", "0-OtherTree");
		const tiny = titleClient.tinyTitleClient.complete(TINY_MODEL, "a request in flight at the exit");
		const tinyRequest = await worker.nextRequest();
		const sent = embedServer.nextEmbed();
		const embedded = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		const embedId = await sent;

		await server.close(last.sessionId);
		await server.teardown();
		worker.emit({ type: "text", id: tinyRequest.id, text: "late" });
		embedServer.emit({ type: "vectors", id: embedId, vectors: [[0.25]] });

		expect(await tiny).toBeNull();
		await expect(embedded).rejects.toThrow("mnemopi embed client terminated");
		expect(AgentLifecycleManager.global().has("0-OtherTreeChild")).toBe(false);
	});

	it("ends a session that fails to open after the connection's teardown began before that teardown is done", async () => {
		// If this regresses, a `session/new` still opening when the connection ends is ended after the teardown is
		// done: the process exit can come first, and the session's own end then runs after it, or never.
		using tempDir = TempDir.createSync("@pi-acp-open-after-teardown-");
		const worker = new FakeTinyWorker();
		vi.spyOn(titleClient, "tinyWorkerUsesMlx").mockReturnValue(false);
		connectDaemonWorkers({ tiny: worker });
		const opening = Promise.withResolvers<AgentSession>();
		const failOpen = Promise.withResolvers<void>();
		const server = await acpServer(tempDir, {
			onCreated: session => {
				vi.spyOn(session.sessionManager, "ensureOnDisk").mockImplementation(async () => {
					opening.resolve(session);
					await failOpen.promise;
					throw new Error("session file not writable");
				});
			},
		});
		adoptUnder(tempDir, "0-OtherTreeChild", "0-OtherTree");
		const tiny = titleClient.tinyTitleClient.complete(TINY_MODEL, "a request in flight at the exit");
		const tinyRequest = await worker.nextRequest();
		const opened = server.open();
		opened.catch(() => {});
		const session = await opening.promise;

		let endedAtTeardown: boolean | undefined;
		const teardown = server.teardown().then(() => {
			endedAtTeardown = session.isDisposed;
		});
		try {
			// A real wait, only for a teardown that does not wait for the open: it ends here, with the open still held
			// in its session file's write. Nothing signals a teardown that rightly waits on.
			await Bun.sleep(50);
		} finally {
			failOpen.resolve();
		}
		await expect(opened).rejects.toThrow();
		await teardown;
		// The teardown waited for the open, which ended its session before the teardown was done.
		expect(endedAtTeardown).toBe(true);
		worker.emit({ type: "text", id: tinyRequest.id, text: "late" });

		expect(await tiny).toBeNull();
		expect(AgentLifecycleManager.global().has("0-OtherTreeChild")).toBe(false);
	});

	it("drops the embedding client when a closed session is then disposed as the process exit", async () => {
		// If this regresses, an embedder's plain `dispose()` after a close finds the session's own dispose done (it ran
		// in the close, which keeps the embedding client), so the process exit leaves the embedding tunnels up.
		using tempDir = TempDir.createSync("@pi-embed-client-close-then-dispose-");
		const embedServer = new FakeEmbedServer();
		connectDaemonWorkers({ embed: embedServer });
		const server = await acpServer(tempDir);
		const closed = await server.open();
		await server.open();
		const sent = embedServer.nextEmbed();
		const embedded = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		const id = await sent;

		await server.close(closed.sessionId);
		await closed.session.dispose();
		embedServer.emit({ type: "vectors", id, vectors: [[0.25]] });

		await expect(embedded).rejects.toThrow("mnemopi embed client terminated");
		expect(embedServer.terminated).toBe(true);
	});

	it("drops the embedding client at a process exit that work started by a close runs later", async () => {
		// If this regresses, a process-exit dispose that work a close started (here a `session_shutdown` handler) runs
		// later leaves the embedding tunnels up. It fails only when both guards go: the exit drops the embedding client
		// through the shutdown a close keeps, and the close's keep scope outlives the close (the next test guards that).
		using tempDir = TempDir.createSync("@pi-embed-client-close-scope-");
		const embedServer = new FakeEmbedServer();
		connectDaemonWorkers({ embed: embedServer });
		const later = Promise.withResolvers<void>();
		const other = Promise.withResolvers<AgentSession>();
		let laterExit: Promise<void> | undefined;
		const server = await acpServer(tempDir, {
			extensions: agentId =>
				agentId === "acp:1"
					? [
							pi => {
								pi.on("session_shutdown", () => {
									laterExit = later.promise.then(async () => (await other.promise).dispose());
								});
							},
						]
					: [],
		});
		const closed = await server.open();
		other.resolve((await server.open()).session);
		const sent = embedServer.nextEmbed();
		const embedded = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		const id = await sent;

		await server.close(closed.sessionId);
		expect(laterExit).toBeDefined();
		later.resolve();
		await laterExit;
		embedServer.emit({ type: "vectors", id, vectors: [[0.25]] });

		await expect(embedded).rejects.toThrow("mnemopi embed client terminated");
	});

	it("keeps the embedding client only until the close settles", async () => {
		// If this regresses, work a close starts outlives it with the close's keep scope: an embedding shutdown it
		// reaches later (another session's dispose, the process exit's or not) leaves the tunnels up.
		using tempDir = TempDir.createSync("@pi-embed-client-keep-scope-");
		const embedServer = new FakeEmbedServer();
		connectDaemonWorkers({ embed: embedServer });
		const sent = embedServer.nextEmbed();
		const embedded = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		const id = await sent;
		const later = Promise.withResolvers<void>();
		let laterShutdown: Promise<void> | undefined;

		await embedClient.keepMnemopiEmbedClient(async () => {
			await embedClient.shutdownMnemopiEmbedClient();
			laterShutdown = later.promise.then(() => embedClient.shutdownMnemopiEmbedClient());
		});
		expect(embedServer.terminated).toBe(false);
		later.resolve();
		await laterShutdown;
		embedServer.emit({ type: "vectors", id, vectors: [[0.25]] });

		await expect(embedded).rejects.toThrow("mnemopi embed client terminated");
	});

	it("tears the process-wide state down when a session/new fails its checks after the connection's teardown began", async () => {
		// If this regresses, `omp acp`'s factory closes a session that fails its tool check (the server goes on) after
		// the connection's teardown is done: nothing runs the process exit's teardown that close leaves due, so the
		// agent lifecycle and both model clients outlive the exit.
		using tempDir = TempDir.createSync("@pi-acp-factory-check-after-teardown-");
		const worker = new FakeTinyWorker();
		const embedServer = new FakeEmbedServer();
		vi.spyOn(titleClient, "tinyWorkerUsesMlx").mockReturnValue(false);
		connectDaemonWorkers({ tiny: worker, embed: embedServer });
		const creating = Promise.withResolvers<void>();
		const create = Promise.withResolvers<void>();
		const server = await acpServer(tempDir, {
			launchFactory: {
				tools: ["no-such-tool"],
				beforeCreate: async () => {
					creating.resolve();
					await create.promise;
				},
			},
		});
		adoptUnder(tempDir, "0-OtherTreeChild", "0-OtherTree");
		const tiny = titleClient.tinyTitleClient.complete(TINY_MODEL, "a request in flight at the exit");
		const tinyRequest = await worker.nextRequest();
		const sent = embedServer.nextEmbed();
		const embedded = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		const embedId = await sent;
		const opened = server.open();
		await creating.promise;

		const tornDown = server.teardown();
		create.resolve();
		await expect(opened).rejects.toThrow();
		await tornDown;
		worker.emit({ type: "text", id: tinyRequest.id, text: "late" });
		embedServer.emit({ type: "vectors", id: embedId, vectors: [[0.25]] });

		expect(await tiny).toBeNull();
		await expect(embedded).rejects.toThrow("mnemopi embed client terminated");
		expect(AgentLifecycleManager.global().has("0-OtherTreeChild")).toBe(false);
	});

	it("tears the process-wide state down once, after a close still running at the connection's teardown", async () => {
		// If this regresses, the connection's teardown tears the process-wide state down while a close it waits for still
		// runs (an exit dispose of another session does), and again once that close is done: an embedding request in
		// flight fails while the closing session still works, and the global agent lifecycle is disposed twice.
		using tempDir = TempDir.createSync("@pi-embed-client-close-at-teardown-");
		const embedServer = new FakeEmbedServer();
		connectDaemonWorkers({ embed: embedServer });
		const shuttingDown = Promise.withResolvers<void>();
		const embedLate = Promise.withResolvers<void>();
		let closeDone = false;
		let late: { id: Promise<string>; result: Promise<unknown> } | undefined;
		const server = await acpServer(tempDir, {
			extensions: agentId =>
				agentId === "acp:1"
					? [
							pi => {
								pi.on("session_shutdown", async () => {
									shuttingDown.resolve();
									await embedLate.promise;
									const id = embedServer.nextEmbed();
									const result = embedClient.mnemopiEmbedClient.embed(
										EMBED_MODEL,
										tempDir.path(),
										["final"],
										undefined,
									);
									result.catch(() => {});
									late = { id, result };
									await id;
									closeDone = true;
								});
							},
						]
					: [],
		});
		const closed = await server.open();
		await server.open();
		// Each teardown of the process-wide state disposes the global agent lifecycle first: whether the close was done.
		const lifecycle = AgentLifecycleManager.global();
		const disposeLifecycle = lifecycle.dispose.bind(lifecycle);
		const teardowns: boolean[] = [];
		vi.spyOn(lifecycle, "dispose").mockImplementation(async () => {
			teardowns.push(closeDone);
			await disposeLifecycle();
		});
		const sent = embedServer.nextEmbed();
		const kept = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		kept.catch(() => {});
		const keptId = await sent;

		const closing = server.close(closed.sessionId);
		await shuttingDown.promise;
		const tornDown = server.teardown();
		try {
			// A real wait, only for a teardown that does not wait for the close: it tears the state down within it.
			await Bun.sleep(50);
			// The closing session still works, so the embedding client still answers.
			embedServer.emit({ type: "vectors", id: keptId, vectors: [[0.5]] });
		} finally {
			embedLate.resolve();
		}
		await closing;
		await tornDown;
		if (!late) throw new Error("Expected the closing session's shutdown handler to embed");
		embedServer.emit({ type: "vectors", id: await late.id, vectors: [[0.25]] });

		expect(await kept).toEqual([[0.5]]);
		expect(teardowns).toEqual([true]);
		await expect(late.result).rejects.toThrow("mnemopi embed client terminated");
	});

	it("keeps the other session's embedding request answered when a session/new fails before its close is recorded", async () => {
		// If this regresses, a `session/new` whose start fails once its session exists, but before the start records the
		// session's close (here the agent registry refuses the session), disposes that session as it is: its dispose
		// drops the process's embedding client, and a memory request the served session has in flight fails.
		using tempDir = TempDir.createSync("@pi-embed-client-early-start-failure-");
		const embedServer = new FakeEmbedServer();
		connectDaemonWorkers({ embed: embedServer });
		const server = await acpServer(tempDir);
		await server.open();
		const sent = embedServer.nextEmbed();
		const vectors = embedClient.mnemopiEmbedClient.embed(EMBED_MODEL, tempDir.path(), ["recall query"], undefined);
		const id = await sent;

		const attach = vi.spyOn(AgentRegistry.global(), "attachSession").mockReturnValueOnce(false);
		await expect(server.open()).rejects.toThrow();
		expect(attach).toHaveBeenCalled();
		embedServer.emit({ type: "vectors", id, vectors: [[0.25]] });

		expect(await vectors).toEqual([[0.25]]);
		expect(embedServer.terminated).toBe(false);
	});
});
