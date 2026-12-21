/**
 * `/move` (and `/worktree`, a `!cd`, the headless `/move`) moves a session's directory with every subagent transcript
 * under it. It is refused before anything moves while a subagent of the session runs, or a live session writes a
 * transcript under that directory; a subagent the session starts while the move runs waits for its end and then
 * writes under the directory the session has; an idle session moves its parked transcripts as before.
 */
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
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
		await cleanup.disposeAsync();
		await fsp.rm(dir, { recursive: true, force: true });
	});

	/** A session on disk in `cwdA`, with a turn, and the agent session that runs it. */
	async function liveSession(): Promise<{
		manager: SessionManager;
		session: AgentSession;
		file: string;
		stem: string;
	}> {
		const manager = SessionManager.create(cwdA);
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected a bundled model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage(), path.join(dir, "models.yml")),
		});
		sessions.push(session);
		const file = manager.getSessionFile();
		if (!file) throw new Error("expected a session file");
		return { manager, session, file, stem: file.slice(0, -".jsonl".length) };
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
});
