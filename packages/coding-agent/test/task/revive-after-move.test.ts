/**
 * A `/move` takes a session's directory with every parked subagent transcript in it. A parked subagent revived after
 * the move, by name or by an `omp --restore` relaunch that waited out the move, comes back from its transcript at the
 * path the move gave it.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as artifactsModule from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as transcriptTree from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import * as startGate from "@oh-my-pi/pi-coding-agent/session/subagent-start-gate";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MOCK_API_SOURCE = "test/revive-after-move";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let jobs: AsyncJobManager;
const cleanups: Array<() => unknown> = [];

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-revive-after-move-"));
	const home = path.join(root, "home");
	await fsp.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
	jobs = new AsyncJobManager({ maxRunningJobs: 4 });
	AsyncJobManager.setInstance(jobs);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	await jobs.dispose({ timeoutMs: 1_000 });
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/** What a subagent's `session_init` holds besides its prompt and task. */
interface ChildContract {
	tools: string[];
	outputSchema?: unknown;
}

/**
 * A subagent transcript `id` under `stem` with `contract`, a request, and either an answer or a cut-off `read` call.
 */
async function childTranscript(
	stem: string,
	id: string,
	cwd: string,
	mainFile: string,
	cutOff: boolean,
	contract: ChildContract = { tools: ["read"] },
) {
	const child = await SessionManager.open(path.join(stem, `${id}.jsonl`), undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	child.appendSessionInit({
		systemPrompt: ["test"],
		task: "report what notes.txt says",
		...contract,
		agent: "task",
		resolvedModel: "mock/mock-model",
	});
	child.appendMessage({ role: "user", content: "report what notes.txt says", timestamp: Date.now() });
	child.appendMessage({
		role: "assistant",
		content: cutOff
			? [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "notes.txt" } }]
			: [{ type: "text", text: "the notes" }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: USAGE,
		stopReason: cutOff ? "toolUse" : "stop",
		timestamp: Date.now(),
	});
	await child.close();
}

/**
 * A session on disk in `work` with a parked subagent `Parked` and one a crash cut off (`Cut`, with `cutContract`), the
 * agent session that runs it, and the roster that knows both children as parked, revivable from their transcripts. The
 * model answers through `yield` with `{ answer: "the notes" }` where the agent has that tool, else with "ok".
 */
