/**
 * `/move` (and `/worktree`, a `!cd`, the headless `/move`) moves a session's directory with every subagent transcript
 * under it. It is refused before anything moves while a subagent of the session runs, or a live session writes a
 * transcript under that directory; a subagent the session starts while the move runs waits for its end and then
 * writes under the directory the session has; an idle session moves its parked transcripts as before.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager, type LiveAgentTarget } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import * as startGate from "@oh-my-pi/pi-coding-agent/session/subagent-start-gate";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { useAgentDir } from "../helpers/settings-test-state";
import { makeAssistantMessage } from "../session-manager/helpers";

const taskAgent = {
	name: "task",
	description: "Task agent",
	systemPrompt: "Run the task.",
	source: "bundled",
	spawns: "*",
	model: ["@task"],
} satisfies AgentDefinition;

function singleResult(options: ExecutorOptions): SingleResult {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		assignment: options.assignment,
		description: options.description,
		exitCode: 0,
		output: "ok",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
}

describe("moving a session whose subagents write under its directory", () => {
	let dir: string;
	let cwdA: string;
	let cwdB: string;
	let cleanup: AsyncDisposableStack;
	const sessions: AgentSession[] = [];

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-live-subagent-"));
		cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, path.join(dir, "agent"));
		cwdA = path.join(dir, "cwd-a");
		cwdB = path.join(dir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
	});

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
		await cleanup.disposeAsync();
		await fsp.rm(dir, { recursive: true, force: true });
	});

	/** The agent session that runs `manager`. */
	function agentSession(manager: SessionManager): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected a bundled model");
		return new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage(), path.join(dir, "models.yml")),
		});
	}

	/** A session in `cwdA` on `storage` (the default one when none is given), with a turn, and the agent session that runs it. */
	async function liveSession(storage?: SessionStorage): Promise<{
		manager: SessionManager;
		session: AgentSession;
		file: string;
		stem: string;
	}> {
		const manager = SessionManager.create(cwdA, undefined, storage);
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const session = agentSession(manager);
		sessions.push(session);
		const file = manager.getSessionFile();
		if (!file) throw new Error("expected a session file");
		return { manager, session, file, stem: file.slice(0, -".jsonl".length) };
	}

	/**
	 * {@link liveSession} stored as SQLite rows, as `session.storage: sql` keeps it, where no transcript is a file and
	 * nothing (no roster scan) has loaded its artifacts directory, and its agent session registered as the main agent,
	 * as the SDK registers it.
	 */
	async function sqlSession() {
		const client = new SQL(`sqlite:${path.join(dir, "sessions.db")}`);
		cleanup.defer(() => client.end());
		const storage = await SqlSessionStorage.create({ client });
		const live = await liveSession(storage);
		AgentRegistry.global().register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: live.session,
			sessionFile: live.file,
			status: "idle",
		});
		return { ...live, storage };
	}

	/**
	 * Each subagent's run ends, with no model, as a kept-alive subagent's first run ends: its transcript on the session's
	 * store holds a finished turn, and its session stays live and idle, adopted by the agent lifecycle.
	 */
	function keepSubagentsAlive(): void {
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => {
			const manager = await SessionManager.open(
				path.join(options.artifactsDir ?? "", `${options.id}.jsonl`),
				undefined,
				options.sessionStorage,
				{ initialCwd: cwdA, suppressBreadcrumb: true },
			);
			manager.appendMessage({ role: "user", content: "the child's turn", timestamp: 1 });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
			const child = agentSession(manager);
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: child,
				sessionFile: manager.getSessionFile(),
				status: "running",
			});
			await taskExecutor.finalizeSubagentLifecycle({
				id: options.id,
				session: child,
				aborted: false,
				keepAlive: true,
				isolated: false,
				agentIdleTtlMs: 0,
				reviveSession: null,
			});
			return singleResult(options);
		});
	}

	/** The tool session the session's subagents start from, as the SDK builds it. */
	function spawner(manager: SessionManager): ToolSession {
		return {
			cwd: cwdA,
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": false,
				"task.isolation.enabled": false,
				"task.perCallModel": "on",
			}),
			taskDepth: 0,
			agentOutputManager: new AgentOutputManager(() => manager.getArtifactsDir()),
			sessionManager: manager,
			getSessionFile: () => manager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getActiveModelString: () => "p/active",
			getRequestedModelPatterns: () => ["p/active"],
			getModelString: () => "p/fallback",
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
			getEvalSessionId: () => "move-eval-session",
		} as ToolSession;
	}

	function spawn(manager: SessionManager, id: string) {
		return runStructuredSubagent({
			session: spawner(manager),
			invocationKind: "eval",
			assignment: "work",
			agent: "task",
			identity: { id },
			retainArtifacts: true,
		});
	}

	it("refuses to move while a live session writes a subagent transcript under it, and moves nothing", async () => {
		const { manager, session, file, stem } = await liveSession();
		const childFile = path.join(stem, "Child.jsonl");
		const child = await SessionManager.open(childFile, undefined, undefined, {
			initialCwd: cwdA,
			suppressBreadcrumb: true,
		});
		child.appendMessage({ role: "user", content: "the child's turn", timestamp: 1 });
		child.appendMessage(makeAssistantMessage());
		await child.flush();

		const error = await session.moveSession(cwdB).then(
			() => undefined,
			(err: unknown) => err,
		);
		child.appendMessage({ role: "user", content: "a later child turn", timestamp: 2 });
		await child.flush();
		await child.close();

		const childText = fs.existsSync(childFile) ? fs.readFileSync(childFile, "utf8") : "";
		expect({
			refused: error instanceof SessionMoveRefusedError,
			namesChild: error instanceof Error && error.message.includes(childFile),
			sessionFile: manager.getSessionFile(),
			cwd: manager.getCwd(),
			sessionThere: fs.existsSync(file),
			childTurns: ["the child's turn", "a later child turn"].map(text => childText.includes(text)),
		}).toEqual({
			refused: true,
			namesChild: true,
			sessionFile: file,
			cwd: cwdA,
			sessionThere: true,
			childTurns: [true, true],
		});
	});

	it("refuses to move while a subagent of the session runs, then moves once it ended", async () => {
		const { manager, session, file } = await liveSession();
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => {
			started.resolve();
			await finish.promise;
			return singleResult(options);
		});
		const running = spawn(manager, "Running");
		await started.promise;

		const error = await session.moveSession(cwdB).then(
			() => undefined,
			(err: unknown) => err,
		);
		const refused = { refused: error instanceof SessionMoveRefusedError, sessionFile: manager.getSessionFile() };
		finish.resolve();
		await running;
		await session.moveSession(cwdB);

		expect(refused).toEqual({ refused: true, sessionFile: file });
		expect(manager.getCwd()).toBe(cwdB);
		expect(manager.getSessionFile()).not.toBe(file);
	});

	it("starts a subagent spawned while the move runs under the directory the session has once it is over", async () => {
		const { manager, session, stem } = await liveSession();
		const leased: string[] = [];
		const subprocessStarted = Promise.withResolvers<void>();
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => {
			leased.push(options.artifactsDir ?? "");
			subprocessStarted.resolve();
			return singleResult(options);
		});
		const reachedGate = Promise.withResolvers<void>();
		const startRun = startGate.startSubagentRun;
		vi.spyOn(startGate, "startSubagentRun").mockImplementation((owner, signal) => {
			reachedGate.resolve();
			return startRun(owner, signal);
		});
		let spawned: Promise<unknown> | undefined;
		let leasedBeforeTheMove: string[] = [];
		const moveTo = manager.moveTo.bind(manager);
		vi.spyOn(manager, "moveTo").mockImplementation(async (cwd, sessionDir) => {
			spawned = spawn(manager, "Spawned");
			// The spawn either waits at the run gate or, with nothing holding it, reaches its subprocess.
			await Promise.race([subprocessStarted.promise, reachedGate.promise]);
			leasedBeforeTheMove = [...leased];
			await moveTo(cwd, sessionDir);
		});

		await session.moveSession(cwdB);
		await spawned;

		const movedStem = manager.getSessionFile()?.slice(0, -".jsonl".length);
		expect(movedStem).not.toBe(stem);
		expect({ leasedBeforeTheMove, leased }).toEqual({ leasedBeforeTheMove: [], leased: [movedStem ?? ""] });
	});

	it("moves an idle session with its parked subagent transcripts as before", async () => {
		const { manager, session, file, stem } = await liveSession();
		const parked = await SessionManager.open(path.join(stem, "Parked.jsonl"), undefined, undefined, {
			initialCwd: cwdA,
			suppressBreadcrumb: true,
		});
		parked.appendMessage({ role: "user", content: "the parked child's turn", timestamp: 1 });
		parked.appendMessage(makeAssistantMessage());
		await parked.flush();
		await parked.close();

		await session.moveSession(cwdB);

		const moved = manager.getSessionFile();
		if (!moved) throw new Error("expected a session file");
		const movedChild = path.join(moved.slice(0, -".jsonl".length), "Parked.jsonl");
		expect({
			cwd: manager.getCwd(),
			oldThere: fs.existsSync(file),
			oldStemThere: fs.existsSync(stem),
			childMoved:
				fs.existsSync(movedChild) && fs.readFileSync(movedChild, "utf8").includes("the parked child's turn"),
		}).toEqual({ cwd: cwdB, oldThere: false, oldStemThere: false, childMoved: true });
	});

	it("moves a session stored as SQL rows, whose artifacts nothing loaded, with its parked subagent transcript", async () => {
		const { manager, session, file, stem, storage } = await sqlSession();
		const parked = await SessionManager.open(path.join(stem, "Parked.jsonl"), undefined, storage, {
			initialCwd: cwdA,
			suppressBreadcrumb: true,
		});
		parked.appendMessage({ role: "user", content: "the parked child's turn", timestamp: 1 });
		parked.appendMessage(makeAssistantMessage());
		await parked.flush();
		await parked.close();

		await session.moveSession(cwdB);

		const moved = manager.getSessionFile() ?? file;
		const movedStem = moved.slice(0, -".jsonl".length);
		expect({
			cwd: manager.getCwd(),
			sessionAt: [await storage.exists(file), await storage.exists(moved)],
			childAt: [
				await storage.exists(path.join(stem, "Parked.jsonl")),
				await storage.exists(path.join(movedStem, "Parked.jsonl")),
			],
		}).toEqual({ cwd: cwdB, sessionAt: [false, true], childAt: [false, true] });
	});

	it("moves a session stored as SQL rows that has no subagent transcript", async () => {
		const { manager, session, file, storage } = await sqlSession();

		await session.moveSession(cwdB);

		const moved = manager.getSessionFile() ?? file;
		expect({ cwd: manager.getCwd(), sessionAt: [await storage.exists(file), await storage.exists(moved)] }).toEqual({
			cwd: cwdB,
			sessionAt: [false, true],
		});
	});

	it("refuses to move while a kept-alive subagent stored as SQL rows is live past its first run, and moves nothing", async () => {
		const { manager, session, file, stem, storage } = await sqlSession();
		keepSubagentsAlive();
		await spawn(manager, "Kept");
		const childFile = path.join(stem, "Kept.jsonl");

		const error = await session.moveSession(cwdB).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect({
			refusal: error instanceof SessionMoveRefusedError ? error.message : error,
			sessionFile: manager.getSessionFile(),
			childWrites: AgentRegistry.global().get("Kept")?.session?.sessionManager?.getSessionFile(),
			childRowThere: await storage.exists(childFile),
		}).toEqual({
			refusal: expect.stringContaining("a subagent of it is running"),
			sessionFile: file,
			childWrites: childFile,
			childRowThere: true,
		});
	});

	it("holds a message to a kept-alive subagent live past its first run until a relocation of the session is over", async () => {
		const { manager, session } = await sqlSession();
		keepSubagentsAlive();
		await spawn(manager, "Kept");
		const live = AgentRegistry.global().get("Kept")?.session;
		const heldAtGate = Promise.withResolvers<"held at the gate">();
		const held = startGate.subagentStartsHeld;
		vi.spyOn(startGate, "subagentStartsHeld").mockImplementation(owner => {
			const over = held(owner);
			if (over) heldAtGate.resolve("held at the gate");
			return over;
		});
		let reached: Promise<LiveAgentTarget> | undefined;
		let duringRelocation: string | undefined;

		await session.relocateSession(async () => {
			const lookup = AgentLifecycleManager.global().ensureLiveTarget("Kept");
			reached = lookup;
			// The lookup either finds the relocation's hold at the start gate, and waits there, or hands the live session out.
			duringRelocation = await Promise.race([heldAtGate.promise, lookup.then(() => "handed out")]);
		});
		const target = await reached;

		expect({ duringRelocation, sameSession: target?.session === live, revived: target?.revived }).toEqual({
			duringRelocation: "held at the gate",
			sameSession: true,
			revived: false,
		});
	});

	it("counts a kept-alive subagent stored as SQL rows as live until its park has disposed its session, then moves it", async () => {
		const { manager, session, stem, storage } = await sqlSession();
		keepSubagentsAlive();
		await spawn(manager, "Kept");
		const child = AgentRegistry.global().get("Kept")?.session;
		if (!child) throw new Error("expected the subagent to stay live");
		const disposing = Promise.withResolvers<void>();
		const disposeMay = Promise.withResolvers<void>();
		const dispose = child.dispose.bind(child);
		vi.spyOn(child, "dispose").mockImplementation(async options => {
			disposing.resolve();
			await disposeMay.promise;
			await dispose(options);
		});

		const parking = AgentLifecycleManager.global().park("Kept");
		await disposing.promise;
		const whileDisposing = await session.moveSession(cwdB).then(
			() => undefined,
			(err: unknown) => err,
		);
		disposeMay.resolve();
		await parking;
		await session.moveSession(cwdB);
		const moved = manager.getSessionFile()?.slice(0, -".jsonl".length) ?? stem;

		expect({
			refusedWhileDisposing: whileDisposing instanceof SessionMoveRefusedError,
			status: AgentRegistry.global().get("Kept")?.status,
			cwd: manager.getCwd(),
			childAt: [
				await storage.exists(path.join(stem, "Kept.jsonl")),
				await storage.exists(path.join(moved, "Kept.jsonl")),
			],
		}).toEqual({ refusedWhileDisposing: true, status: "parked", cwd: cwdB, childAt: [false, true] });
	});

	it("refuses to move while a live session this process registers writes its transcript under it as SQL rows, as a /tan clone does, and moves nothing", async () => {
		const { manager, session, file, stem, storage } = await sqlSession();
		// A /tan clone: forked under the session's directory, registered with its live session, and neither started
		// through the start gate nor adopted by the agent lifecycle.
		const cloneFile = path.join(stem, "Tan-1.jsonl");
		const clone = await SessionManager.open(cloneFile, undefined, storage, {
			initialCwd: cwdA,
			suppressBreadcrumb: true,
		});
		clone.appendMessage({ role: "user", content: "the clone's turn", timestamp: 1 });
		clone.appendMessage(makeAssistantMessage());
		await clone.flush();
		const cloneSession = agentSession(clone);
		sessions.push(cloneSession);
		AgentRegistry.global().register({
			id: "Tan-1",
			displayName: "Tan-1",
			kind: "sub",
			session: cloneSession,
			sessionFile: cloneFile,
			status: "running",
		});

		const error = await session.moveSession(cwdB).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect({
			refusal: error instanceof SessionMoveRefusedError ? error.message : error,
			sessionFile: manager.getSessionFile(),
			rows: [await storage.exists(file), await storage.exists(cloneFile)],
		}).toEqual({
			refusal: expect.stringContaining('the live agent "Tan-1"'),
			sessionFile: file,
			rows: [true, true],
		});
	});

	it("moves the session it switched to while a kept-alive subagent of the session it left is still live", async () => {
		const { manager, session, stem, storage } = await sqlSession();
		keepSubagentsAlive();
		await spawn(manager, "Kept");
		await session.newSession();
		manager.appendMessage({ role: "user", content: "the new session's turn", timestamp: 2 });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const switched = manager.getSessionFile();

		const error = await session.moveSession(cwdB).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect({
			error,
			moved: manager.getSessionFile() !== switched,
			cwd: manager.getCwd(),
			leftChildRow: await storage.exists(path.join(stem, "Kept.jsonl")),
		}).toEqual({ error: undefined, moved: true, cwd: cwdB, leftChildRow: true });
	});

	it("moves the session after a finished /tan clone whose dispose rejected", async () => {
		const { manager, session, file, stem } = await liveSession();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected a bundled model");
		// The clone's own transcript and session are stand-ins: this case is about the registry record /tan keeps.
		vi.spyOn(SessionManager, "forkFrom").mockImplementation(
			async (_parent, _cwd, _dir, _storage, options) =>
				({
					getSessionFile: () => options?.sessionFile,
					getSessionId: () => "clone-session",
					appendCustomEntry: () => "entry",
				}) as unknown as SessionManager,
		);
		const clone = {
			agent: { appendMessage: () => {}, state: { messages: [] } },
			systemPrompt: ["test"],
			setTodoPhases: () => {},
			getEnabledToolNames: () => [],
			getMountedXdevToolNames: () => [],
			setActiveToolPresentation: async () => {},
			subscribe: () => () => {},
			prompt: async () => {},
			waitForIdle: async () => {},
			hasPendingAsyncWork: () => false,
			settleAsyncWork: async () => {},
			getLastAssistantMessage: () => makeAssistantMessage(),
			abort: async () => {},
			dispose: async () => {
				throw new Error("the clone's close failed");
			},
		};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const id = options?.agentId;
			if (!id) throw new Error("expected the clone's agent id");
			AgentRegistry.global().register({
				id,
				displayName: "tan",
				kind: "sub",
				session: clone as unknown as AgentSession,
				sessionFile: path.join(stem, `${id}.jsonl`),
				status: "running",
			});
			return { session: clone } as unknown as CreateAgentSessionResult;
		});
		let run:
			| ((ctx: { jobId: string; signal: AbortSignal; reportProgress: () => Promise<void> }) => Promise<string>)
			| undefined;
		const ctx = {
			session: {
				applyPendingPrompt: async () => {},
				isStreaming: false,
				agent: {},
				model,
				asyncJobManager: {
					register: (_type: string, _label: string, job: typeof run) => {
						run = job;
						return "job-1";
					},
				},
				sessionId: "parent-session",
				configuredThinkingLevel: () => undefined,
				systemPrompt: ["test"],
				getActiveToolNames: () => [],
				getEnabledToolNames: () => [],
				getMountedXdevToolNames: () => [],
				modelRegistry: { authStorage: createInMemoryAuthStorage() },
				getAgentId: () => MAIN_AGENT_ID,
				sendCustomMessage: async () => {},
			},
			sessionManager: manager,
			settings: Settings.isolated(),
			showStatus: () => {},
			showWarning: () => {},
			showError: () => {},
			rebuildChatFromMessages: () => {},
		} as unknown as InteractiveModeContext;
		expect(await new TanCommandController(ctx).start("side work")).toBe(true);
		if (!run) throw new Error("expected the tan's job");
		const ended = await run({
			jobId: "job-1",
			signal: new AbortController().signal,
			reportProgress: async () => {},
		}).then(
			() => undefined,
			(err: unknown) => (err instanceof Error ? err.message : err),
		);

		const error = await session.moveSession(cwdB).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect({ ended, error, moved: manager.getSessionFile() !== file, cwd: manager.getCwd() }).toEqual({
			ended: "the clone's close failed",
			error: undefined,
			moved: true,
			cwd: cwdB,
		});
	});
});