async function sessionWithParkedChildren(cutContract?: ChildContract) {
	const cwd = path.join(root, "home", "work");
	const movedCwd = path.join(root, "home", "moved");
	await fsp.mkdir(cwd, { recursive: true });
	await fsp.mkdir(movedCwd, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
	const model = createMockModel({
		id: "mock-model",
		handler: context =>
			(context.tools ?? []).some(tool => tool.name === "yield")
				? {
						content: [
							{ type: "toolCall", name: "yield", arguments: { type: "result", data: { answer: "the notes" } } },
						],
					}
				: { content: ["ok"] },
	});
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	const manager = SessionManager.create(cwd, path.join(root, "sessions"));
	recordSessionActivation(manager); // the run the children were cut off in starts
	manager.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	await manager.ensureOnDisk();
	const mainFile = manager.getSessionFile();
	if (!mainFile) throw new Error("Expected a persisted session file");
	const stem = mainFile.slice(0, -".jsonl".length);
	await childTranscript(stem, "Parked", cwd, mainFile, false);
	await childTranscript(stem, "Cut", cwd, mainFile, true, cutContract);
	const { session } = await createAgentSession({
		cwd,
		agentDir: path.join(root, "home", ".omp", "agent"),
		authStorage,
		modelRegistry,
		model,
		sessionManager: manager,
		settings,
		toolNames: [],
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	cleanups.push(() => session.dispose());
	await ensurePersistedRoster(AgentRegistry.global(), mainFile);
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		createPersistedSubagentReviverFactory({ session, authStorage, modelRegistry, settings, enableLsp: false }),
		() => 0,
	);
	return { session, manager, settings, movedCwd, stem };
}

/** The transcript the live session of subagent `id` writes, once a revive brought it back; or the revive's failure. */
async function revivedFile(id: string): Promise<string | undefined | Error> {
	try {
		const live = await AgentLifecycleManager.global().ensureLive(id);
		return live.sessionManager?.getSessionFile();
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}

it("revives a parked subagent after /move from its transcript at the path the move gave it", async () => {
	const { session, manager, movedCwd, stem } = await sessionWithParkedChildren();
	expect(AgentRegistry.global().get("Parked")?.sessionFile).toBe(path.join(stem, "Parked.jsonl"));

	await session.moveSession(movedCwd);
	const moved = manager.getSessionFile()?.slice(0, -".jsonl".length);
	if (!moved || moved === stem) throw new Error("Expected the session to move");
	const movedChild = path.join(moved, "Parked.jsonl");

	expect({
		onDisk: fs.existsSync(movedChild),
		record: AgentRegistry.global().get("Parked")?.sessionFile,
		revived: await revivedFile("Parked"),
	}).toEqual({ onDisk: true, record: movedChild, revived: movedChild });
}, 30_000);

it("keeps the record of a transcript a merge left at the source, and revives it from there", async () => {
	const { session, manager, movedCwd, stem } = await sessionWithParkedChildren();
	const mainFile = manager.getSessionFile();
	if (!mainFile) throw new Error("Expected a persisted session file");
	// The session moves into a directory that already holds its directory's name with another `Parked.jsonl` in it:
	// the move merges, and leaves this session's `Parked.jsonl` at the source.
	const targetDir = path.join(root, "moved-sessions");
	const destination = path.join(targetDir, path.basename(stem));
	await childTranscript(destination, "Parked", movedCwd, path.join(targetDir, path.basename(mainFile)), false);
	const otherParked = fs.readFileSync(path.join(destination, "Parked.jsonl"), "utf8");
	const stranded = path.join(stem, "Parked.jsonl");

	await session.moveSession(movedCwd, targetDir);
	expect(manager.getSessionFile()).toBe(path.join(targetDir, path.basename(mainFile)));

	expect({
		strandedThere: fs.existsSync(stranded),
		destinationKept: fs.readFileSync(path.join(destination, "Parked.jsonl"), "utf8") === otherParked,
		parkedRecord: AgentRegistry.global().get("Parked")?.sessionFile,
		cutRecord: AgentRegistry.global().get("Cut")?.sessionFile,
		revived: await revivedFile("Parked"),
	}).toEqual({
		strandedThere: true,
		destinationKept: true,
		parkedRecord: stranded,
		cutRecord: path.join(destination, "Cut.jsonl"),
		revived: stranded,
	});
}, 30_000);

it("revives a parked agent a message reaches while /move holds the session once the move is over, from the moved transcript, and counts it as a live child until it parks", async () => {
	const { session, manager, movedCwd, stem } = await sessionWithParkedChildren();
	const elsewhere = path.join(root, "home", "elsewhere");
	await fsp.mkdir(elsewhere, { recursive: true });
	const reachedGate = Promise.withResolvers<void>();
	const held = startGate.subagentStartsHeld;
	vi.spyOn(startGate, "subagentStartsHeld").mockImplementation(owner => {
		const over = held(owner);
		if (over) reachedGate.resolve();
		return over;
	});

	let receipt: Promise<unknown> | undefined;
	const moveTo = manager.moveTo.bind(manager);
	let raced = false;
	vi.spyOn(manager, "moveTo").mockImplementation(async (cwd, sessionDir) => {
		if (!raced) {
			raced = true;
			// After the move's check and before its rename, a message reaches the parked agent. Its revive waits at the
			// start gate or, with nothing holding it, revives the agent at once.
			receipt = IrcBus.global().send({ from: "Main", to: "Parked", body: "status?" });
			await Promise.race([reachedGate.promise, receipt]);
		}
		await moveTo(cwd, sessionDir);
	});
	await session.moveSession(movedCwd);
	await receipt;
	const moved = manager.getSessionFile()?.slice(0, -".jsonl".length);
	if (!moved || moved === stem) throw new Error("Expected the session to move");
	const revivedAt = AgentRegistry.global().get("Parked")?.session?.sessionManager?.getSessionFile();
	const runsWhileLive = startGate.subagentRunsUnderway(manager, moved);
	const byLease = await session.moveSession(elsewhere).then(
		() => undefined,
		(err: unknown) => err,
	);
	// On file storage the revived agent's transcript lease refuses a move (`byLease`). With the transcript check seeing
	// no live session, as on a store of rows, the count refuses it before the registry's live record does.
	const transcriptCheck = vi.spyOn(transcriptTree, "liveTranscriptUnder").mockReturnValue(undefined);
	const whileLive = await session.moveSession(elsewhere).then(
		() => undefined,
		(err: unknown) => err,
	);
	transcriptCheck.mockRestore();
	await AgentLifecycleManager.global().park("Parked");
	const runsAfterPark = startGate.subagentRunsUnderway(manager, moved);
	const afterPark = await session.moveSession(elsewhere).then(
		() => undefined,
		(err: unknown) => err,
	);

	expect({
		revivedAt,
		sourceLeft: fs.existsSync(path.join(stem, "Parked.jsonl")),
		runs: [runsWhileLive, runsAfterPark],
		byLease: byLease instanceof SessionMoveRefusedError ? byLease.message : byLease,
		whileLive: whileLive instanceof SessionMoveRefusedError ? whileLive.message : whileLive,
		afterPark,
		cwd: manager.getCwd(),
	}).toEqual({
		revivedAt: path.join(moved, "Parked.jsonl"),
		sourceLeft: false,
		runs: [1, 0],
		byLease: expect.stringContaining("a live session writes its subagent transcript"),
		whileLive: expect.stringContaining("a subagent of it is running"),
		afterPark: undefined,
		cwd: elsewhere,
	});
}, 30_000);

it("revives a subagent --restore relaunched, whose start waited out a /move, from its moved transcript", async () => {
	const { session, manager, settings, movedCwd } = await sessionWithParkedChildren();
	recordSessionActivation(manager); // the restoring process starts, as `main.ts` records it
	const revived = Promise.withResolvers<string | undefined | Error>();
	const expected: (string | undefined)[] = [];
	vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
		expected.push(options.expectedSessionFile);
		revived.resolve(await revivedFile(options.id));
		return { index: 0, id: options.id, exitCode: 0, output: "the notes" } as SingleResult;
	});
	const restoring = {
		sessionManager: manager,
		asyncJobManager: jobs,
		settings,
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession;

	const relaunched = await session.relocateSession(async () => {
		const outcome = await restoreSession(restoring);
		await session.moveSession(movedCwd);
		return outcome.subagents;
	});
	const moved = manager.getSessionFile()?.slice(0, -".jsonl".length);
	if (!moved) throw new Error("Expected the session to move");
	const movedChild = path.join(moved, "Cut.jsonl");

	expect({ relaunched, expected, revived: await revived.promise }).toEqual({
		relaunched: ["Cut"],
		expected: [movedChild],
		revived: movedChild,
	});
}, 30_000);

it("publishes the result of a subagent --restore relaunched, whose start waited out a /move, beside its moved transcript", async () => {
	const delivered: string[] = [];
	const registerSink = AsyncJobManager.prototype.registerDeliverySink;
	vi.spyOn(AsyncJobManager.prototype, "registerDeliverySink").mockImplementation(
		function (this: AsyncJobManager, ownerId, sink) {
			return registerSink.call(this, ownerId, (jobId, text, job) => {
				delivered.push(`${ownerId}:${jobId}`);
				return sink(jobId, text, job);
			});
		},
	);
	const registered = vi.spyOn(AsyncJobManager.prototype, "register");
	const { session, manager, settings, movedCwd, stem } = await sessionWithParkedChildren({
		tools: ["read", "yield"],
		outputSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
	});
	// A restore registers its relaunches with the restored session's own job manager, where that session takes its
	// subagents' results: every root session owns one.
	const parentJobs = session.asyncJobManager;
	if (!parentJobs) throw new Error("expected the parent session's job manager");
	recordSessionActivation(manager); // the restoring process starts, as `main.ts` records it
	const restoring = {
		sessionManager: manager,
		asyncJobManager: parentJobs,
		settings,
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession;
	const writes = vi.spyOn(artifactsModule, "writeArtifact");

	const relaunched = await session.relocateSession(async () => {
		const outcome = await restoreSession(restoring);
		await session.moveSession(movedCwd);
		return outcome.subagents;
	});
	await parentJobs.getJob("Cut")?.promise;
	// What the relaunched session still finishes of its turn after the job settled, a wake turn's finalize included.
	await AgentRegistry.global().get("Cut")?.session?.waitForIrcReplies();
	await parentJobs.drainDeliveries({ timeoutMs: 5_000 });
	const movedFile = manager.getSessionFile();
	if (!movedFile || movedFile.slice(0, -".jsonl".length) === stem) throw new Error("Expected the session to move");
	const moved = movedFile.slice(0, -".jsonl".length);
	const answer = await new AgentProtocolHandler().resolve(parseInternalUrl("agent://Cut/answer"), {
		sessionFile: movedFile,
	});

	expect({
		relaunched,
		job: parentJobs.getJob("Cut")?.status,
		besideTranscript: fs
			.readdirSync(moved)
			.filter(name => name.startsWith("Cut."))
			.sort(),
		underSource: fs.existsSync(stem) ? fs.readdirSync(stem) : [],
		agentUrl: answer.content,
		// The relaunched turn's own monitor publishes its result once: one write of its outputs, one result job and one
		// delivery to the parent. A wake-turn observer of the same turn would publish it again after the job settled.
		sidecarWrites: writes.mock.calls.filter(([file]) => path.basename(file) === "Cut.json").length,
		resultJobs: registered.mock.calls.filter(([, label]) => label === "Cut").length,
		delivered,
	}).toEqual({
		relaunched: ["Cut"],
		job: "completed",
		besideTranscript: ["Cut.json", "Cut.jsonl", "Cut.md"],
		underSource: [],
		agentUrl: "the notes",
		sidecarWrites: 1,
		resultJobs: 1,
		delivered: ["Main:Cut"],
	});
}, 30_000);
