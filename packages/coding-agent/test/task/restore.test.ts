import { afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import * as aiStream from "@oh-my-pi/pi-ai/stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type AsyncResultDetails,
	ASYNC_RESULT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { recordEvalAgentJobs, recordHandovers } from "@oh-my-pi/pi-coding-agent/eval/agent-job-records";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	recordSessionActivation,
	restoreSkippedCallReason,
	type RestoreSkippedCalls,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	type CustomMessage,
	GENERIC_ABORT_SENTINEL,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { activeBranch, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as subSessionsModule from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { type RestoreOutcome, restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { readRestoreSpawnCall, readRestoreTranscripts } from "@oh-my-pi/pi-coding-agent/task/restore-transcripts";
import { TASK_LAUNCH_DISCARDED_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VIBE_CLI_AGENT, VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { SingleResult, TaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";
import type { CoordinationDetails } from "@oh-my-pi/pi-tui/tools/wait";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import { type RestoringSessionManager, restoringSessionManager } from "../helpers/restoring-session-manager";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: zeroUsage,
		stopReason: "stop",
		timestamp: Date.now(),
		...fields,
	};
}

/** A turn the process died in, mid tool call (no result, no exit record). */
const cutOff: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
];
/** A turn that ended on the model's own answer. */
const finished: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({ content: [{ type: "text", text: "all done" }] }),
];

/**
 * A turn as the agent ends it when no request could resolve its provider key:
 * the provider's `!command` apiKey produced nothing, so the turn's resolver
 * (`ModelRegistry.turnResolver`, as sdk.ts wires it) failed and no request went out.
 */
async function keyUnresolvedTurn(dir: string): Promise<Message[]> {
	const modelsPath = path.join(dir, "models.yml");
	await Bun.write(
		modelsPath,
		JSON.stringify({
			providers: {
				"custom-proxy": {
					baseUrl: "https://custom-proxy.example.com/v1",
					api: "openai-completions",
					apiKey: "!false",
					models: [{ id: "custom-model", name: "Custom Model" }],
				},
			},
		}),
	);
	const authStorage = await AuthStorage.create(path.join(dir, "testauth.db"));
	try {
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected the custom test model");
		const mock = createMockModel({ provider: model.provider, id: model.id });
		const agent = new Agent({
			getApiKey: requestModel => registry.turnResolver(requestModel),
			initialState: { model, systemPrompt: ["sub prompt"], tools: [], messages: [] },
			streamFn: (_model, context, options) => aiStream.streamSimple(mock.model, context, options),
		});
		await agent.prompt("work");
		expect(mock.calls).toHaveLength(0);
		return agent.state.messages as Message[];
	} finally {
		authStorage.close();
	}
}

/**
 * Writes subagent `id`'s transcript under the main session `mainFile`, with its spawn contract:
 * `spawnCallId` names the parent's call the spawn was requested under.
 */
async function writeSubagent(
	mainFile: string,
	cwd: string,
	id: string,
	messages: Message[],
	options?: { agent?: string; normalExit?: boolean; spawnCallId?: string; storage?: SessionStorage },
): Promise<string> {
	const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
	const manager = await SessionManager.open(file, undefined, options?.storage, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({
		systemPrompt: ["sub prompt"],
		task: `${id} task`,
		tools: ["read", "yield"],
		agent: options?.agent,
		spawnCallId: options?.spawnCallId,
	});
	for (const message of messages) manager.appendMessage(message);
	if (options?.normalExit) {
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: new Date().toISOString(),
		});
	}
	await manager.close();
	return file;
}

function subagentResult(id: string): SingleResult {
	return {
		index: 0,
		id,
		agent: id,
		agentSource: "user",
		task: `${id} task`,
		exitCode: 0,
		output: "finished after the restart",
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
	};
}

/** The parent's `task` call that spawned subagent `id`, and the result that names it. */
function appendTaskSpawn(main: SessionManager, id: string): void {
	const callId = `call_${id}`;
	main.appendMessage(
		assistant({
			content: [{ type: "toolCall", id: callId, name: "task", arguments: { agent: "task", task: `${id} task` } }],
			stopReason: "toolUse",
		}),
	);
	const details: TaskToolDetails = { projectAgentsDir: null, results: [subagentResult(id)], totalDurationMs: 5 };
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: callId,
		toolName: "task",
		content: [{ type: "text", text: `${id} finished` }],
		details,
		isError: false,
		timestamp: Date.now(),
	};
	main.appendMessage(result);
}

const KEY_ERROR = "Retry budget exhausted after 2 retries: No API key for provider: anthropic";

/** The key a skip result's details carry on disk (`RESTORE_SKIPPED_CALL_DETAIL`), as a transcript holds it. */
const SKIP_FLAG = "restoreSkippedCall";

/** When subagent FollowedUp's first turn ran, in the follow-up cases. */
const FOLLOW_UP_START = Date.parse("2026-11-17T12:00:00.000Z");

/** A turn that ended because no request could resolve its provider key, even after its retries. */
const stranded: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({ stopReason: "error", errorMessage: KEY_ERROR, credentialUnavailable: true }),
];

/**
 * The parent's `task` call to subagent `id` and what the call got back: nothing (`cut off`:
 * the parent's process ended while it waited), the sync spawn's failed result (with `run`'s
 * fields), or a background spawn's "started" record, which names the spawn only in its progress.
 */
function parentTaskCall(
	id: string,
	outcome: "cut off" | "failed" | "started",
	run: Partial<SingleResult> = {},
): Message[] {
	const toolCallId = `call_${id}`;
	const call = assistant({
		content: [{ type: "toolCall", id: toolCallId, name: "task", arguments: { agent: "task", task: `${id} task` } }],
		stopReason: "toolUse",
	});
	if (outcome === "cut off") return [call];
	const failed: TaskToolDetails = {
		projectAgentsDir: null,
		results: [{ ...subagentResult(id), exitCode: 1, output: "", error: KEY_ERROR, ...run }],
		totalDurationMs: 5,
	};
	const started = {
		projectAgentsDir: null,
		results: [],
		totalDurationMs: 5,
		progress: [{ index: 0, id, agent: "task", agentSource: "user", status: "running", task: `${id} task` }],
		async: { state: "running", jobId: id, type: "task" },
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName: "task",
		content: [{ type: "text", text: outcome === "failed" ? KEY_ERROR : `Started background job ${id}.` }],
		details: outcome === "failed" ? failed : started,
		isError: false,
		timestamp: Date.now(),
	};
	return [call, result];
}

/** A bridged tool result in the parent transcript, with its eval-held agent records when it has them. */
function appendParentToolResult(main: SessionManager, toolName: string, details: unknown): void {
	const toolCallId = `call_${toolName}_${crypto.randomUUID()}`;
	main.appendMessage(
		assistant({
			content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: {} }],
			stopReason: "toolUse",
		}),
	);
	main.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: `${toolName} returned.` }],
		details,
		isError: false,
		timestamp: Date.now(),
	});
}

/**
 * The results of a sync spawn that settle nothing of its run, as the parent's agent loop records
 * them when the parent's process goes away inside the call.
 */
const unsettledRunResults: Record<string, Partial<SingleResult>> = {
	"the run its process exit cut off": { aborted: true },
	"the run lost with its worker thread": {
		error: "Subagent worker w1 exited mid-run: worker pool disposed",
		workerLost: true,
	},
};

/** A sync spawn's result when its worker thread crashed while the parent ran on. */
const crashedWorkerRun: Partial<SingleResult> = {
	error: "Subagent worker w1 exited mid-run: worker crashed: out of memory",
	workerLost: true,
};

/** The parent's next turns after its sync call's result: it lived on, read the result and went on. */
const laterTurns: Record<string, () => AssistantMessage> = {
	"the parent answered it": () =>
		assistant({ content: [{ type: "text", text: "Unsettled did not finish; going on without it." }] }),
	"the user stopped the parent's next request": () =>
		assistant({ stopReason: "aborted", errorMessage: USER_INTERRUPT_LABEL }),
};

/**
 * The records that end the parent's turn after its sync call's result when the parent's process goes away
 * inside the call: exit recovery's, or the agent loop's record of an abort without a reason (its flag beside
 * its text, as the loop writes it), which a dispose for a quit, `/restart` or a signal leaves. That record
 * also comes with its text alone (saved before the flag existed) and with the flag alone (turn recovery's
 * stamp on a platform's own abort text).
 */
const exitTurnEnds: Record<string, (branch: SessionEntry[]) => AssistantMessage> = {
	"the interrupted-turn record exit recovery writes": branch => {
		const record = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
		if (!record) throw new Error("Expected exit recovery to close the parent's turn");
		return record;
	},
	"the record of an abort without a reason that a quit or a signal leaves": () =>
		assistant({
			stopReason: "aborted",
			errorMessage: GENERIC_ABORT_SENTINEL,
			errorId: AIError.create(AIError.Flag.Abort),
		}),
	"that record saved before its flag existed, its text alone": () =>
		assistant({ stopReason: "aborted", errorMessage: GENERIC_ABORT_SENTINEL }),
	"the flag alone, which turn recovery stamps on a platform's own abort text": () =>
		assistant({
			stopReason: "aborted",
			errorMessage: "The operation was aborted",
			errorId: AIError.create(AIError.Flag.Abort),
		}),
};

/** The records that hand a parent its background subagent `id`'s settled job result. */
const jobResultRecords: Record<string, (main: SessionManager, id: string, status: "completed" | "failed") => void> = {
	"its async-result delivery": (main, id, status) => {
		const details: AsyncResultDetails = {
			jobs: [{ jobId: id, type: "task", status, agentId: id, label: `${id} task`, durationMs: 5 }],
		};
		main.appendCustomMessageEntry(ASYNC_RESULT_MESSAGE_TYPE, `Background job ${id} ${status}.`, true, details);
	},
	"a wait that returned it": (main, id, status) => {
		main.appendMessage(
			assistant({
				content: [{ type: "toolCall", id: `call_wait_${status}`, name: "wait", arguments: {} }],
				stopReason: "toolUse",
			}),
		);
		const details: CoordinationDetails = {
			op: "wait",
			jobs: [
				{
					id,
					type: "task",
					status,
					label: `${id} task`,
					durationMs: 5,
					...(status === "failed" ? { errorText: KEY_ERROR } : { resultText: "first part done" }),
					agentUrlId: id,
				},
			],
		};
		main.appendMessage({
			role: "toolResult",
			toolCallId: `call_wait_${status}`,
			toolName: "wait",
			content: [{ type: "text", text: `### ${id} [task] — ${status}` }],
			details,
			isError: false,
			timestamp: Date.now(),
		});
	},
};

describe("restoreSession (omp --restore)", () => {
	const ids = [
		"Cut",
		"Done",
		"Killed",
		"Stranded",
		"Refused",
		"ClearedHere",
		"ErrorHere",
		"Older",
		"Left",
		"Current",
		"Held",
		"Outer",
		"Inner",
		"Awaited",
		"Started",
		"Delivered",
		"FollowedUp",
		"Unsettled",
		"Streamed",
		"Spawned",
		"PoolWorker",
		"Replaced",
		"Vibe-1",
		"Reused",
		"ClockReset",
		"SavedCut",
		"PastWindow",
	];
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;
	/**
	 * The turn {@link keyUnresolvedTurn} builds, built once for the file: building it runs the provider's
	 * `!command` key in a supervised child process (`runShellCommand`), whose start can take seconds on a loaded
	 * machine, past a case's default 5 s timeout. The hook's own timeout covers the command's 10 s bound.
	 */
	let keyUnresolvedMessages: Message[] = [];
	beforeAll(async () => {
		const dir = TempDir.createSync("@pi-restore-key-unresolved-turn-");
		try {
			keyUnresolvedMessages = await keyUnresolvedTurn(dir.path());
		} finally {
			dir.removeSync();
		}
	}, 30_000);

	afterEach(async () => {
		vi.restoreAllMocks();
		setSystemTime();
		for (const id of ids) AgentRegistry.global().unregister(id);
		VibeSessionRegistry.resetGlobalForTests();
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	/**
	 * Restores the parent session `main` in a new process, as its last one left it: what went on, and
	 * the parent's own resumed turn, called with the cut-off calls that started relaunched subagents.
	 */
	async function restoreParent(main: SessionManager, mainFile: string, storage?: SessionStorage) {
		const sessionManager = restoringSessionManager(mainFile, main.getEntries(), main.getLeafId());
		await main.close();
		return restoreWith(sessionManager, storage);
	}

	/** Restores the parent session `sessionManager` gives ({@link restoringSessionManager}), as {@link restoreParent} does. */
	async function restoreWith(sessionManager: RestoringSessionManager, storage?: SessionStorage) {
		manager = new AsyncJobManager({});
		manager.registerDeliverySink(MAIN_AGENT_ID, () => {});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async options => subagentResult(options.id));
		const restoreTurn = vi.fn(async (_options: RestoreSkippedCalls) => false);
		const outcome = await restoreSession(
			{
				sessionManager,
				asyncJobManager: manager,
				settings: Settings.isolated(),
				restoreInterruptedTurn: restoreTurn,
			} as unknown as AgentSession,
			{ storage },
		);
		for (const id of outcome.subagents) await manager.getJob(id)?.promise;
		return { outcome, followUp, restoreTurn, sessionManager };
	}

	/**
	 * How long restore may run in {@link restoreParentInWorker} before the test calls it hung: a real timer, since the
	 * loop it catches spins on another thread, which no fake clock drives. It is cleared as soon as restore ends.
	 */
	const RESTORE_DEADLINE_MS = 10_000;

	/**
	 * The timeout of a test that restores in {@link restoreParentInWorker}: loading the worker takes seconds, and
	 * {@link RESTORE_DEADLINE_MS} must fire first, so a hang fails that test with its own message.
	 */
	const WORKER_TEST_TIMEOUT_MS = 30_000;

	/**
	 * Restores `main` as {@link restoreParent} does, through {@link restoringSessionManager}, but on a worker thread,
	 * and fails the test when restore has not ended {@link RESTORE_DEADLINE_MS} after the worker loaded. A walk over
	 * the transcript's parents that never ends is a synchronous loop: on the test's own thread it would block every
	 * timer, so no per-test timeout could fire and the whole run would hang. `extraEntries` join the parent's entries
	 * as a file holding them would give them (a corrupt one). The worker's job manager is a stub: relaunched subagents'
	 * jobs are neither registered nor run.
	 * Returns the outcome, and the context of each warning that a transcript holds entries whose parents run in a cycle.
	 */
	async function restoreParentInWorker(
		main: SessionManager,
		mainFile: string,
		extraEntries: readonly SessionEntry[] = [],
	): Promise<{ outcome: RestoreOutcome; cycleWarnings: unknown[] }> {
		const entries = [...main.getEntries(), ...extraEntries];
		const leafId = main.getLeafId();
		await main.close();
		const worker = new Worker(new URL("../fixtures/restore-worker.ts", import.meta.url).href, { type: "module" });
		const done = Promise.withResolvers<{ outcome: RestoreOutcome; warnings: Parameters<typeof logger.warn>[] }>();
		let deadline: Timer | undefined;
		worker.addEventListener("message", (event: MessageEvent) => {
			if (event.data === "ready") {
				deadline = setTimeout(
					() => done.reject(new Error(`restore did not end within ${RESTORE_DEADLINE_MS} ms`)),
					RESTORE_DEADLINE_MS,
				);
				worker.postMessage({ mainFile, entries, leafId });
			} else if (event.data.error !== undefined) {
				done.reject(new Error(event.data.error));
			} else {
				done.resolve(event.data);
			}
		});
		worker.addEventListener("error", event => done.reject(event.error ?? new Error(event.message)));
		try {
			const { outcome, warnings } = await done.promise;
			const cycleWarnings = warnings.filter(([message]) => message.includes("cycle")).map(([, context]) => context);
			return { outcome, cycleWarnings };
		} finally {
			clearTimeout(deadline);
			worker.terminate();
		}
	}

	/** A parent session that asked for work: its file, and the manager that writes it. */
	function openParent(storage?: SessionStorage): { main: SessionManager; mainFile: string; cwd: string } {
		tempDir = TempDir.createSync("@pi-restore-parent-waits-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		return { main, mainFile, cwd };
	}

	/**
	 * Two off-branch entries a corrupt file can hold, each the other's parent. `activeLeafId` keeps the leaf the file
	 * selected when they are its last records.
	 */
	function parentCycle(activeLeafId?: string): SessionEntry[] {
		const timestamp = new Date().toISOString();
		return [
			{ type: "custom", id: "cycle-a", parentId: "cycle-b", timestamp, customType: "note", data: {}, activeLeafId },
			{ type: "custom", id: "cycle-b", parentId: "cycle-a", timestamp, customType: "note", data: {}, activeLeafId },
		] as unknown as SessionEntry[];
	}

	it("goes on with each subagent cut off mid-turn as a job its parent receives, not with finished or killed ones", async () => {
		tempDir = TempDir.createSync("@pi-restore-subagents-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await main.close();
		await writeSubagent(mainFile, cwd, "Cut", cutOff, { agent: "scout" });
		await writeSubagent(mainFile, cwd, "Done", finished);
		const killed = await writeSubagent(mainFile, cwd, "Killed", cutOff);
		await fs.writeFile(getAgentTombstonePath(killed), "");

		manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink(MAIN_AGENT_ID, jobId => {
			delivered.push(jobId);
		});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(subagentResult("Cut"));
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: restoringSessionManager(mainFile, [], null),
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: restoreTurn,
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome).toEqual({ turn: true, subagents: ["Cut"] });
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({
			id: "Cut",
			agent: { name: "Cut" },
			restore: true,
			message: "Cut task",
			softRequestBudget: 100,
		});
		await manager.getJob("Cut")!.promise;
		await manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
		expect(delivered).toEqual(["Cut"]);
	});

	it("goes on with the subagent the session's last run left mid-turn, not one an earlier run cut off and later runs left alone", async () => {
		// If this regresses, `--restore` relaunches a subagent an earlier process cut off that no later run went on with,
		// and days-old work runs again: on 2026-12-24 a restore relaunched five subagents a 2026-12-18 SIGTERM had cut
		// off, whose parent had run on for six days since.
		const tick = clockFrom(Date.parse("2026-12-18T10:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		// The run a SIGTERM ends: it cuts Older's turn off and closes it, as a dispose for the process exit does.
		recordSessionActivation(main);
		tick();
		await writeSubagent(mainFile, cwd, "Older", [
			...cutOff,
			assistant({ stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR }),
		]);
		tick();
		main.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "sigterm",
			kind: "signal",
			recordedAt: new Date().toISOString(),
		});
		// The last run resumes the session without going on with Older, works on, and starts Current; a SIGHUP ends it.
		const next = clockFrom(Date.parse("2026-12-24T15:00:00.000Z"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "go on", timestamp: Date.now() });
		next();
		await writeSubagent(mainFile, cwd, "Current", cutOff);
		next();
		main.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "sighup",
			kind: "signal",
			recordedAt: new Date().toISOString(),
		});
		next();

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toEqual(["Current"]);
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]?.[0]).toMatchObject({ id: "Current", restore: true, message: "Current task" });
	});

	it("goes on again with a subagent the last run's restore relaunched, though that run ended before the subagent wrote", async () => {
		// A restore records each relaunch in the session before the relaunch starts. If this regresses, a second process
		// end before a relaunched subagent writes its transcript loses it: its conversation last moved in the run before.
		const tick = clockFrom(Date.parse("2026-12-18T10:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		await writeSubagent(mainFile, cwd, "Older", cutOff); // cut off before the run the first restore goes on with
		tick();
		recordSessionActivation(main);
		tick();
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		tick();
		const first = await restoreParent(main, mainFile);
		expect(first.outcome.subagents).toEqual(["Cut"]);
		const reactivated = first.sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType === "subagent_reactivation" ? [entry.data] : [],
			);
		expect(reactivated).toEqual(["Cut"]);

		// The first restore's process ends before Cut writes anything (its follow-up turn is mocked), and another restores.
		await manager?.dispose({ timeoutMs: 1000 });
		vi.restoreAllMocks();
		tick();
		const second = await restoreWith(
			restoringSessionManager(mainFile, first.sessionManager.getEntries(), first.sessionManager.getLeafId()),
		);

		expect(second.outcome.subagents).toEqual(["Cut"]);
		expect(second.followUp).toHaveBeenCalledTimes(1);
	});

	/**
	 * A parent that left a `task` call cut off, with the activation of the run restore goes on with, and the
	 * worker that call started, written by `write`. Restore must go on with that worker and name its call to the
	 * parent's resumed turn, so the parent does not make the same `task` call a second time.
	 *
	 * Each case writes the worker so that its records' own timestamps are older than the run, while the time
	 * restore judges it by — the last message of its branch, an interrupted-turn record counting at the cut time
	 * it carries — is not. A discovery that bounds its reads by record timestamps drops the worker and, with it,
	 * the parent's guard against replaying the call.
	 */
	async function restoreWorkerOfLastRun(
		id: string,
		write: (context: { mainFile: string; cwd: string; runStartedAt: number }) => Promise<void>,
	) {
		const tick = clockFrom(Date.parse("2026-12-24T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		recordSessionActivation(main);
		const runStartedAt = Date.now();
		tick();
		main.appendMessage(toolCallMessage("call_task", "task"));
		appendExecutionStart(main, "call_task", "task");
		await write({ mainFile, cwd, runStartedAt });
		setSystemTime(new Date(runStartedAt + 2_000));
		return restoreParent(main, mainFile);
	}

	/** The record exit recovery closes a cut-off turn with, counting at the cut time `cutAt` it carries. */
	function interruptedTurnAbort(cutAt: number): AssistantMessage {
		return assistant({ stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR, timestamp: cutAt });
	}

	it("goes on with a worker whose cut-off turn the run left after a clock reset wrote its records back in time", async () => {
		// The process wrote the recovery record with a clock that had moved backward, so every record of the
		// transcript reads older than the run that wrote them, while the turn was cut off during that run.
		const { outcome, restoreTurn } = await restoreWorkerOfLastRun("ClockReset", async ctx => {
			setSystemTime(new Date(ctx.runStartedAt - 600));
			await writeSubagent(
				ctx.mainFile,
				ctx.cwd,
				"ClockReset",
				[...cutOff, interruptedTurnAbort(ctx.runStartedAt + 1_500)],
				{ spawnCallId: "call_task" },
			);
		});

		expect(outcome.subagents).toEqual(["ClockReset"]);
		expect(restoreTurn).toHaveBeenCalledWith({ relaunched: { call_task: ["ClockReset"] } });
	});

	it("goes on with a worker whose recovery record keeps a cut time later than every record of its transcript", async () => {
		// Exit recovery writes the interrupted-turn record at the time the exit it reads gives for the cut, which
		// can be later than the write: the saved cut time is what restore judges, as `lastMessageTime` reads it.
		const { outcome, restoreTurn } = await restoreWorkerOfLastRun("SavedCut", async ctx => {
			setSystemTime(new Date(ctx.runStartedAt - 500));
			await writeSubagent(
				ctx.mainFile,
				ctx.cwd,
				"SavedCut",
				[...cutOff, interruptedTurnAbort(ctx.runStartedAt + 50)],
				{ spawnCallId: "call_task" },
			);
		});

		expect(outcome.subagents).toEqual(["SavedCut"]);
		expect(restoreTurn).toHaveBeenCalledWith({ relaunched: { call_task: ["SavedCut"] } });
	});

	it("goes on with a worker whose last message lies before the tail window, under records the run wrote after it", async () => {
		// The transcript ends in records that are no messages, so a tail window holds none of its conversation: the
		// time restore judges this worker by is not in that window at all, and only the whole transcript gives it.
		const { outcome, restoreTurn } = await restoreWorkerOfLastRun("PastWindow", async ctx => {
			setSystemTime(new Date(ctx.runStartedAt - 500));
			const file = await writeSubagent(
				ctx.mainFile,
				ctx.cwd,
				"PastWindow",
				[...cutOff, interruptedTurnAbort(ctx.runStartedAt + 1)],
				{ spawnCallId: "call_task" },
			);
			const sub = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
			// Three records of about 1 KiB each: the 3 KiB tail window holds two of them whole and part of the
			// third, so it parses as a window of its own and holds no message at all.
			for (const line of ["a", "b", "c"]) sub.appendCustomEntry("note", line.repeat(900));
			await sub.close();
		});

		expect(outcome.subagents).toEqual(["PastWindow"]);
		expect(restoreTurn).toHaveBeenCalledWith({ relaunched: { call_task: ["PastWindow"] } });
	});

	it("flushes each relaunch's reactivation record to the session's store before the relaunch starts", async () => {
		// A store that publishes appends later (SQL, indexed) holds a record only once the session flushes. If this
		// regresses, a process that ends as a relaunch starts can leave no record of it: the next restore reads the
		// subagent's conversation as older than the run, and leaves it.
		const { main, mainFile, cwd } = openParent();
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		const sessionManager = restoringSessionManager(mainFile, main.getEntries(), main.getLeafId());
		await main.close();
		const events: string[] = [];
		const append = sessionManager.appendCustomEntry;
		sessionManager.appendCustomEntry = (customType, data) => {
			events.push(`append ${customType} ${String(data)}`);
			return append(customType, data);
		};
		sessionManager.flush = async () => {
			await Promise.resolve();
			events.push("flushed");
		};
		const register = AsyncJobManager.prototype.register;
		vi.spyOn(AsyncJobManager.prototype, "register").mockImplementation(function (this: AsyncJobManager, ...args) {
			events.push(`register ${args[1]}`);
			return register.apply(this, args);
		});

		const { outcome } = await restoreWith(sessionManager);

		expect(outcome.subagents).toEqual(["Cut"]);
		expect(events).toEqual(["append subagent_reactivation Cut", "flushed", "register Cut"]);
	});

	it.each(["the interrupted-turn record", "only the results of its pending calls"] as const)(
		"leaves a subagent an earlier run cut off whose turn the last run only repaired as it opened it, writing %s",
		async written => {
			// Opening a parked subagent (to show it, say) runs exit recovery on its transcript (`sdk.ts`): it writes the
			// interrupted results of its pending calls, then the interrupted-turn record, stamped as written then; a process
			// that dies between the two leaves the results alone. If this regresses, either record of a turn an earlier run
			// cut off reads as work of the last run, and the subagent is relaunched.
			const tick = clockFrom(Date.parse("2026-12-18T10:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			recordSessionActivation(main);
			tick();
			const olderFile = await writeSubagent(mainFile, cwd, "Older", cutOff);
			const older = await SessionManager.open(olderFile, undefined, undefined, { suppressBreadcrumb: true });
			older.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
				reason: "sigterm",
				kind: "signal",
				recordedAt: new Date().toISOString(),
			});
			await older.close();
			const next = clockFrom(Date.parse("2026-12-24T15:00:00.000Z"));
			recordSessionActivation(main);
			next();
			// The last run opens Older without prompting it, and exit recovery repairs its cut-off turn.
			const opened = await SessionManager.open(olderFile, undefined, undefined, { suppressBreadcrumb: true });
			const branch = opened.getBranch();
			const abort = createInterruptedTurnAbortMessage(branch);
			const results = createInterruptedToolResults(branch);
			if (!abort || results.length === 0) throw new Error("Expected exit recovery to repair Older's turn");
			for (const result of results) opened.appendMessage(result);
			if (written === "the interrupted-turn record") opened.appendMessage(abort);
			await opened.close();
			await writeSubagent(mainFile, cwd, "Current", cutOff);
			next();

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(["Current"]);
		},
	);

	it("restores no subagent of a session an older omp last ran, which records no activation", async () => {
		// Nothing tells that session's runs apart, so a subagent cut off days ago reads as one its last process cut off.
		const { main, mainFile, cwd } = openParent();
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		const sessionManager = restoringSessionManager(mainFile, main.getEntries(), main.getLeafId(), false);
		await main.close();

		const { outcome, followUp } = await restoreWith(sessionManager);

		expect(outcome.subagents).toEqual([]);
		expect(followUp).not.toHaveBeenCalled();
	});

	/** A top-level session on `sessionManager`, as interactive mode runs one; disposed by `close`. */
	async function topLevelSession(sessionManager: SessionManager) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled test model");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: createMockModel({ handler: () => ({ content: ["done"] }) }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const close = async () => {
			await session.dispose();
			authStorage.close();
		};
		return { session, close };
	}

	it("goes on with a subagent of the session a /new in the last run started", async () => {
		// `/new` records the new session's activation. If this regresses, the new session holds no run boundary, and its
		// restore relaunches nothing.
		const tick = clockFrom(Date.parse("2026-12-24T15:00:00.000Z"));
		const { main, cwd } = openParent();
		const { session, close } = await topLevelSession(main);
		try {
			expect(await session.newSession()).toBe(true);
			const newFile = main.getSessionFile();
			if (!newFile) throw new Error("Expected the new session's file");
			tick();
			main.appendMessage({ role: "user", content: "new work", timestamp: Date.now() });
			await main.ensureOnDisk();
			await writeSubagent(newFile, cwd, "Cut", cutOff);
			tick();

			const { outcome } = await restoreWith(
				restoringSessionManager(newFile, main.getEntries(), main.getLeafId(), false),
			);

			expect(outcome.subagents).toEqual(["Cut"]);
		} finally {
			await close();
		}
	});

	it("goes on only with the work begun after a switch back to a session an earlier run left", async () => {
		// A switch to another session records its activation. If this regresses, a subagent an earlier run left in the
		// session switched to reads as the last run's, and is relaunched.
		const tick = clockFrom(Date.parse("2026-12-18T10:00:00.000Z"));
		const { main: target, mainFile: targetFile, cwd } = openParent();
		recordSessionActivation(target); // the earlier run on the session switched to
		tick();
		await writeSubagent(targetFile, cwd, "Older", cutOff);
		await target.ensureOnDisk();
		await target.close();
		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const { session, close } = await topLevelSession(current);
		try {
			tick();
			expect(await session.switchSession(targetFile)).toBe(true);
			tick();
			await writeSubagent(targetFile, cwd, "Current", cutOff);
			tick();
			await current.flush();

			const { outcome } = await restoreWith(
				restoringSessionManager(targetFile, current.getEntries(), current.getLeafId(), false),
			);

			expect(outcome.subagents).toEqual(["Current"]);
		} finally {
			await close();
		}
	});

	it.each(["prompt", "tool result"] as const)(
		"bounds restore reads with 2,000 large finished subagent transcripts (%s)",
		async body => {
			const storage = new MemorySessionStorage();
			const { main, mainFile, cwd } = openParent(storage);
			const largeText = "x".repeat(200_000);
			const longFinished: Message[] =
				body === "prompt"
					? [{ role: "user", content: largeText, timestamp: Date.now() }, finished[1]!]
					: [
							...cutOff,
							{
								role: "toolResult",
								toolCallId: "call_1",
								toolName: "read",
								content: [{ type: "text", text: largeText }],
								isError: false,
								timestamp: Date.now(),
							},
							finished[1]!,
						];
			for (let index = 0; index < 2_000; index++) {
				await writeSubagent(mainFile, cwd, `Finished${index}`, longFinished, { storage, normalExit: true });
			}
			const cutFile = await writeSubagent(mainFile, cwd, "Cut", cutOff, { storage });
			const fullReads: string[] = [];
			let bytesRead = 0;
			const read = storage.readText.bind(storage);
			const slices = storage.readTextSlices.bind(storage);
			vi.spyOn(storage, "readText").mockImplementation(async file => {
				const text = await read(file);
				if (file !== mainFile) {
					fullReads.push(file);
					bytesRead += Buffer.byteLength(text);
				}
				return text;
			});
			vi.spyOn(storage, "readTextSlices").mockImplementation(async (file, prefix, suffix) => {
				const windows = await slices(file, prefix, suffix);
				if (file !== mainFile) bytesRead += Buffer.byteLength(windows[0]) + Buffer.byteLength(windows[1]);
				return windows;
			});
			try {
				const { outcome, followUp } = await restoreParent(main, mainFile, storage);
				expect(outcome.subagents).toEqual(["Cut"]);
				expect(followUp).toHaveBeenCalledTimes(1);
				expect(followUp.mock.calls[0]?.[0]).toMatchObject({ id: "Cut", restore: true, message: "Cut task" });
				console.info("Restore I/O:", { relaunched: outcome.subagents, fullReads: fullReads.length, bytesRead });
				expect(fullReads.length).toBe(1);
				expect(fullReads[0]).toBe(cutFile);
				expect(bytesRead).toBeLessThan(9 * 1024 * 1024);
			} finally {
				for (let index = 0; index < 2_000; index++) AgentRegistry.global().unregister(`Finished${index}`);
			}
		},
		60_000,
	);

	it("relaunches the worker from the restored root when another root has the same id", async () => {
		const { main, mainFile, cwd } = openParent();
		const otherFile = path.join(cwd, "other.jsonl");
		AgentRegistry.global().register({
			id: "Cut",
			displayName: "Cut",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "parked",
			session: null,
			sessionFile: path.join(otherFile.slice(0, -6), "Cut.jsonl"),
		});
		const file = await writeSubagent(mainFile, cwd, "Cut", cutOff);
		const { outcome, followUp } = await restoreParent(main, mainFile);
		expect(outcome.subagents).toEqual(["Cut"]);
		expect(AgentRegistry.global().get("Cut")?.sessionFile).toBe(file);
		expect(followUp.mock.calls[0]?.[0]).toMatchObject({ id: "Cut", expectedSessionFile: file });
	});

	it.each(["finished", "header-only", "foreign owner"] as const)("judges a child of a %s ancestor", async ancestor => {
		const { main, mainFile, cwd } = openParent();
		const outerFile = path.join(mainFile.slice(0, -6), "Outer.jsonl");
		if (ancestor === "finished") {
			await writeSubagent(mainFile, cwd, "Outer", finished);
		} else {
			const outer = await SessionManager.open(outerFile, undefined, undefined, {
				initialCwd: cwd,
				parentSession: mainFile,
				suppressBreadcrumb: true,
			});
			await outer.ensureOnDisk();
			await outer.close();
		}
		const childFile = await writeSubagent(outerFile, cwd, "Inner", cutOff);
		const registry = AgentRegistry.global();
		const foreignFile = path.join(cwd, "different-root", "Outer.jsonl");
		if (ancestor === "foreign owner") {
			registry.register({
				id: "Outer",
				displayName: "Outer",
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				status: "parked",
				sessionFile: foreignFile,
			});
		}

		const { outcome } = await restoreParent(main, mainFile);
		if (ancestor === "foreign owner") {
			expect(outcome.subagents).toEqual([]);
			expect(registry.get("Inner")).toBeUndefined();
			expect(registry.get("Outer")?.sessionFile).toBe(foreignFile);
			return;
		}
		expect(outcome.subagents).toEqual(["Inner"]);
		const child = AgentRegistry.global().get("Inner");
		expect(child?.sessionFile).toBe(childFile);
		expect(child?.parentId).toBe("Outer");
		expect(AgentRegistry.global().get("Outer")?.sessionFile).toBe(ancestor === "finished" ? outerFile : undefined);
	});

	it.each([false, true])(
		"checks ownership across two header-only ancestors (foreign owner: %s)",
		async foreignOwner => {
			const { main, mainFile, cwd } = openParent();
			const outerFile = path.join(mainFile.slice(0, -6), "Outer.jsonl");
			const middleFile = path.join(outerFile.slice(0, -6), "Middle.jsonl");
			for (const [file, parentSession] of [
				[outerFile, mainFile],
				[middleFile, outerFile],
			] as const) {
				const ancestor = await SessionManager.open(file, undefined, undefined, {
					initialCwd: cwd,
					parentSession,
					suppressBreadcrumb: true,
				});
				await ancestor.ensureOnDisk();
				await ancestor.close();
			}
			const childFile = await writeSubagent(middleFile, cwd, "Inner", cutOff);
			const registry = AgentRegistry.global();
			const foreignFile = path.join(cwd, "different-root", "Outer.jsonl");
			if (foreignOwner) {
				registry.register({
					id: "Outer",
					displayName: "Outer",
					kind: "sub",
					parentId: MAIN_AGENT_ID,
					session: null,
					status: "parked",
					sessionFile: foreignFile,
				});
			}

			const { outcome } = await restoreParent(main, mainFile);
			expect(registry.get("Middle")).toBeUndefined();
			expect(registry.get("Outer")?.sessionFile).toBe(foreignOwner ? foreignFile : undefined);
			expect(outcome.subagents).toEqual(foreignOwner ? [] : ["Inner"]);
			if (foreignOwner) expect(registry.get("Inner")).toBeUndefined();
			else expect(registry.get("Inner")).toMatchObject({ sessionFile: childFile, parentId: "Middle" });
		},
	);

	it("relaunches behind a torn record but not a real reset with the same tail window", async () => {
		const storage = new MemorySessionStorage();
		const { main, mainFile, cwd } = openParent(storage);
		const timestamp = new Date().toISOString();
		const prefix =
			[
				{ type: "session", id: "header", version: 3, timestamp, cwd },
				{
					type: "session_init",
					id: "init",
					parentId: null,
					timestamp,
					systemPrompt: ["prompt"],
					tools: ["read"],
					task: "worker task",
				},
				{
					type: "message",
					id: "u",
					parentId: "init",
					timestamp,
					message: { role: "user", content: "work", timestamp: Date.now() },
				},
			]
				.map(record => JSON.stringify(record))
				.join("\n") + "\n".repeat(5_000);
		const suffix = " ".repeat(5_000) + '\n{"type":"reset_boundary","id":"reset","parentId":"u"}\n';
		const valid = prefix + '{"type":"custom","id":"unused","parentId":"u"}' + suffix;
		const torn = prefix + '{"unfinished":' + suffix;
		expect(torn.slice(0, 4_096)).toBe(valid.slice(0, 4_096));
		expect(torn.slice(-4_096)).toBe(valid.slice(-4_096));
		await storage.writeText(path.join(mainFile.slice(0, -6), "Done.jsonl"), valid);
		await storage.writeText(path.join(mainFile.slice(0, -6), "Cut.jsonl"), torn);
		const finishedFile = path.join(mainFile.slice(0, -6), "Older.jsonl");
		const reply = {
			type: "message",
			id: "answer",
			parentId: "u",
			timestamp,
			message: assistant({ content: [{ type: "text", text: "x".repeat(6_000) }] }),
		};
		const exit = {
			type: "custom",
			id: "exit",
			parentId: "answer",
			timestamp,
			customType: SESSION_EXIT_CUSTOM_TYPE,
			data: { kind: "normal", reason: "dispose", recordedAt: timestamp },
		};
		await storage.writeText(
			finishedFile,
			prefix + '{"unfinished":' + " ".repeat(70_000) + `\n${JSON.stringify(reply)}\n${JSON.stringify(exit)}\n`,
		);
		const read = vi.spyOn(storage, "readText");
		const { outcome } = await restoreParent(main, mainFile, storage);
		expect(outcome.subagents).not.toContain("Done");
		expect(outcome.subagents).toEqual(["Cut"]);
		expect(read.mock.calls.some(([file]) => file === finishedFile)).toBe(false);
	});

	it("uses the parent's owed call without reading finished siblings' bodies", async () => {
		const storage = new MemorySessionStorage();
		const { main, mainFile, cwd } = openParent(storage);
		const ids = ["Done", "Worker", "Outer", "Older"];
		const messages: Message[] = [
			{ role: "user", content: "x".repeat(200_000), timestamp: Date.now() },
			assistant({ content: [{ type: "text", text: "Read the notes." }] }),
			{ role: "user", content: "Finish the task.", timestamp: Date.now() },
			finished[1]!,
		];
		for (const id of ids) {
			await writeSubagent(mainFile, cwd, id, messages, { storage, normalExit: true, spawnCallId: "call_old" });
		}
		main.appendMessage(toolCallMessage("call_pool", "eval"));
		await recordEvalAgentJobs({ sessionManager: main } as unknown as ToolSession, ids, "owed", ["call_pool"]);
		main.appendMessage(toolResultMessage("call_pool", "eval", { [SKIP_FLAG]: true }, true));
		const read = vi.spyOn(storage, "readText");
		let windowBytes = 0;
		const slices = storage.readTextSlices.bind(storage);
		vi.spyOn(storage, "readTextSlices").mockImplementation(async (file, prefix, suffix) => {
			const windows = await slices(file, prefix, suffix);
			if (file !== mainFile) windowBytes += Buffer.byteLength(windows[0]) + Buffer.byteLength(windows[1]);
			return windows;
		});
		try {
			const { outcome, restoreTurn } = await restoreParent(main, mainFile, storage);
			expect(outcome.subagents).toEqual([]);
			expect(restoreTurn).toHaveBeenCalledWith({ relaunched: {}, ran: { call_pool: [...ids].sort() } });
			expect(read.mock.calls.filter(([file]) => file !== mainFile)).toHaveLength(0);
			expect(windowBytes).toBeLessThanOrEqual(ids.length * 8_192);
		} finally {
			for (const id of ids) AgentRegistry.global().unregister(id);
		}
	});

	it("does not read finished siblings for an old skip in a finished root", async () => {
		const storage = new MemorySessionStorage();
		const { main, mainFile, cwd } = openParent(storage);
		for (const id of ["Done", "Older"]) {
			await writeSubagent(
				mainFile,
				cwd,
				id,
				[{ role: "user", content: "x".repeat(200_000), timestamp: Date.now() }, finished[1]!],
				{ storage, normalExit: true, spawnCallId: "call_pool" },
			);
		}
		main.appendMessage(toolCallMessage("call_pool", "eval"));
		main.appendMessage(toolResultMessage("call_pool", "eval", { [SKIP_FLAG]: true }, true));
		main.appendMessage(finished[1]!);
		const read = vi.spyOn(storage, "readText");

		const { outcome } = await restoreParent(main, mainFile, storage);
		expect(outcome).toEqual({ subagents: [], turn: false });
		expect(read.mock.calls.filter(([file]) => file !== mainFile)).toHaveLength(0);
	});

	it("warns about corrupt headers with or without a kill marker", async () => {
		const storage = new MemorySessionStorage();
		const { main, mainFile, cwd } = openParent(storage);
		const file = await writeSubagent(
			mainFile,
			cwd,
			"LiveBad",
			[{ role: "user", content: "x".repeat(200_000), timestamp: Date.now() }, finished[1]!],
			{ storage, normalExit: true },
		);
		const contents = await storage.readText(file);
		const corrupt = contents.replace('"type":"session"', '"type":"invalid_header"');
		await storage.writeText(file, corrupt);
		const killedFile = path.join(path.dirname(file), "KilledBad.jsonl");
		await storage.writeText(killedFile, corrupt);
		await fs.mkdir(path.dirname(killedFile), { recursive: true });
		await fs.writeFile(getAgentTombstonePath(killedFile), "");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		const { outcome } = await restoreParent(main, mainFile, storage);
		expect(outcome.subagents).toEqual([]);
		expect(warn).toHaveBeenCalledWith("Subagent transcript unreadable; not restored", { key: "LiveBad" });
		expect(warn).toHaveBeenCalledWith("Subagent transcript unreadable; not restored", { key: "KilledBad" });
	});

	it("agrees with the full reader on deterministic malformed and branched transcripts", async () => {
		const storage = new MemorySessionStorage();
		const { main, mainFile, cwd } = openParent(storage);
		await main.close();
		const timestamp = new Date().toISOString();
		const line = (entry: object) => `${JSON.stringify(entry)}\n`;
		const prefix =
			line({ type: "session", id: "header", version: 3, timestamp, cwd }) +
			line({
				type: "session_init",
				id: "init",
				parentId: null,
				timestamp,
				systemPrompt: ["prompt"],
				tools: ["read"],
				task: "work",
			}) +
			line({ type: "message", id: "u", parentId: "init", timestamp, message: cutOff[0] });
		const shapes = [
			"finished",
			"torn-glued",
			"torn-padded",
			"torn-before-finish",
			"compaction",
			"branch-switch",
			"null-leaf",
			"dangling-leaf",
			"credential-error",
		] as const;
		const expected = new Map<string, boolean>();
		let seed = 0x5eed1e;
		const padding = "<test-padding>";
		for (const boundary of [3_072, 4_096, 16_384, 65_536, 200_000]) {
			for (const shape of shapes) {
				seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
				const marker = { type: "custom", customType: "fixture", timestamp };
				const padded = line({ ...marker, id: "p", parentId: "u", data: padding });
				const answer = line({
					type: "message",
					id: "a",
					parentId: "p",
					timestamp,
					message:
						shape === "credential-error"
							? assistant({ stopReason: "error", credentialUnavailable: true })
							: finished[1],
				});
				const exit = line({
					...marker,
					id: "e",
					parentId: "a",
					customType: SESSION_EXIT_CUSTOM_TYPE,
					data: { kind: "normal", reason: "dispose", recordedAt: timestamp },
				});
				const reset = line({ type: "reset_boundary", id: "r", parentId: "u", timestamp });
				const torn = '{"unfinished":' + padding;
				const body = {
					finished: padded + answer + exit,
					"torn-glued": torn + reset,
					"torn-padded": torn + "\n" + reset,
					"torn-before-finish": torn + "\n" + answer + exit,
					compaction:
						padded +
						line({
							type: "compaction",
							id: "c",
							parentId: "p",
							timestamp,
							firstKeptEntryId: "u",
							summary: "summary",
							tokensBefore: 1,
						}),
					"branch-switch":
						padded + answer + exit + line({ ...marker, id: "fork", parentId: "e", activeLeafId: "u" }),
					"null-leaf":
						padded + answer + exit + line({ ...marker, id: "clear", parentId: "e", activeLeafId: null }),
					"dangling-leaf": line({ ...marker, id: "d", parentId: "u", activeLeafId: "missing", data: padding }),
					"credential-error": padded + answer + exit,
				}[shape];
				const key = `${shape}-${boundary}`;
				const file = path.join(mainFile.slice(0, -6), `${key}.jsonl`);
				const template = prefix + body;
				const size = boundary + (seed % 9) - 4;
				const paddingBytes = size - Buffer.byteLength(template) + padding.length;
				await storage.writeText(file, template.replace(padding, " ".repeat(paddingBytes)));
				const loaded = await subSessionsModule.loadSubSession(
					{ key, file, parent: null, agentId: key, aborted: false, compressed: false },
					storage,
				);
				if (!loaded) throw new Error(`Expected a readable fixture: ${key}`);
				expected.set(key, hasRestorableTurn(activeBranch(loaded.entries, loaded.leafId)));
			}
		}
		const read = vi.spyOn(storage, "readText");
		const { subSessions } = await readRestoreTranscripts(mainFile, storage, sub => ({ id: sub.agentId }));
		expect(expected.get("finished-200000")).toBe(false);
		expect(expected.get("torn-padded-200000")).toBe(true);
		for (const [key, restorable] of expected) {
			expect(Object.hasOwn(subSessions, key), key).toBe(restorable);
		}
		expect(read.mock.calls.some(([file]) => path.basename(file) === "finished-200000.jsonl")).toBe(false);
	});

	it("keeps no subagent transcript it read while a subagent it relaunched still runs", async () => {
		// If this regresses, every transcript `--restore` read stays in memory for as long as any relaunched
		// subagent runs: on a session with hundreds of subagents, gigabytes for hours.
		const { main, mainFile, cwd } = openParent();
		await main.close();
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		await writeSubagent(mainFile, cwd, "Done", finished);
		manager = new AsyncJobManager({});
		manager.registerDeliverySink(MAIN_AGENT_ID, () => {});
		const { promise: turnEnds, resolve: endTurn } = Promise.withResolvers<SingleResult>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(() => turnEnds);
		const load = subSessionsModule.loadSubSession;
		const collected: WeakRef<SessionEntry>[] = [];
		const loader = vi.spyOn(subSessionsModule, "loadSubSession").mockImplementation(async (...args) => {
			const sub = await load(...args);
			// Both the loaded entries and the selected branch hold this message entry.
			const message = sub?.entries.find(entry => entry.type === "message");
			if (message) collected.push(new WeakRef(message));
			return sub;
		});

		const outcome = await restoreSession({
			sessionManager: restoringSessionManager(mainFile, [], null),
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession);
		expect(outcome.subagents).toEqual(["Cut"]);
		expect(manager.getJob("Cut")?.status).toBe("running");
		// The spy's own record of the call's result would hold the transcripts.
		loader.mockClear();
		for (let round = 0; round < 5 && collected.some(ref => ref.deref() !== undefined); round++) {
			// A WeakRef keeps its target until the current task ends: let one end, with no timer, before collecting.
			const { promise: taskEnded, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await taskEnded;
			Bun.gc(true);
		}
		expect(collected).toHaveLength(2);
		expect(collected.every(ref => ref.deref() === undefined)).toBe(true);

		endTurn(subagentResult("Cut"));
		await manager.getJob("Cut")!.promise;
	});

	it("row 8: relaunches a subagent whose turn ended because its key could not be resolved, even after a normal exit", async () => {
		// If this regresses, the stranded subagent is never relaunched: its failed turn reads as final.
		tempDir = TempDir.createSync("@pi-restore-key-unresolved-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		const mainEntries = main.getEntries();
		const mainLeafId = main.getLeafId();
		await main.close();
		// The worker's process exited normally on the failed turn.
		await writeSubagent(mainFile, cwd, "Stranded", keyUnresolvedMessages, { normalExit: true });
		// A turn the provider refused is final, as before.
		await writeSubagent(
			mainFile,
			cwd,
			"Refused",
			[
				{ role: "user", content: "work", timestamp: Date.now() },
				assistant({
					stopReason: "error",
					errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"bad request"}}',
				}),
			],
			{ normalExit: true },
		);

		manager = new AsyncJobManager({});
		manager.registerDeliverySink(MAIN_AGENT_ID, () => {});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockResolvedValue(subagentResult("Stranded"));
		const session = {
			sessionManager: restoringSessionManager(mainFile, mainEntries, mainLeafId),
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => false),
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome).toEqual({ turn: false, subagents: ["Stranded"] });
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "Stranded", restore: true, message: "Stranded task" });
		await manager.getJob("Stranded")!.promise;
	});

	it("row 8: judges each subagent by the branch its transcript selects, not by entries on other branches", async () => {
		// If this regresses, a turn on an abandoned branch or behind a `/clear` is relaunched, or the selected
		// branch's key-unresolved turn is not.
		tempDir = TempDir.createSync("@pi-restore-branches-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		const mainEntries = main.getEntries();
		const mainLeafId = main.getLeafId();
		await main.close();
		const keyUnresolved = assistant({
			stopReason: "error",
			errorMessage: "Retry budget exhausted after 2 retries: No API key for provider: anthropic",
			credentialUnavailable: true,
		});
		const writeBranches = async (id: string, layout: (sub: SessionManager, root: string) => void) => {
			const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
			const sub = await SessionManager.open(file, undefined, undefined, {
				initialCwd: cwd,
				parentSession: mainFile,
				suppressBreadcrumb: true,
			});
			sub.appendSessionInit({ systemPrompt: ["sub prompt"], task: `${id} task`, tools: ["read", "yield"] });
			layout(sub, sub.appendMessage({ role: "user", content: "work", timestamp: Date.now() }));
			sub.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
				reason: "dispose",
				kind: "normal",
				recordedAt: new Date().toISOString(),
			});
			await sub.close();
		};
		// The selected branch was cleared; the key-unresolved turn sits on another branch, written later.
		await writeBranches("ClearedHere", (sub, root) => {
			sub.appendResetBoundary();
			sub.appendMessageToBranch(keyUnresolved, root);
		});
		// The selected branch ends on the key-unresolved turn; a `/clear` sits on an abandoned branch.
		await writeBranches("ErrorHere", (sub, root) => {
			const failed = sub.appendMessage(keyUnresolved);
			sub.branch(root);
			sub.appendResetBoundary();
			sub.branch(failed);
		});

		manager = new AsyncJobManager({});
		manager.registerDeliverySink(MAIN_AGENT_ID, () => {});
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(subagentResult("ErrorHere"));
		const session = {
			sessionManager: restoringSessionManager(mainFile, mainEntries, mainLeafId),
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => false),
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome).toEqual({ turn: false, subagents: ["ErrorHere"] });
		await manager.getJob("ErrorHere")!.promise;
	});

	it("loads the full transcript when its selected leaf is outside the tail window", async () => {
		const { main, mainFile, cwd } = openParent();
		const file = path.join(mainFile.slice(0, -6), "Cut.jsonl");
		const sub = await SessionManager.open(file, undefined, undefined, {
			initialCwd: cwd,
			parentSession: mainFile,
			suppressBreadcrumb: true,
		});
		sub.appendSessionInit({ systemPrompt: ["sub prompt"], task: "Cut task", tools: ["read"] });
		const input = sub.appendMessage(cutOff[0]!);
		sub.appendMessage(cutOff[1]!);
		sub.appendMessageToBranch(assistant({ content: [{ type: "text", text: "x".repeat(200_000) }] }), input);
		await sub.close();

		const { outcome, followUp } = await restoreParent(main, mainFile);
		expect(outcome.subagents).toEqual(["Cut"]);
		expect(followUp).toHaveBeenCalledTimes(1);
	});

	it("relaunches a subagent of the parent's current conversation, not one of a branch it left or from before its /clear", async () => {
		// If this regresses, `--restore` relaunches a subagent of work its parent left behind, and the parent
		// receives a result for a job its current conversation never started.
		tempDir = TempDir.createSync("@pi-restore-parent-conversation-");
		const cwd = tempDir.path();
		const start = Date.parse("2026-11-17T12:00:00.000Z");
		setSystemTime(new Date(start));
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		// No `task` result names "Older": the parent's process ended inside the call that spawned it, before the /clear.
		await writeSubagent(mainFile, cwd, "Older", cutOff);
		setSystemTime(new Date(start + 60_000));
		main.appendResetBoundary();
		setSystemTime(new Date(start + 120_000));
		const prompt = main.appendMessage({ role: "user", content: "new work", timestamp: Date.now() });
		// The parent spawned "Left", then went back to its prompt and went on another way.
		appendTaskSpawn(main, "Left");
		await writeSubagent(mainFile, cwd, "Left", cutOff);
		main.branch(prompt);
		// On that way it spawned "Current", and its process ended inside that call: no result names it either.
		main.appendMessage(
			assistant({
				content: [
					{
						type: "toolCall",
						id: "call_Current",
						name: "task",
						arguments: { agent: "task", task: "Current task" },
					},
				],
				stopReason: "toolUse",
			}),
		);
		await writeSubagent(mainFile, cwd, "Current", cutOff);
		const mainEntries = main.getEntries();
		const mainLeafId = main.getLeafId();
		await main.close();
		setSystemTime();

		manager = new AsyncJobManager({});
		manager.registerDeliverySink(MAIN_AGENT_ID, () => {});
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(subagentResult("Current"));
		const session = {
			sessionManager: restoringSessionManager(mainFile, mainEntries, mainLeafId),
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => false),
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome).toEqual({ turn: false, subagents: ["Current"] });
		await manager.getJob("Current")!.promise;
	});

	it("does not relaunch a subagent stranded without its key whose failed result its parent holds, at the top level or under a subagent", async () => {
		// If this regresses, `--restore` relaunches a subagent whose failure its parent's model already acted on, and
		// the parent receives a second result for a call it answered.
		const { main, mainFile, cwd } = openParent();
		await writeSubagent(mainFile, cwd, "Held", stranded, { normalExit: true });
		for (const message of parentTaskCall("Held", "failed")) main.appendMessage(message);
		main.appendMessage(assistant({ content: [{ type: "text", text: "Held could not run." }] }));
		// Outer got Inner's failed result the same way, answered, and finished.
		await writeSubagent(path.join(mainFile.slice(0, -6), "Outer.jsonl"), cwd, "Inner", stranded, {
			normalExit: true,
		});
		await writeSubagent(
			mainFile,
			cwd,
			"Outer",
			[
				{ role: "user", content: "Outer task", timestamp: Date.now() },
				...parentTaskCall("Inner", "failed"),
				assistant({ content: [{ type: "text", text: "Inner could not run." }] }),
			],
			{ normalExit: true },
		);
		appendTaskSpawn(main, "Outer");

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	it("relaunches a subagent stranded without its key while its parent's sync call still waited on it", async () => {
		// If this regresses, the work of a subagent whose parent's process ended while it waited is lost: no result
		// reached the parent, and nothing goes on with it.
		const { main, mainFile, cwd } = openParent();
		for (const message of parentTaskCall("Awaited", "cut off")) main.appendMessage(message);
		await writeSubagent(mainFile, cwd, "Awaited", stranded, { normalExit: true });

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: ["Awaited"] });
		expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "Awaited", restore: true });
	});

	it("does not relaunch a subagent stranded without its key when no parent record says it still waits", async () => {
		// If this regresses, `--restore` treats an absent result as an outstanding wait and sends a
		// second result to a parent that never shows that it waits.
		const { main, mainFile, cwd } = openParent();
		await writeSubagent(mainFile, cwd, "Unrecorded", stranded, { normalExit: true });
		main.appendMessage(assistant({ content: [{ type: "text", text: "Done without it." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	/** Sets the system clock to `start`, and returns a step that moves it one second on. */
	function clockFrom(start: number): () => void {
		let now = start;
		setSystemTime(new Date(now));
		return () => setSystemTime(new Date((now += 1_000)));
	}

	/** The parent's assistant message that calls `toolName` (id `callId`), and nothing else. */
	function toolCallMessage(callId: string, toolName: string): AssistantMessage {
		return assistant({
			content: [{ type: "toolCall", id: callId, name: toolName, arguments: {} }],
			stopReason: "toolUse",
		});
	}

	/** The result of the parent's call `callId` to `toolName`, with `details`. */
	function toolResultMessage(callId: string, toolName: string, details: unknown, isError = false): ToolResultMessage {
		return {
			role: "toolResult",
			toolCallId: callId,
			toolName,
			content: [{ type: "text", text: `${toolName} returned.` }],
			details,
			isError,
			timestamp: Date.now(),
		};
	}

	it("does not relaunch a key-stranded subagent of a backgrounded eval cell that no parent record names", async () => {
		// A backgrounded cell's own result reaches the parent as a job delivery, which names no subagent the cell ran.
		const { main, mainFile, cwd } = openParent();
		appendParentToolResult(main, "eval", { async: { state: "running", jobId: "eval-job", type: "eval" } });
		await writeSubagent(mainFile, cwd, "Background", stranded, { normalExit: true });
		main.appendMessage(assistant({ content: [{ type: "text", text: "Going on." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	for (const [source, toolName, details] of [
		[
			"an eval cell's work pool, whose result names no worker",
			"eval",
			{
				language: "js",
				cells: [{ code: "await pool.run(items)", language: "js", output: "Worker failed.", status: "complete" }],
			},
		],
		[
			"vibe_wait, whose settled list restore does not read",
			"vibe_wait",
			{
				op: "wait",
				screens: [],
				wait: {
					settled: [{ id: "Worker", jobId: "vibe-Worker", status: "failed" }],
					stillRunning: [],
					timedOut: false,
				},
			},
		],
	] as const) {
		it(`does not relaunch a worker whose failure the parent got from ${source}, when a later call of that turn is cut off: the window alone decides`, async () => {
			// If this regresses, the cut-off window opens at the turn's input instead of at the call the process went away
			// inside: a worker whose failure an earlier call of the same turn returned is relaunched, and the parent gets
			// its result a second time.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			tick();
			main.appendMessage(toolCallMessage("call_batch", toolName));
			tick();
			await writeSubagent(mainFile, cwd, "Worker", stranded, { normalExit: true });
			tick();
			main.appendMessage(toolResultMessage("call_batch", toolName, details));
			tick();
			// The turn's next call, which the parent's process went away inside.
			main.appendMessage(toolCallMessage("call_read", "read"));

			const { outcome, followUp } = await restoreParent(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: [] });
			expect(followUp).not.toHaveBeenCalled();
		});
	}

	it("does not relaunch a key-stranded subagent after its parent moved off the branch that ran eval", async () => {
		// If this regresses, restore reads the branch the parent left: its `owed` record reads as a wait, and the
		// parent receives a result for a job its conversation never started.
		const { main, mainFile, cwd } = openParent();
		const beforeEval = main.getLeafId();
		if (!beforeEval) throw new Error("Expected the initial parent branch entry");
		appendAgentJobRecord(main, "Moved", "owed");
		appendParentToolResult(main, "eval", {});
		await writeSubagent(mainFile, cwd, "Moved", stranded, { normalExit: true });
		main.branch(beforeEval);
		main.appendMessage({ role: "user", content: "other branch", timestamp: Date.now() });
		main.appendMessage(assistant({ content: [{ type: "text", text: "Answered on the other branch." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	it("does not relaunch a spawn of a reply the parent replaced, though the new reply's cut-off turn keeps the same input", async () => {
		// If this regresses, the cut-off window opens at the input both branches share, before the replaced reply's
		// spawns: a subagent of a reply the parent abandoned is relaunched for a turn that never started it.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const input = main.getLeafId();
		if (!input) throw new Error("Expected the parent's input entry");
		tick();
		main.appendMessage(toolCallMessage("call_eval_replaced", "eval"));
		tick();
		await writeSubagent(mainFile, cwd, "Replaced", stranded, { normalExit: true });
		tick();
		// The reply was regenerated from the same input; the process went away inside the new reply's call.
		main.branch(input);
		main.appendMessage(toolCallMessage("call_read_new", "read"));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	it("relaunches only the spawn of the reply that streamed after the parent went back to the input, not one of the reply it replaced", async () => {
		// If this regresses, the window of the reply that streamed when the process went away opens before the parent
		// went back to the input: a spawn the replaced reply made after its last saved entry is relaunched for a turn
		// that never started it; or the streaming reply's own spawn, which no record names yet, is not relaunched.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const input = main.getLeafId();
		if (!input) throw new Error("Expected the parent's input entry");
		tick();
		main.appendMessage(toolCallMessage("call_eval_replaced", "eval"));
		tick();
		// The replaced reply's cell spawned this subagent after the reply's last saved entry; nothing names it.
		await writeSubagent(mainFile, cwd, "Replaced", stranded, { normalExit: true });
		tick();
		// The parent went back to the input; selecting the branch saved a summary of the one it left.
		main.branchWithSummary(input, "The replaced reply ran a cell.");
		tick();
		// The new reply launched a subagent while it streamed, before it was saved; then the process went away.
		await writeSubagent(mainFile, cwd, "Streamed", stranded, { normalExit: true });

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: ["Streamed"] });
	});

	it("relaunches neither spawn when nothing the selected branch wrote places the parent's return to the input", async () => {
		// If this regresses, the window opens at the replaced reply's last saved entry, and the replaced reply's spawn
		// made after it is relaunched, though nothing tells it from a spawn of the new reply.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const input = main.getLeafId();
		if (!input) throw new Error("Expected the parent's input entry");
		tick();
		main.appendMessage(toolCallMessage("call_eval_replaced", "eval"));
		tick();
		await writeSubagent(mainFile, cwd, "Replaced", stranded, { normalExit: true });
		tick();
		main.branch(input);
		await writeSubagent(mainFile, cwd, "Streamed", stranded, { normalExit: true });

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
	});

	for (const [shape, corruptEntries] of Object.entries<(input: string, first: SessionEntry) => SessionEntry[]>({
		"off-branch entries whose parents run in a cycle": () => parentCycle(),
		// The replay-branch walk records the branch root it finds for each id it passes. The first copy of `dup` has
		// its parent on the branch, so the walks from `dup-child` and from the second copy stop at that recorded root
		// before they meet the cycle: only the walk to where the reply forked meets it.
		"a later copy of an off-branch entry's id, which makes their parents run in a cycle": input => {
			const timestamp = new Date().toISOString();
			return [
				{ type: "custom", id: "dup", parentId: input, timestamp, customType: "note", data: {} },
				{ type: "custom", id: "dup-child", parentId: "dup", timestamp, customType: "note", data: {} },
				{ type: "custom", id: "dup", parentId: "dup-child", timestamp, customType: "note", data: {} },
			] as unknown as SessionEntry[];
		},
		// The later copy of the selected branch's first entry names an entry of the cycle as its parent: the walk from
		// the leaf runs into the cycle and stops at its repeat, so the selected branch begins with the cycle, before the
		// input. `cycle-off` forks from the cycle, before the input, so it moves no fork, and the walks from the entries
		// off the selected branch stop at the cycle before they meet its repeat: only the walk from the leaf meets it.
		"a later copy of its first entry whose parent is in a cycle, which puts the cycle on the selected branch": (
			_input,
			first,
		) => {
			const timestamp = new Date().toISOString();
			return [
				{ ...first, parentId: "cycle-a" },
				...parentCycle(),
				{ type: "custom", id: "cycle-off", parentId: "cycle-a", timestamp, customType: "note", data: {} },
			] as unknown as SessionEntry[];
		},
	})) {
		it(
			`relaunches only the streamed reply's spawn when the parent's file also holds ${shape}`,
			async () => {
				// If this regresses, the walk from an off-branch entry to where it forks from the selected branch
				// follows the cycle for ever, and `--restore` never ends, at full CPU (the restore deadline fails the
				// test); the cycle's branch moves the fork that places the parent's return to the input; or restore
				// does not warn of the file. The same case without the corrupt entries is the test "relaunches
				// only the spawn of the reply that streamed after the parent went back to the input, not one of
				// the reply it replaced".
				const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
				const { main, mainFile, cwd } = openParent();
				const input = main.getLeafId();
				if (!input) throw new Error("Expected the parent's input entry");
				tick();
				main.appendMessage(toolCallMessage("call_eval_replaced", "eval"));
				tick();
				await writeSubagent(mainFile, cwd, "Replaced", stranded, { normalExit: true });
				tick();
				main.branchWithSummary(input, "The replaced reply ran a cell.");
				tick();
				await writeSubagent(mainFile, cwd, "Streamed", stranded, { normalExit: true });
				const first = main.getBranch()[0];
				if (!first) throw new Error("Expected the parent's selected branch");
				const extraEntries = corruptEntries(input, first);

				const { outcome, cycleWarnings } = await restoreParentInWorker(main, mainFile, extraEntries);

				expect(outcome).toEqual({ turn: false, subagents: ["Streamed"] });
				expect(cycleWarnings).toEqual([{ transcript: mainFile }]);
			},
			WORKER_TEST_TIMEOUT_MS,
		);
	}

	it("does not relaunch a key-stranded subagent of a turn its parent ended by an abort that gave a reason", async () => {
		// If this regresses, an abort with a caller's own reason reads as a process exit here though it reads as a turn
		// the parent took everywhere else: the subagent of a turn that lived on and ended is relaunched.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		main.appendMessage(toolCallMessage("call_eval_reason", "eval"));
		tick();
		await writeSubagent(mainFile, cwd, "Reasoned", stranded, { normalExit: true });
		tick();
		main.appendMessage(toolResultMessage("call_eval_reason", "eval", {}));
		tick();
		main.appendMessage(assistant({ stopReason: "aborted", errorMessage: "Superseded by the owner's next task" }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	it("does not relaunch a later turn's unrecorded subagent because an earlier turn left a task call unanswered", async () => {
		// If this regresses, a `task` call a hard kill left without a result keeps the whole conversation waiting: every
		// unrecorded subagent of every later turn is relaunched, though those turns ended.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		main.appendMessage(toolCallMessage("call_old_task", "task"));
		tick();
		// After the kill the user went on (`omp -c` repairs nothing without an exit record).
		main.appendMessage({ role: "user", content: "go on", timestamp: Date.now() });
		tick();
		main.appendMessage(toolCallMessage("call_eval_later", "eval"));
		tick();
		await writeSubagent(mainFile, cwd, "Later", stranded, { normalExit: true });
		tick();
		main.appendMessage(toolResultMessage("call_eval_later", "eval", {}));
		main.appendMessage(assistant({ content: [{ type: "text", text: "Done." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	for (const [end, endRecords] of Object.entries({
		"its terminal yield's result": () => [] as Message[],
		"the abort without a reason the executor stops its session with after that yield": () => [
			assistant({
				stopReason: "aborted",
				errorMessage: GENERIC_ABORT_SENTINEL,
				errorId: AIError.create(AIError.Flag.Abort),
			}),
		],
	})) {
		it(`does not relaunch an unrecorded subagent of a parent subagent whose run ended with ${end}`, async () => {
			// If this regresses, a parent subagent's finished run reads as a turn its process cut off: the subagent it
			// left without a record, spawned as its yield reply began, is relaunched, and its result goes to a parent
			// whose run is over. Without the yield check the window would open at that reply and take it in.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			appendTaskSpawn(main, "Outer");
			const outerFile = path.join(mainFile.slice(0, -6), "Outer.jsonl");
			const outer = await SessionManager.open(outerFile, undefined, undefined, {
				initialCwd: cwd,
				parentSession: mainFile,
				suppressBreadcrumb: true,
			});
			outer.appendSessionInit({ systemPrompt: ["sub prompt"], task: "Outer task", tools: ["eval", "yield"] });
			outer.appendMessage({ role: "user", content: "Outer task", timestamp: Date.now() });
			tick();
			outer.appendMessage(toolCallMessage("call_outer_eval", "eval"));
			tick();
			outer.appendMessage(toolResultMessage("call_outer_eval", "eval", {}));
			tick();
			outer.appendMessage(toolCallMessage("call_outer_yield", "yield"));
			await writeSubagent(outerFile, cwd, "Inner", stranded, { normalExit: true });
			outer.appendMessage(toolResultMessage("call_outer_yield", "yield", { data: "done", status: "success" }));
			for (const message of endRecords()) outer.appendMessage(message);
			await outer.close();

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).not.toContain("Inner");
		});
	}

	it("relaunches an unrecorded subagent of a parent subagent whose terminal yield came while its backgrounded cell still ran", async () => {
		// If this regresses, restore reads that yield as the end of the run, though the executor parks the run there
		// until the cell's job settles: the cell's subagent, which no record names, is left while its parent waits.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		appendTaskSpawn(main, "Outer");
		const outerFile = path.join(mainFile.slice(0, -6), "Outer.jsonl");
		const outer = await SessionManager.open(outerFile, undefined, undefined, {
			initialCwd: cwd,
			parentSession: mainFile,
			suppressBreadcrumb: true,
		});
		outer.appendSessionInit({ systemPrompt: ["sub prompt"], task: "Outer task", tools: ["eval", "yield"] });
		outer.appendMessage({ role: "user", content: "Outer task", timestamp: Date.now() });
		tick();
		outer.appendMessage(toolCallMessage("call_outer_eval", "eval"));
		tick();
		outer.appendMessage(
			toolResultMessage("call_outer_eval", "eval", { async: { state: "running", jobId: "bg_cell", type: "eval" } }),
		);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_yield", "yield"));
		outer.appendMessage(toolResultMessage("call_outer_yield", "yield", { data: "done", status: "success" }));
		tick();
		// The backgrounded cell spawned it after the yield; its job never delivered before the process went away.
		await writeSubagent(outerFile, cwd, "Inner", stranded, { normalExit: true });
		await outer.close();

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toContain("Inner");
	});

	/** Opens parent subagent Outer under `main`, its task prompt written. */
	async function openOuter(main: SessionManager, mainFile: string, cwd: string) {
		appendTaskSpawn(main, "Outer");
		const outerFile = path.join(mainFile.slice(0, -6), "Outer.jsonl");
		const outer = await SessionManager.open(outerFile, undefined, undefined, {
			initialCwd: cwd,
			parentSession: mainFile,
			suppressBreadcrumb: true,
		});
		outer.appendSessionInit({ systemPrompt: ["sub prompt"], task: "Outer task", tools: ["eval", "yield"] });
		outer.appendMessage({ role: "user", content: "Outer task", timestamp: Date.now() });
		return { outer, outerFile };
	}

	it.each([false, true])(
		"goes on with a parent subagent cut off before its reply to its input was saved, its file holding off-branch entries whose parents run in a cycle: %p",
		async cycle => {
			// If this regresses, the walk from an off-branch entry to where it forks from the selected branch follows the
			// cycle for ever, and `--restore` never ends, at full CPU (the restore deadline fails the test). Without the
			// cycle: the control.
			const { main, mainFile, cwd } = openParent();
			const { outer, outerFile } = await openOuter(main, mainFile, cwd);
			const input = outer.getLeafId();
			if (!input) throw new Error("Expected Outer's input entry");
			await outer.close();
			// Outer's own subagent has Outer's records read, with the window of the reply Outer was streaming.
			await writeSubagent(outerFile, cwd, "Inner", finished, { normalExit: true });
			if (cycle) {
				const lines = parentCycle(input).map(entry => `${JSON.stringify(entry)}\n`);
				await fs.appendFile(outerFile, lines.join(""));
			}

			const { outcome, cycleWarnings } = await restoreParentInWorker(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: ["Outer"] });
			expect(cycleWarnings).toEqual(cycle ? [{ transcript: outerFile }] : []);
		},
		WORKER_TEST_TIMEOUT_MS,
	);

	it("leaves a paused yield's grandchild when the executor's abort parked its parent, which restore does not go on with", async () => {
		// If this regresses, the subagent the parked run's backgrounded cell spawned is relaunched with that run as its
		// owner, but the run is not continued (its tail is the executor's abort), so the relaunched result reaches no
		// one: the work runs again for nothing.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const { outer, outerFile } = await openOuter(main, mainFile, cwd);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_eval", "eval"));
		tick();
		outer.appendMessage(
			toolResultMessage("call_outer_eval", "eval", { async: { state: "running", jobId: "bg_cell", type: "eval" } }),
		);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_yield", "yield"));
		outer.appendMessage(toolResultMessage("call_outer_yield", "yield", { data: "done", status: "success" }));
		// The executor parks the run: it stops the session with an abort that gives no reason.
		outer.appendMessage(
			assistant({
				stopReason: "aborted",
				errorMessage: GENERIC_ABORT_SENTINEL,
				errorId: AIError.create(AIError.Flag.Abort),
			}),
		);
		tick();
		await writeSubagent(outerFile, cwd, "Inner", stranded, { normalExit: true });
		await outer.close();

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).not.toContain("Outer");
		expect(outcome.subagents).not.toContain("Inner");
	});

	it("relaunches a paused yield's backgrounded work's subagent but not the worker of a finished call that handed its failure over", async () => {
		// If this regresses, the paused yield's window opens at the oldest pending job and takes in a work-pool worker
		// whose failure a later foreground cell already got (its pool result names no one): it is relaunched, and the
		// parent gets its result a second time. The backgrounded cell's own subagent, spawned after the yield, stays
		// the run's.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const { outer, outerFile } = await openOuter(main, mainFile, cwd);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_bg", "eval"));
		tick();
		outer.appendMessage(
			toolResultMessage("call_outer_bg", "eval", { async: { state: "running", jobId: "bg_cell", type: "eval" } }),
		);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_pool", "eval"));
		tick();
		await writeSubagent(outerFile, cwd, "PoolWorker", stranded, { normalExit: true });
		tick();
		outer.appendMessage(
			toolResultMessage("call_outer_pool", "eval", {
				language: "js",
				cells: [
					{ code: "await pool.run(items)", language: "js", output: "PoolWorker failed.", status: "complete" },
				],
			}),
		);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_yield", "yield"));
		outer.appendMessage(toolResultMessage("call_outer_yield", "yield", { data: "done", status: "success" }));
		tick();
		await writeSubagent(outerFile, cwd, "Inner", stranded, { normalExit: true });
		await outer.close();

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toContain("Inner");
		expect(outcome.subagents).not.toContain("PoolWorker");
	});

	it("relaunches a backgrounded cell's subagent spawned while a later call ran, and leaves that call's own worker", async () => {
		// If this regresses, the paused yield's window leaves out every spawn inside a finished call's run, whoever
		// made it: the backgrounded cell's subagent, whose transcript began while the later call ran, is left though
		// the run still waits on the cell; or that call's own worker, whose failure it handed over, is relaunched.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const { outer, outerFile } = await openOuter(main, mainFile, cwd);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_bg", "eval"));
		tick();
		outer.appendMessage(
			toolResultMessage("call_outer_bg", "eval", { async: { state: "running", jobId: "bg_cell", type: "eval" } }),
		);
		tick();
		outer.appendMessage(toolCallMessage("call_outer_fg", "eval"));
		tick();
		await writeSubagent(outerFile, cwd, "CellWorker", stranded, { normalExit: true, spawnCallId: "call_outer_bg" });
		await writeSubagent(outerFile, cwd, "ForegroundWorker", stranded, {
			normalExit: true,
			spawnCallId: "call_outer_fg",
		});
		tick();
		outer.appendMessage(toolResultMessage("call_outer_fg", "eval", {}));
		tick();
		outer.appendMessage(toolCallMessage("call_outer_yield", "yield"));
		outer.appendMessage(toolResultMessage("call_outer_yield", "yield", { data: "done", status: "success" }));
		await outer.close();

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toContain("CellWorker");
		expect(outcome.subagents).not.toContain("ForegroundWorker");
	});

	for (const [label, inner, parked] of [
		["leaves a grandchild its parked parent's `owed` record names", "owed", true],
		["leaves a grandchild a process exit cut off under a parked parent", "cut off", true],
		[
			"control: relaunches a grandchild a process exit cut off under a paused yield restore goes on with",
			"cut off",
			false,
		],
	] as const) {
		it(label, async () => {
			// If this regresses, the subagent under a run parked at its yield, which restore does not go on with, is
			// relaunched with that run as its owner when a record names it or its own request was cut off: no session
			// takes its result, and the work runs again for nothing.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const { outer, outerFile } = await openOuter(main, mainFile, cwd);
			tick();
			outer.appendMessage(toolCallMessage("call_outer_bg", "eval"));
			tick();
			// An `agent()` job the cell started: owed to Outer until its result is handed over.
			if (inner === "owed")
				await recordEvalAgentJobs({ sessionManager: outer } as unknown as ToolSession, ["Inner"], "owed");
			await writeSubagent(outerFile, cwd, "Inner", inner === "owed" ? stranded : cutOff, {
				normalExit: inner === "owed",
				spawnCallId: "call_outer_bg",
			});
			tick();
			outer.appendMessage(
				toolResultMessage("call_outer_bg", "eval", { async: { state: "running", jobId: "bg_cell", type: "eval" } }),
			);
			tick();
			outer.appendMessage(toolCallMessage("call_outer_yield", "yield"));
			outer.appendMessage(toolResultMessage("call_outer_yield", "yield", { data: "done", status: "success" }));
			if (parked) {
				// The executor parks the run: it stops the session with an abort that gives no reason.
				outer.appendMessage(
					assistant({
						stopReason: "aborted",
						errorMessage: GENERIC_ABORT_SENTINEL,
						errorId: AIError.create(AIError.Flag.Abort),
					}),
				);
			}
			await outer.close();

			const { outcome } = await restoreParent(main, mainFile);

			if (parked) expect(outcome.subagents).not.toContain("Inner");
			else expect(outcome.subagents).toContain("Inner");
		});
	}

	/** The settled pool job `pool`, as a job report lists it with the workers its result hands over. */
	const poolJob = {
		id: "pool",
		type: "task",
		status: "completed",
		agentUrlId: "pool",
		agentResults: [{ id: "PoolWorker" }],
	};
	const POOL_HANDOVERS: Record<string, ((main: SessionManager, records: ToolSession) => Promise<void>) | undefined> = {
		"a peek's handover record": async (_main, records) => {
			await recordHandovers(records, [{ agentId: "PoolWorker", jobId: "PoolWorker-b1" }]);
		},
		"the pool's delivery, which names its workers": async main => {
			const details: AsyncResultDetails = {
				jobs: [{ jobId: "pool", type: "task", status: "completed", agentResults: [{ id: "PoolWorker" }] }],
			};
			main.appendCustomMessageEntry(ASYNC_RESULT_MESSAGE_TYPE, "Background job pool completed.", true, details);
		},
		"a wait that returned the pool": async main => {
			main.appendMessage(
				assistant({ content: [{ type: "toolCall", id: "call_wait", name: "wait", arguments: {} }] }),
			);
			main.appendMessage(toolResultMessage("call_wait", "wait", { op: "wait", jobs: [poolJob] }));
		},
		"a kill of the settled pool": async main => {
			main.appendMessage(
				assistant({ content: [{ type: "toolCall", id: "call_kill", name: "write", arguments: {} }] }),
			);
			main.appendMessage(toolResultMessage("call_kill", "write", { proc: { op: "cancel", jobs: [poolJob] } }));
		},
		"the parent's stop of the pool, which discards its workers": async main => {
			main.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "PoolWorker" });
		},
		"control: nothing, the process went away": undefined,
	};
	for (const [how, handOver] of Object.entries(POOL_HANDOVERS)) {
		it(`${handOver ? "leaves" : "relaunches"} a work pool's key-stranded worker after ${how}`, async () => {
			// If this regresses, a worker whose failure the pool already handed its owner (or whose pool the owner
			// stopped) is relaunched, and the owner gets a result it holds or never wants; or a worker the owner still
			// waits on is left.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			tick();
			main.appendMessage(toolCallMessage("call_pool", "eval"));
			tick();
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			await writeSubagent(mainFile, cwd, "PoolWorker", stranded, { normalExit: true, spawnCallId: "call_pool" });
			tick();
			main.appendMessage(toolResultMessage("call_pool", "eval", {}));
			tick();
			await handOver?.(main, records);
			tick();
			main.appendMessage(assistant({ content: [{ type: "text", text: "Waiting on the pool." }] }));

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(handOver ? [] : ["PoolWorker"]);
		});
	}

	for (const [label, recorded] of [
		["names the later call that pushed a kept-alive pool worker's cut-off batch, which its owed record names", true],
		["control: names no call of the batch when no owed record names the later call (an older version)", false],
	] as const) {
		it(label, async () => {
			// If this regresses, a kept-alive worker is matched by the call that pushed its first item only: the later
			// call whose items its cut-off batch runs is run again beside the relaunched worker, and pushes them again.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			tick();
			main.appendMessage(toolCallMessage("call_push_1", "eval"));
			tick();
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			// Its first batch finished; the process ended inside its second turn.
			await writeSubagent(mainFile, cwd, "PoolWorker", [...finished, ...cutOff], { spawnCallId: "call_push_1" });
			tick();
			main.appendMessage(toolResultMessage("call_push_1", "eval", {}));
			tick();
			main.appendMessage(
				assistant({
					content: [
						{
							type: "toolCall",
							id: "call_push_2",
							name: "eval",
							arguments: { language: "js", code: "pool.push(...)" },
						},
						{ type: "toolCall", id: "call_bash", name: "bash", arguments: { command: "bun test" } },
					],
					stopReason: "toolUse",
				}),
			);
			tick();
			appendExecutionStart(main, "call_push_2", "eval");
			appendExecutionStart(main, "call_bash", "bash");
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed", recorded ? ["call_push_2"] : undefined);

			const { outcome, restoreTurn } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(["PoolWorker"]);
			expect(restoreTurn).toHaveBeenCalledWith({ relaunched: recorded ? { call_push_2: ["PoolWorker"] } : {} });
		});
	}

	for (const [label, discardFirst] of [
		[
			"leaves a cut-off worker whose parent's conversation records its spawn discarded after its transcript began (a fork copied it mid-run, the stop ended it)",
			false,
		],
		["control: relaunches a cut-off worker of the same id whose transcript began after the discard", true],
	] as const) {
		it(label, async () => {
			// If this regresses, a whole-session fork copies a running pool worker's transcript mid-run; the stop that
			// follows records the worker discarded in the fork, but its copied transcript still reads as cut off, so
			// the fork's `--restore` relaunches a worker of a pool the user stopped.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			tick();
			main.appendMessage(toolCallMessage("call_pool", "eval"));
			tick();
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			if (discardFirst) {
				tick();
				main.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "PoolWorker" });
			}
			tick();
			await writeSubagent(mainFile, cwd, "PoolWorker", cutOff, { spawnCallId: "call_pool" });
			tick();
			if (!discardFirst) main.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "PoolWorker" });
			tick();
			main.appendMessage(toolResultMessage("call_pool", "eval", {}));
			tick();
			main.appendMessage(assistant({ content: [{ type: "text", text: "Stopped the pool." }] }));

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(discardFirst ? ["PoolWorker"] : []);
		});
	}

	/**
	 * Opens pool worker PoolWorker's transcript under `mainFile`, spawned under `call_pool`, with a first batch that
	 * finished; the caller writes the rest and closes it.
	 */
	async function openPoolWorker(mainFile: string, cwd: string): Promise<SessionManager> {
		const worker = await SessionManager.open(
			path.join(mainFile.slice(0, -6), "PoolWorker.jsonl"),
			undefined,
			undefined,
			{ initialCwd: cwd, parentSession: mainFile, suppressBreadcrumb: true },
		);
		worker.appendSessionInit({
			systemPrompt: ["sub prompt"],
			task: "PoolWorker task",
			tools: ["read", "yield"],
			spawnCallId: "call_pool",
		});
		worker.appendMessage({ role: "user", content: "item one", timestamp: Date.now() });
		worker.appendMessage(assistant({ content: [{ type: "text", text: "item one done" }] }));
		return worker;
	}

	/** Ends `worker`'s turn on a key that could not be resolved, records its normal exit, and closes it. */
	async function endOnKey(worker: SessionManager): Promise<void> {
		worker.appendMessage(assistant({ stopReason: "error", errorMessage: KEY_ERROR, credentialUnavailable: true }));
		worker.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: new Date().toISOString(),
		});
		await worker.close();
	}

	for (const [label, stopped] of [
		[
			"leaves a reused pool worker whose later batch failed on its key, when a peek handed over its earlier batch and the parent then stopped the pool",
			true,
		],
		["control: relaunches it when the parent did not stop the pool, which still owes the later batch", false],
	] as const) {
		it(label, async () => {
			// If this regresses, restore reads the peek's handover of the worker's earlier batch before the discard the
			// stop wrote: that handover is older than the later batch's turn, so the parent reads as waiting on that
			// turn, and a worker of a pool its owner stopped runs the later batch's items again.
			const start = Date.parse("2026-11-17T12:00:00.000Z");
			setSystemTime(new Date(start));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			main.appendMessage(toolCallMessage("call_pool", "eval"));
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			const worker = await openPoolWorker(mainFile, cwd);
			setSystemTime(new Date(start + 60_000));
			// The cell's peek showed the first batch settled while another worker kept the pool from draining.
			appendAgentJobRecord(main, "PoolWorker", "delivered");
			setSystemTime(new Date(start + 120_000));
			// A later push went to the idle worker: the pool wrote it owed again, and its second batch ended because
			// its key could not be resolved.
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed", ["call_pool"]);
			worker.appendMessage({ role: "user", content: "item two", timestamp: Date.now() });
			await endOnKey(worker);
			setSystemTime(new Date(start + 180_000));
			// The cell killed the pool, whose stop recorded its workers discarded, and the cell ended.
			if (stopped) main.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "PoolWorker" });
			main.appendMessage(toolResultMessage("call_pool", "eval", {}));
			main.appendMessage(
				assistant({ content: [{ type: "text", text: stopped ? "Stopped the pool." : "Waiting on the pool." }] }),
			);
			setSystemTime();

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(stopped ? [] : ["PoolWorker"]);
		});
	}

	for (const [label, drained] of [
		[
			"relaunches a kept-alive pool worker whose turn began after the pool drained, though the owner took the pool's result later",
			true,
		],
		["control: leaves it when the pool's report gives no drain time, so the delivery's time counts", false],
	] as const) {
		it(label, async () => {
			// If this regresses, restore settles the pool's workers at the time its result reached the owner, not when
			// the pool drained: a turn a kept-alive worker began in between (an IRC message woke it), which the result
			// does not hold, reads as handed over and is lost when it ends on its key.
			const start = Date.parse("2026-11-17T12:00:00.000Z");
			setSystemTime(new Date(start));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			main.appendMessage(toolCallMessage("call_pool", "eval"));
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			const worker = await openPoolWorker(mainFile, cwd);
			main.appendMessage(toolResultMessage("call_pool", "eval", {}));
			const drainedAt = start + 60_000;
			setSystemTime(new Date(start + 120_000));
			// An IRC message woke the kept-alive worker after the pool drained; that turn ended on its key.
			worker.appendCustomMessageEntry("irc:incoming", "One more thing.", true, {
				from: MAIN_AGENT_ID,
				message: "One more thing.",
			});
			await endOnKey(worker);
			setSystemTime(new Date(start + 180_000));
			// The owner took the pool's result only now.
			const details: AsyncResultDetails = {
				jobs: [
					{
						jobId: "pool",
						type: "task",
						status: "completed",
						agentResults: [drained ? { id: "PoolWorker", handedAt: drainedAt } : { id: "PoolWorker" }],
					},
				],
			};
			main.appendCustomMessageEntry(ASYNC_RESULT_MESSAGE_TYPE, "Background job pool completed.", true, details);
			main.appendMessage(assistant({ content: [{ type: "text", text: "The pool finished." }] }));
			setSystemTime();

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(drained ? ["PoolWorker"] : []);
		});
	}

	for (const [label, stopped] of [
		[
			"leaves a reused pool worker whose later batch failed on its key, when the cell that stopped the pool names the worker's earlier batch in its eval result",
			true,
		],
		["control: relaunches it when that cell did not stop the pool", false],
	] as const) {
		it(label, async () => {
			// If this regresses, the stopping cell's `eval` result, written after the stop's discard, decides as the
			// worker's latest record: it names the worker for the earlier batch the cell's bridged `tool.wait` got, the
			// discard is never read, and the worker runs the later batch's items again for a pool its owner stopped.
			const start = Date.parse("2026-11-17T12:00:00.000Z");
			setSystemTime(new Date(start));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			main.appendMessage(toolCallMessage("call_pool", "eval"));
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			const worker = await openPoolWorker(mainFile, cwd);
			const firstHandedAt = start + 60_000;
			setSystemTime(new Date(firstHandedAt));
			// The cell's bridged `tool.wait` on the worker's first batch job wrote its handover.
			appendAgentJobRecord(main, "PoolWorker", "delivered");
			setSystemTime(new Date(start + 120_000));
			// The cell pushed more items to the idle worker, whose second batch ended because its key could not be
			// resolved.
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed", ["call_pool"]);
			worker.appendMessage({ role: "user", content: "item two", timestamp: Date.now() });
			await endOnKey(worker);
			setSystemTime(new Date(start + 180_000));
			// The same cell killed the pool, whose stop recorded its workers discarded.
			if (stopped) main.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "PoolWorker" });
			setSystemTime(new Date(start + 190_000));
			// The cell ended: its result names the worker for the first batch it got.
			main.appendMessage(
				toolResultMessage("call_pool", "eval", { agentResults: [{ id: "PoolWorker", handedAt: firstHandedAt }] }),
			);
			main.appendMessage(
				assistant({ content: [{ type: "text", text: stopped ? "Stopped the pool." : "Waiting on the pool." }] }),
			);
			setSystemTime();

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(stopped ? [] : ["PoolWorker"]);
		});
	}

	/**
	 * Restores a parent whose cell stopped a work pool (the discard at 180 s) after a peek handed over the reused
	 * worker's earlier batch (60 s) and the worker's later batch ended on its key (120 s); `afterDiscard` writes what
	 * follows the discard (from 185 s). With `processEnded` the parent's process ended there, with no reply.
	 */
	async function restoreStoppedPoolWorker(
		afterDiscard: (main: SessionManager, records: ToolSession, start: number) => Promise<void> | void,
		options: { processEnded?: boolean; laterTurn?: boolean } = {},
	) {
		const start = Date.parse("2026-11-17T12:00:00.000Z");
		setSystemTime(new Date(start));
		const { main, mainFile, cwd } = openParent();
		const records = { sessionManager: main } as unknown as ToolSession;
		main.appendMessage(toolCallMessage("call_pool", "eval"));
		await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
		const worker = await openPoolWorker(mainFile, cwd);
		setSystemTime(new Date(start + 60_000));
		appendAgentJobRecord(main, "PoolWorker", "delivered");
		setSystemTime(new Date(start + 120_000));
		await recordEvalAgentJobs(records, ["PoolWorker"], "owed", ["call_pool"]);
		worker.appendMessage({ role: "user", content: "item two", timestamp: Date.now() });
		if (!options.laterTurn) await endOnKey(worker);
		setSystemTime(new Date(start + 180_000));
		main.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "PoolWorker" });
		setSystemTime(new Date(start + 185_000));
		await afterDiscard(main, records, start);
		if (options.laterTurn) {
			// An IRC message woke the worker after that handover; this turn ended on its key.
			setSystemTime(new Date(start + 190_000));
			worker.appendMessage(assistant({ content: [{ type: "text", text: "item two done" }] }));
			worker.appendCustomMessageEntry("irc:incoming", "One more thing.", true, {
				from: MAIN_AGENT_ID,
				message: "One more thing.",
			});
			await endOnKey(worker);
		}
		if (!options.processEnded) {
			setSystemTime(new Date(start + 195_000));
			main.appendMessage(assistant({ content: [{ type: "text", text: "The pool is stopped." }] }));
		}
		setSystemTime();
		return restoreParent(main, mainFile);
	}

	for (const [label, afterDiscard, options, relaunched] of [
		[
			"relaunches a stopped pool's worker when an owed record names it after the discard: a later spawn took the id up",
			async (_main: SessionManager, records: ToolSession) => {
				await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			},
			{},
			true,
		],
		[
			"relaunches it when a task result names it after the discard: a later spawn took the id up",
			(main: SessionManager) => {
				for (const message of parentTaskCall("PoolWorker", "started")) main.appendMessage(message);
			},
			{},
			true,
		],
		[
			"relaunches it when a run of it handed over after the discard, not aborted, came before its last turn",
			(main: SessionManager) => {
				main.appendMessage(
					toolResultMessage("call_pool", "eval", { agentResults: [{ id: "PoolWorker", handedAt: Date.now() }] }),
				);
			},
			{ laterTurn: true },
			true,
		],
		[
			"leaves it when only an aborted run of it is handed over after the discard",
			(main: SessionManager) => {
				main.appendMessage(
					toolResultMessage("call_pool", "eval", {
						agentResults: [{ id: "PoolWorker", aborted: true, handedAt: Date.now() }],
					}),
				);
			},
			{ processEnded: true },
			false,
		],
	] as const) {
		it(label, async () => {
			// If this regresses, the forward pass over the selected branch decides a discard by another record than the
			// ones that take the run up again: a later `owed` record, a `task` result, or a handover of a run that was not
			// aborted, at or after the discard, lift it; an aborted run handed over after it (the stopped pool's own
			// report) does not.
			const { outcome } = await restoreStoppedPoolWorker(afterDiscard, options);

			expect(outcome.subagents).toEqual(relaunched ? ["PoolWorker"] : []);
		});
	}

	for (const [label, drained] of [
		[
			"relaunches a kept-alive pool worker whose turn began after the pool drained, though a cell's bridged wait took the pool's result later",
			true,
		],
		["control: leaves it when the wait's handover record gives no drain time, so the record's time counts", false],
	] as const) {
		it(label, async () => {
			// If this regresses, restore settles a worker whose pool's result a cell took through a bridged `tool.wait`
			// (or a kill) at the time of the `delivered` record the wait wrote, not when the pool drained: a turn an IRC
			// message started on the kept-alive worker in between reads as handed over and is lost when it ends on its
			// key.
			const start = Date.parse("2026-11-17T12:00:00.000Z");
			setSystemTime(new Date(start));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			main.appendMessage(toolCallMessage("call_pool", "eval"));
			await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
			const worker = await openPoolWorker(mainFile, cwd);
			main.appendMessage(toolResultMessage("call_pool", "eval", {}));
			const drainedAt = start + 60_000;
			setSystemTime(new Date(start + 120_000));
			// An IRC message woke the kept-alive worker after the pool drained; that turn ended on its key.
			worker.appendCustomMessageEntry("irc:incoming", "One more thing.", true, {
				from: MAIN_AGENT_ID,
				message: "One more thing.",
			});
			await endOnKey(worker);
			setSystemTime(new Date(start + 180_000));
			// A later cell's bridged `tool.wait` took the pool's result only now.
			main.appendMessage(toolCallMessage("call_wait", "eval"));
			main.appendCustomEntry(
				"eval-agent-job",
				drained
					? { agentId: "PoolWorker", state: "delivered", handedAt: drainedAt }
					: { agentId: "PoolWorker", state: "delivered" },
			);
			main.appendMessage(
				toolResultMessage("call_wait", "eval", {
					agentResults: [{ id: "PoolWorker", handedAt: drained ? drainedAt : Date.now() }],
				}),
			);
			main.appendMessage(assistant({ content: [{ type: "text", text: "The pool finished." }] }));
			setSystemTime();

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(drained ? ["PoolWorker"] : []);
		});
	}

	for (const [label, wentBack] of [
		[
			"relaunches a subagent the current conversation still waits on, though a branch the user left by their own navigation holds its handover",
			true,
		],
		["control: leaves it when that handover is on the selected branch", false],
	] as const) {
		it(label, async () => {
			// If this regresses, restore reads the handovers on every branch the parent left, not only on the branches a
			// tool replay left: after the user went back and on another way, a handover the conversation they went on
			// with never got settles a subagent its `owed` record still waits on, and it is left.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			tick();
			main.appendMessage(toolCallMessage("call_agent", "eval"));
			await recordEvalAgentJobs(records, ["Background"], "owed");
			tick();
			await writeSubagent(mainFile, cwd, "Background", stranded, { normalExit: true, spawnCallId: "call_agent" });
			tick();
			const started = main.appendMessage(toolResultMessage("call_agent", "eval", {}));
			tick();
			main.appendMessage({ role: "user", content: "Is it done?", timestamp: Date.now() });
			main.appendMessage(toolCallMessage("call_wait", "eval"));
			appendAgentJobRecord(main, "Background", "delivered");
			main.appendMessage(
				toolResultMessage("call_wait", "eval", { agentResults: [{ id: "Background", handedAt: Date.now() }] }),
			);
			main.appendMessage(assistant({ content: [{ type: "text", text: "Background could not run." }] }));
			tick();
			if (wentBack) {
				// The user went back to the cell's result and on another way.
				main.branch(started);
				main.appendMessage({ role: "user", content: "Do something else meanwhile.", timestamp: Date.now() });
				main.appendMessage(assistant({ content: [{ type: "text", text: "Doing it." }] }));
			}

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(wentBack ? ["Background"] : []);
		});
	}

	it("relaunches a work pool's key-stranded worker whose cancelled batch the pool's delivery names as aborted", async () => {
		// If this regresses, an aborted run the pool reports settles the worker: the owner never read a result of it.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const records = { sessionManager: main } as unknown as ToolSession;
		tick();
		main.appendMessage(toolCallMessage("call_pool", "eval"));
		tick();
		await recordEvalAgentJobs(records, ["PoolWorker"], "owed");
		await writeSubagent(mainFile, cwd, "PoolWorker", stranded, { normalExit: true, spawnCallId: "call_pool" });
		tick();
		main.appendMessage(toolResultMessage("call_pool", "eval", {}));
		tick();
		const details: AsyncResultDetails = {
			jobs: [
				{ jobId: "pool", type: "task", status: "cancelled", agentResults: [{ id: "PoolWorker", aborted: true }] },
			],
		};
		main.appendCustomMessageEntry(ASYNC_RESULT_MESSAGE_TYPE, "Background job pool cancelled.", true, details);

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toEqual(["PoolWorker"]);
	});

	/** The parent's reply that calls `bash` (`call_bash`) and `task` (`call_task`) at once. */
	function bashAndTaskBatch(): AssistantMessage {
		return assistant({
			content: [
				{ type: "toolCall", id: "call_bash", name: "bash", arguments: { command: "bun test" } },
				{ type: "toolCall", id: "call_task", name: "task", arguments: { agent: "task", task: "work" } },
			],
			stopReason: "toolUse",
		});
	}

	/** Appends the start record of the parent's call `toolCallId`, and returns its entry id. */
	function appendExecutionStart(main: SessionManager, toolCallId: string, toolName: string): string {
		return main.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId,
			toolName,
			startedAt: new Date().toISOString(),
		});
	}

	/** The parent's reply that calls an eval cell (`call_eval`) and `bash` (`call_bash`). */
	function evalAndBashReply(): AssistantMessage {
		return assistant({
			content: [
				{ type: "toolCall", id: "call_eval", name: "eval", arguments: { language: "js", code: "tool.task(...)" } },
				{ type: "toolCall", id: "call_bash", name: "bash", arguments: { command: "bun test" } },
			],
			stopReason: "toolUse",
		});
	}

	it("names for the resumed turn the cut-off call each relaunched subagent's spawn record names, not each call whose run covers it", async () => {
		// If this regresses, a cut-off `bash` that ran while a backgrounded cell spawned is not run again, and its
		// result says it started that subagent; or a streamed launch made before its call started is not named, and
		// its `task` call runs again beside the relaunched subagent.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		main.appendMessage(toolCallMessage("call_cell", "eval"));
		tick();
		main.appendMessage(
			toolResultMessage("call_cell", "eval", { async: { state: "running", jobId: "bg_cell", type: "eval" } }),
		);
		tick();
		main.appendMessage(bashAndTaskBatch());
		tick();
		// The streamed launch spawned before its call's `tool_execution_start`.
		await writeSubagent(mainFile, cwd, "Streamed", cutOff, { spawnCallId: "call_task" });
		tick();
		appendExecutionStart(main, "call_bash", "bash");
		appendExecutionStart(main, "call_task", "task");
		tick();
		// While both calls ran, the backgrounded cell spawned its own subagent, and an older version wrote one that
		// names no call.
		await writeSubagent(mainFile, cwd, "CellSpawn", cutOff, { spawnCallId: "call_cell" });
		await writeSubagent(mainFile, cwd, "Unnamed", cutOff);

		const { outcome, restoreTurn } = await restoreParent(main, mainFile);

		expect([...outcome.subagents].sort()).toEqual(["CellSpawn", "Streamed", "Unnamed"]);
		expect(restoreTurn).toHaveBeenCalledWith({ relaunched: { call_task: ["Streamed"] } });
	});

	it("names the skipped call again when a second process end inside the resumed batch has restore relaunch its subagent again", async () => {
		// If this regresses, the second restore reads the skipped call's run as the replay's instant, which leaves out
		// its subagent's spawn: the call runs again and starts the work a second time.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		const anchor = main.appendMessage(bashAndTaskBatch());
		tick();
		appendExecutionStart(main, "call_bash", "bash");
		appendExecutionStart(main, "call_task", "task");
		tick();
		await writeSubagent(mainFile, cwd, "Worker", cutOff, { spawnCallId: "call_task" });
		tick();
		// The first restore strips the batch's cut-off results onto another branch and runs the batch again from its
		// reply: the `task` call is blocked with the skip result, and the process ends again while `bash` runs.
		main.branch(anchor);
		appendExecutionStart(main, "call_task", "task");
		main.appendMessage(toolResultMessage("call_task", "task", {}, true));
		appendExecutionStart(main, "call_bash", "bash");

		const { outcome, restoreTurn } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toEqual(["Worker"]);
		expect(restoreTurn).toHaveBeenCalledWith({ relaunched: { call_task: ["Worker"] } });
	});

	it("names the skipped call again at a second restore when the first cut-off result, now on the branch the replay left, named its subagent", async () => {
		// If this regresses, the second restore reads the subagent as work its parent left, since its only record is
		// the cut-off eval result (the cell got the subagent's aborted run) that the first restore's replay moved off
		// the selected branch: it is not relaunched, and the eval call runs again and starts a second subagent.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		const anchor = main.appendMessage(
			assistant({
				content: [
					{
						type: "toolCall",
						id: "call_eval",
						name: "eval",
						arguments: { language: "js", code: "tool.task(...)" },
					},
					{ type: "toolCall", id: "call_bash", name: "bash", arguments: { command: "bun test" } },
				],
				stopReason: "toolUse",
			}),
		);
		tick();
		appendExecutionStart(main, "call_eval", "eval");
		tick();
		await writeSubagent(mainFile, cwd, "Worker", cutOff, { spawnCallId: "call_eval" });
		tick();
		main.appendMessage(
			toolResultMessage(
				"call_eval",
				"eval",
				{ agentResults: [{ id: "Worker", aborted: true, handedAt: Date.now() }] },
				true,
			),
		);
		tick();
		main.branch(anchor);
		appendExecutionStart(main, "call_eval", "eval");
		main.appendMessage(toolResultMessage("call_eval", "eval", {}, true));
		appendExecutionStart(main, "call_bash", "bash");

		const { outcome, restoreTurn } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toEqual(["Worker"]);
		expect(restoreTurn).toHaveBeenCalledWith({ relaunched: { call_eval: ["Worker"] } });
	});

	it("leaves a subagent whose recorded call a reply on a branch the parent left made, though no result names it", async () => {
		// If this regresses, a subagent of work the parent left (it went back before that reply and went on another
		// way) is placed in the current conversation by its transcript's time alone, and the new conversation gets
		// a result for a job it never started.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		const input = main.appendMessage({ role: "user", content: "Read the notes.", timestamp: Date.now() });
		tick();
		main.appendMessage(toolCallMessage("call_left", "task"));
		tick();
		await writeSubagent(mainFile, cwd, "LeftWorker", cutOff, { spawnCallId: "call_left" });
		tick();
		main.branch(input);
		main.appendMessage(assistant({ content: [{ type: "text", text: "Starting over." }] }));

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toEqual([]);
	});

	/**
	 * A parent whose reply `call_eval` (an eval cell) and `call_bash` its process ended inside, after the cell's
	 * subagent `Worker` (spawned under `call_eval`) ended its turn with `workerTurn`, and the cell's cut-off error
	 * result named `firstHandovers` as handed over to the cell then. A first restore then ran the batch again from
	 * the reply, giving `call_eval` an error result (with `replayed`'s text and details, when given), and the
	 * process ended again while the replayed `bash` ran.
	 */
	async function replayedEvalBatch(
		workerTurn: Message[],
		firstHandovers: Array<{ id: string; aborted?: boolean }>,
		replayed?: { text: string; details: Record<string, unknown> },
		/**
		 * `lastRun: false` restores as a process that finds no earlier activation does (an older omp ran the
		 * session last), where restore goes on with nothing. `beforeRestore` writes the worker's transcript once
		 * more before that restore reads it.
		 */
		options?: { lastRun?: boolean; owedByParent?: boolean; beforeRestore?: (workerFile: string) => Promise<void> },
	) {
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		const anchor = main.appendMessage(evalAndBashReply());
		tick();
		appendExecutionStart(main, "call_eval", "eval");
		if (options?.owedByParent) {
			await recordEvalAgentJobs({ sessionManager: main } as unknown as ToolSession, ["Worker"], "owed", [
				"call_eval",
			]);
		}
		tick();
		const workerFile = await writeSubagent(mainFile, cwd, "Worker", workerTurn, {
			spawnCallId: "call_eval",
			normalExit: true,
		});
		tick();
		const agentResults = firstHandovers.map(handed => ({ ...handed, handedAt: Date.now() }));
		main.appendMessage(toolResultMessage("call_eval", "eval", { agentResults }, true));
		tick();
		main.branch(anchor);
		appendExecutionStart(main, "call_eval", "eval");
		const result = toolResultMessage("call_eval", "eval", replayed?.details ?? {}, true);
		main.appendMessage(
			replayed === undefined ? result : { ...result, content: [{ type: "text", text: replayed.text }] },
		);
		appendExecutionStart(main, "call_bash", "bash");
		await options?.beforeRestore?.(workerFile);
		if (options?.lastRun === false) {
			const sessionManager = restoringSessionManager(mainFile, main.getEntries(), main.getLeafId(), false);
			await main.close();
			return restoreWith(sessionManager);
		}
		return restoreParent(main, mainFile);
	}

	/**
	 * Replaces `file`'s session header with a record that is none, and proves the file now reads as one with no
	 * header: a transcript's first line is not always its header, so corrupting line 0 can leave it valid.
	 */
	async function breakHeader(file: string): Promise<void> {
		const lines = (await Bun.file(file).text()).split("\n").filter(line => line.trim());
		const at = lines.findIndex(line => {
			const entry: unknown = JSON.parse(line);
			return isRecord(entry) && entry.type === "session";
		});
		if (at === -1) throw new Error("Expected a session header to break");
		lines[at] = JSON.stringify({ type: "note", text: "no header here" });
		const text = `${lines.join("\n")}\n`;
		await Bun.write(file, text);
		expect(parseSessionContent(text).invalidHeader).toBe(true);
	}

	it("reads a spawn call from the mark the bounded discovery leaves, refusing an owed record a header cannot back", async () => {
		// The mark records what the discovery proved: `{}` for a header it validated, nothing at all for one it
		// could not. The reader of the spawn call takes the parent's owed record on the first, and reads the
		// transcript itself on the second, where an unreadable one is refused and reported, so the parent's
		// resumed turn is told to skip a call only for a subagent that really is there.
		const { main, mainFile, cwd } = openParent();
		const file = await writeSubagent(mainFile, cwd, "Worker", finished, { spawnCallId: "call_eval" });
		await main.close();
		const storage = defaultSessionStorage();
		const subFile = { key: "Worker", parent: null, agentId: "Worker", file, compressed: false, aborted: false };
		const read = async (mark: Record<string, never> | undefined, owed: readonly string[] | undefined) => {
			const warn = vi.spyOn(logger, "warn");
			try {
				const ids = await readRestoreSpawnCall(subFile, storage, mark, owed);
				const warned = warn.mock.calls.some(([message]) =>
					String(message).startsWith("Subagent transcript unreadable"),
				);
				return { ids, warned };
			} finally {
				warn.mockRestore();
			}
		};

		const valid = { owed: await read({}, ["call_eval"]), alone: await read({}, undefined) };
		await breakHeader(file);
		const corrupt = { owed: await read(undefined, ["call_eval"]), alone: await read(undefined, undefined) };
		// What a mark that claims a header nobody proved would do with the same transcript: the owed record is
		// taken as it stands, so the parent is told to skip a call whose subagent cannot be read at all.
		const claimedWithoutProof = await read({}, ["call_eval"]);

		expect({ valid, corrupt, claimedWithoutProof }).toEqual({
			valid: {
				owed: { ids: ["call_eval"], warned: false },
				alone: { ids: ["call_eval"], warned: false },
			},
			corrupt: {
				owed: { ids: undefined, warned: true },
				alone: { ids: undefined, warned: true },
			},
			claimedWithoutProof: { ids: ["call_eval"], warned: false },
		});
	});

	/** Appends a record that no newline ends, as a process cut off mid-write leaves one. */
	async function tearTail(file: string): Promise<void> {
		const text = await Bun.file(file).text();
		await Bun.write(file, `${text}{"type":"custom","id":"torn","parentId":null,"customType":"note"`);
		expect(parseSessionContent(text).invalidHeader).toBe(false);
	}

	/** Leaves `file` holding only blanks, as a transcript a process made and never wrote to reads. */
	async function blankFile(file: string): Promise<void> {
		const text = " \t\n\n";
		await Bun.write(file, text);
		// The loader calls no header invalid in a file with no records at all: that is what this shape tests.
		expect(parseSessionContent(text).invalidHeader).toBe(false);
	}

	/** Empties `file` altogether. */
	async function emptyFile(file: string): Promise<void> {
		await Bun.write(file, "");
		expect(parseSessionContent("").invalidHeader).toBe(false);
	}

	/** Leaves `file` holding its session header and nothing else, as a session that has just started reads. */
	async function headerOnly(file: string): Promise<void> {
		const lines = (await Bun.file(file).text()).split("\n").filter(line => line.trim());
		const head = lines.find(line => {
			const entry: unknown = JSON.parse(line);
			return isRecord(entry) && entry.type === "session";
		});
		if (!head) throw new Error("Expected a session header to keep");
		const text = `${head}\n`;
		await Bun.write(file, text);
		expect(parseSessionContent(text).invalidHeader).toBe(false);
	}

	for (const header of ["valid", "invalid", "torn", "blank", "empty", "header-only"] as const) {
		for (const skipRecorded of [true, false]) {
			it(`restores a session an older omp last ran and keeps the parent's earlier skip only for a worker whose header reads (${header}, skip ${skipRecorded ? "recorded" : "not recorded"})`, async () => {
				// A session that records no run goes on with no worker, so none of their transcripts is read whole.
				// That saving must claim nothing else: a header this reading never validated stays unknown, or the
				// reader of the spawn call accepts the parent's owed record for a transcript nothing can read, and
				// the parent's resumed turn is told not to run a call that nothing is going on with. A file of no
				// records invalidates no header, so it is such an unknown, not a known-good one. A transcript this
				// reading did see whole and found a broken header in is reported unreadable here, as a load of it
				// would report it, whether or not anything goes on to read it; a tail torn mid-record, and a file
				// that holds nothing a process could have written yet, prove nothing either way and are passed
				// over in silence, since a false alarm is worse than none.
				const warn = vi.spyOn(logger, "warn");
				const broken = {
					valid: undefined,
					invalid: breakHeader,
					torn: tearTail,
					blank: blankFile,
					empty: emptyFile,
					"header-only": headerOnly,
				}[header];
				// Only a transcript whose header this reading can validate is taken as known.
				const known = header === "valid" || header === "torn" || header === "header-only";
				const { outcome, restoreTurn } = await replayedEvalBatch(
					finished,
					[{ id: "Worker", aborted: true }],
					skipRecorded
						? { text: restoreSkippedCallReason(["Worker"]), details: { [SKIP_FLAG]: true } }
						: undefined,
					{ lastRun: false, owedByParent: true, beforeRestore: broken },
				);
				const unreadable = warn.mock.calls.filter(([message]) =>
					String(message).startsWith("Subagent transcript unreadable"),
				);

				expect({
					relaunched: outcome.subagents,
					skipped: restoreTurn.mock.calls[0]?.[0],
					warnedUnreadable: unreadable.length > 0,
				}).toEqual({
					relaunched: [],
					skipped: known && skipRecorded ? { relaunched: {}, ran: { call_eval: ["Worker"] } } : { relaunched: {} },
					warnedUnreadable: header === "invalid",
				});
			});
		}
	}

	it("keeps quiet about a patch record in a worker's tail that patches a message before it", async () => {
		// The bounded reading parses a window of the transcript, where a patch of a record before the window has
		// no target. That is no fault of the transcript: a whole-file reader's warning there would be noise at
		// every start, on every worker a long turn pushed past the window.
		const warn = vi.spyOn(logger, "warn");
		const { outcome } = await replayedEvalBatch(
			[{ role: "user", content: "x".repeat(200_000), timestamp: Date.now() }, finished[1]!],
			[{ id: "Worker", aborted: true }],
			{ text: restoreSkippedCallReason(["Worker"]), details: { [SKIP_FLAG]: true } },
			{
				lastRun: false,
				beforeRestore: async file => {
					const lines = (await Bun.file(file).text()).split("\n").filter(line => line.trim());
					const entries = lines.map(line => JSON.parse(line) as { type: string; id?: string });
					const target = entries.find(entry => entry.type === "message")?.id;
					const leaf = entries.at(-1)?.id;
					if (!target || !leaf) throw new Error("Expected a message to patch and a record to follow");
					const record = {
						type: "custom",
						customType: "entry_patch",
						id: "patch-before-the-window",
						parentId: leaf,
						timestamp: new Date().toISOString(),
						data: { patches: [{ entryId: target, message: { content: [{ type: "text", text: "elided" }] } }] },
					};
					await Bun.write(file, `${lines.join("\n")}\n${JSON.stringify(record)}\n`);
				},
			},
		);

		expect({
			relaunched: outcome.subagents,
			missingTarget: warn.mock.calls.filter(([message]) =>
				String(message).startsWith("Entry patch record targets no matching entry"),
			).length,
		}).toEqual({ relaunched: [], missingTarget: 0 });
	});

	for (const [label, aborted] of [
		[
			"leaves a key-stranded subagent at a second restore when the first cut-off result, now on the branch the replay left, handed its failure to the cell",
			false,
		],
		["control: relaunches it when that result named only its aborted run, which the cell never read", true],
	] as const) {
		it(label, async () => {
			// If this regresses, the second restore reads the subagent placed by its call but not the handover its first
			// cut-off result holds on the branch the replay left: the subagent whose failure the cell already got (and
			// whose call the replay ran again) is relaunched beside the replay's own subagent.
			const { outcome, restoreTurn } = await replayedEvalBatch(stranded, [
				aborted ? { id: "Worker", aborted: true } : { id: "Worker" },
			]);

			expect(outcome.subagents).toEqual(aborted ? ["Worker"] : []);
			expect(restoreTurn).toHaveBeenCalledWith({ relaunched: aborted ? { call_eval: ["Worker"] } : {} });
		});
	}

	for (const [label, replayed] of [
		[
			"does not run a cut-off call again whose skip an earlier restore wrote, though its relaunched subagent has finished since",
			"skip",
		],
		["control: runs it again when the replayed call's result was no skip", "none"],
		[
			"control: runs it again when the replayed call's result only reads like a skip, without the skip's details flag",
			"text",
		],
	] as const) {
		it(label, async () => {
			// If this regresses, the second restore names a call only for a subagent it relaunches now: the subagent the
			// first restore relaunched finished before the second process end, so the call runs again and starts it
			// a second time. Or a result whose text only begins as a skip's does (a tool or the model wrote it), and a
			// call that should run again does not.
			const text = restoreSkippedCallReason(["Worker"]);
			const { outcome, restoreTurn } = await replayedEvalBatch(
				finished,
				[{ id: "Worker", aborted: true }],
				replayed === "none" ? undefined : { text, details: replayed === "skip" ? { [SKIP_FLAG]: true } : {} },
			);

			expect(outcome.subagents).toEqual([]);
			expect(restoreTurn).toHaveBeenCalledWith(
				replayed === "skip" ? { relaunched: {}, ran: { call_eval: ["Worker"] } } : { relaunched: {} },
			);
		});
	}

	it("keeps an earlier restore's skip when the finished worker's spawn record is outside the tail", async () => {
		const { outcome, restoreTurn } = await replayedEvalBatch(
			[{ role: "user", content: "x".repeat(200_000), timestamp: Date.now() }, finished[1]!],
			[{ id: "Worker", aborted: true }],
			{ text: restoreSkippedCallReason(["Worker"]), details: { [SKIP_FLAG]: true } },
		);

		expect(outcome.subagents).toEqual([]);
		expect(restoreTurn).toHaveBeenCalledWith({ relaunched: {}, ran: { call_eval: ["Worker"] } });
	});

	/**
	 * A parent whose process ended inside its reply's `call_eval` and `call_bash`, after the cell's subagent `Worker`
	 * (spawned under `call_eval`) ended its turn on its key and `firstRun` wrote what the batch's first run left: by
	 * default the cell's cut-off error result, which says the cell got Worker's failure, and the closing the first
	 * restore wrote before it ran the batch again ({@link appendRestoreClosing}). A first restore then ran
	 * the batch again from the reply (with `forkAtStart`, the branch was cut at the cell's start record instead), and
	 * the process ended again before the replay's first result: `afterFork` writes the selected branch after the
	 * fork, by default the replayed cell's start record. With `noFork` the replay wrote nothing before it was cut off:
	 * its move of the leaf to the reply (`branch()`) is in memory only, so the file holds no fork and the first run
	 * stays the selected branch.
	 */
	async function writeCutOffReplay(
		options: {
			firstRun?: (main: SessionManager) => void;
			forkAtStart?: boolean;
			noFork?: boolean;
			afterFork?: (main: SessionManager) => void;
		} = {},
	): Promise<{ main: SessionManager; mainFile: string }> {
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		const anchor = main.appendMessage(evalAndBashReply());
		tick();
		const started = appendExecutionStart(main, "call_eval", "eval");
		tick();
		await writeSubagent(mainFile, cwd, "Worker", stranded, { spawnCallId: "call_eval", normalExit: true });
		tick();
		(options.firstRun ?? cellGotWorkersFailureThenRestoreClosing)(main);
		tick();
		if (options.forkAtStart) {
			main.branch(started);
			appendExecutionStart(main, "call_bash", "bash");
		} else if (!options.noFork) {
			main.branch(anchor);
			(options.afterFork ?? (() => appendExecutionStart(main, "call_eval", "eval")))(main);
		}
		return { main, mainFile };
	}

	/** Restores the parent {@link writeCutOffReplay} writes with `options` ({@link restoreParent}). */
	async function restoreAfterCutOffReplay(options: Parameters<typeof writeCutOffReplay>[0] = {}) {
		const { main, mainFile } = await writeCutOffReplay(options);
		return restoreParent(main, mainFile);
	}

	/**
	 * The closing restore writes before it runs a cut-off batch again (`restoreInterruptedTurn`): results for the
	 * reply's calls that have none, then the interrupted-turn abort. The replay's strip leaves both on the branch of
	 * the batch's first run.
	 */
	function appendRestoreClosing(main: SessionManager): void {
		const branch = main.getBranch();
		const abort = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
		if (!abort) throw new Error("Expected restore to close the cut-off turn");
		for (const result of createInterruptedToolResults(branch)) main.appendMessage(result);
		main.appendMessage(abort);
	}

	/** The default first run: the cell's cut-off error result, then the first restore's closing. */
	function cellGotWorkersFailureThenRestoreClosing(main: SessionManager): void {
		cellGotWorkersFailure(main);
		appendRestoreClosing(main);
	}

	/** The cell's cut-off error result, which says the cell got Worker's failure. */
	function cellGotWorkersFailure(main: SessionManager): void {
		main.appendMessage(
			toolResultMessage("call_eval", "eval", { agentResults: [{ id: "Worker", handedAt: Date.now() }] }, true),
		);
	}

	/** A reply a cut-off ended after it made the call `call_more`, as an Esc while it streams leaves it. */
	function abortedReplyWithCall(): AssistantMessage {
		return assistant({
			stopReason: "aborted",
			errorMessage: USER_INTERRUPT_LABEL,
			content: [{ type: "toolCall", id: "call_more", name: "bash", arguments: { command: "ls" } }],
		});
	}

	/**
	 * A reply that stopped on its output limit (`length`) after it made the call `call_long`, whose arguments were cut
	 * short; the loop pairs the call with a placeholder error result.
	 */
	function lengthReplyWithCall(): AssistantMessage {
		return assistant({
			stopReason: "length",
			content: [{ type: "toolCall", id: "call_long", name: "write", arguments: { path: "notes.md" } }],
		});
	}

	/**
	 * The eval snapshot a compaction stores after it (`persistEvalStateContext`): a `custom` message entry, not the
	 * `custom_message` entry a start or a `/tree` move writes.
	 */
	function storedEvalSnapshot(): CustomMessage {
		return {
			role: "custom",
			customType: EVAL_STATE_CONTEXT_TYPE,
			content: "eval runtime state",
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	for (const [label, rest, relaunched] of [
		[
			"leaves a key-stranded subagent whose failure the cell got, when the replay of its batch was cut off before its first result",
			undefined,
			false,
		],
		[
			"leaves it when the first run's branch holds only what a cut-off batch leaves besides: the other call's error result, the turn's abort, an exit record, a retry's model and thinking changes, an eval snapshot",
			(main: SessionManager) => {
				appendExecutionStart(main, "call_bash", "bash");
				main.appendMessage(toolResultMessage("call_bash", "bash", {}, true));
				main.appendModelChange("anthropic/claude-haiku-4-5");
				main.appendThinkingLevelChange("low");
				main.appendMessage(assistant({ stopReason: "aborted", errorMessage: "Request was aborted" }));
				main.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
					reason: "dispose",
					kind: "process_exit",
					recordedAt: new Date().toISOString(),
				});
				main.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
			},
			false,
		],
		[
			"relaunches it when that branch holds a prompt: a turn the conversation took there",
			(main: SessionManager) => main.appendMessage({ role: "user", content: "Go on.", timestamp: Date.now() }),
			true,
		],
		[
			"relaunches it when that branch holds an IRC message, which the conversation takes as a turn",
			(main: SessionManager) =>
				main.appendCustomMessageEntry("irc:incoming", "Status?", true, { from: MAIN_AGENT_ID, message: "Status?" }),
			true,
		],
		[
			"leaves it when that branch also holds a reply a cut-off ended after it made a call, and that call's error result (an Esc while the model answered the batch's results)",
			(main: SessionManager) => {
				main.appendMessage(abortedReplyWithCall());
				main.appendMessage(toolResultMessage("call_more", "bash", {}, true));
			},
			false,
		],
		[
			"leaves it when that branch also holds the empty-stop retry's marker",
			(main: SessionManager) =>
				main.branchWithSummary(main.getLeafId(), "", {
					kind: "discarded-entry-branch",
					discardedEntryId: "dropped-empty-stop",
				}),
			false,
		],
		[
			"relaunches it when that branch holds a reply that made a call and completed",
			(main: SessionManager) =>
				main.appendMessage(
					assistant({
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: "call_more", name: "bash", arguments: { command: "ls" } }],
					}),
				),
			true,
		],
		[
			"relaunches it when a cut-off reply's call there has a result that is no error",
			(main: SessionManager) => {
				main.appendMessage(abortedReplyWithCall());
				main.appendMessage(toolResultMessage("call_more", "bash", {}));
			},
			true,
		],
		[
			"leaves it when that branch also holds a reasoning-only length reply a recovery dropped",
			(main: SessionManager) =>
				main.appendMessage(
					assistant({ stopReason: "length", content: [{ type: "thinking", thinking: "Planning the next step" }] }),
				),
			false,
		],
		[
			"leaves it when that branch also holds the compaction a recovery wrote",
			(main: SessionManager) => {
				const kept = main.getLeafId();
				if (!kept) throw new Error("Expected an entry to keep");
				main.appendCompaction("S: the work so far.", undefined, kept, 10_000);
			},
			false,
		],
		[
			"leaves it when that branch also holds a recovery's compaction and the eval snapshot it stores as a message",
			(main: SessionManager) => {
				const kept = main.getLeafId();
				if (!kept) throw new Error("Expected an entry to keep");
				main.appendCompaction("S: the work so far.", undefined, kept, 10_000);
				main.appendMessage(storedEvalSnapshot());
			},
			false,
		],
		[
			"leaves it when that branch also holds a length reply with text that the recovery dropped with the window exhausted",
			(main: SessionManager) =>
				main.appendMessage(
					assistant({ stopReason: "length", content: [{ type: "text", text: "Half an answer" }] }),
				),
			false,
		],
		[
			"leaves it when that branch also holds a length reply that made a call, and that call's placeholder result",
			(main: SessionManager) => {
				main.appendMessage(lengthReplyWithCall());
				main.appendMessage(toolResultMessage("call_long", "write", {}, true));
			},
			false,
		],
		[
			"relaunches it when a length reply's call there has a result that is no error",
			(main: SessionManager) => {
				main.appendMessage(lengthReplyWithCall());
				main.appendMessage(toolResultMessage("call_long", "write", {}));
			},
			true,
		],
		["relaunches it when that branch holds a /clear", (main: SessionManager) => main.appendResetBoundary(), true],
		[
			"relaunches it when that branch holds a branch summary other than the empty-stop marker",
			(main: SessionManager) => main.branchWithSummary(main.getLeafId(), "S: what the branch did."),
			true,
		],
		[
			"relaunches it when that branch holds a reply that completed",
			(main: SessionManager) => main.appendMessage(assistant({ content: [{ type: "text", text: "Done." }] })),
			true,
		],
		[
			"relaunches it when that branch holds a result that is no error: a call that ran to its end",
			(main: SessionManager) => main.appendMessage(toolResultMessage("call_bash", "bash", {})),
			true,
		],
		[
			"relaunches it when that branch holds a result of a call the reply did not make",
			(main: SessionManager) => main.appendMessage(toolResultMessage("call_other", "bash", {}, true)),
			true,
		],
	] as const) {
		it(label, async () => {
			// If this regresses, restore judges the branch the batch's first run lies on by what the selected branch
			// wrote after the fork: a replay cut off before its first result wrote only a start record, the branch is not
			// read, and the subagent whose failure the cell got is relaunched beside the replayed cell's own. Or it reads a
			// branch that holds a turn the conversation took there as a replay's, and settles a subagent from it.
			const { outcome } = await restoreAfterCutOffReplay({
				firstRun: main => {
					cellGotWorkersFailure(main);
					rest?.(main);
				},
			});

			expect(outcome.subagents).toEqual(relaunched ? ["Worker"] : []);
		});
	}

	for (const [label, options] of [
		[
			"relaunches it when the first run's branch holds no result of the reply's calls, which no replay leaves",
			{ firstRun: (main: SessionManager) => appendAgentJobRecord(main, "Worker", "delivered") },
		],
		[
			"relaunches it when that branch forks below the reply, at the cell's start record, as a re-answer's does",
			{ forkAtStart: true },
		],
	] as const) {
		it(label, async () => {
			// If this regresses, a branch that no replay left (it holds none of the reply's results, or it forks below
			// the reply) reads as the batch's first run, and its handover settles a subagent the conversation the parent
			// went on with never got.
			const { outcome } = await restoreAfterCutOffReplay(options);

			expect(outcome.subagents).toEqual(["Worker"]);
		});
	}

	for (const [label, navigated] of [
		[
			"relaunches a subagent whose handover is only on the branch a person left by /tree to the batch's reply after an Esc",
			true,
		],
		["control: leaves it when the person stayed on that branch", false],
	] as const) {
		it(label, async () => {
			// If this regresses, restore judges that branch by its contents alone: an Esc leaves what a replay leaves
			// (error results, an abort with no calls, start, job and exit records), so the handover on it settles a
			// subagent the conversation the person went on with, after their `/tree` move and new prompt, never got.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			tick();
			const anchor = main.appendMessage(toolCallMessage("call_eval", "eval"));
			appendExecutionStart(main, "call_eval", "eval");
			await recordEvalAgentJobs(records, ["Worker"], "owed", ["call_eval"]);
			tick();
			await writeSubagent(mainFile, cwd, "Worker", stranded, { normalExit: true, spawnCallId: "call_eval" });
			tick();
			appendAgentJobRecord(main, "Worker", "delivered");
			main.appendMessage(
				toolResultMessage("call_eval", "eval", { agentResults: [{ id: "Worker", handedAt: Date.now() }] }, true),
			);
			main.appendMessage(assistant({ stopReason: "aborted", errorMessage: USER_INTERRUPT_LABEL }));
			tick();
			if (navigated) main.branch(anchor);
			main.appendMessage({ role: "user", content: "Do something else.", timestamp: Date.now() });
			main.appendMessage(assistant({ content: [{ type: "text", text: "Doing it." }] }));

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(navigated ? ["Worker"] : []);
		});
	}

	it("leaves it when the replay was cut off before it started any call: its leaf move wrote nothing, so the first run stays selected", async () => {
		// A replay moves the leaf to the batch's reply in memory only (`branch()`), so when its process ends before the
		// first call starts, the file holds no fork and a reload selects the first run's tail. If this regresses, the
		// handover on that selected branch no longer settles Worker, and it is relaunched beside the cell the batch runs
		// again.
		const { outcome } = await restoreAfterCutOffReplay({ noFork: true });

		expect(outcome.subagents).toEqual([]);
	});

	for (const [label, afterFork, relaunched] of [
		[
			"leaves it when a replay's model change was followed by a quit: the restoring process's exit recovery closes the reply's calls, and restore runs the batch again",
			(main: SessionManager) => {
				main.appendModelChange("anthropic/claude-haiku-4-5");
				appendDisposeExit(main); // the quit: a normal exit that lists the reply's calls as pending
				appendProcessStart(main); // the --restore process
			},
			false,
		],
		[
			"relaunches it when a replay's model change was followed by a kill: the restoring process's startup writes its eval snapshot after it, and restore asks the model again",
			(main: SessionManager) => {
				main.appendModelChange("anthropic/claude-haiku-4-5");
				appendProcessStart(main); // the --restore process: no exit to recover, then its startup snapshot
			},
			true,
		],
		[
			"relaunches it when a /retry replay's compaction before its request wrote a compaction and the eval snapshot it stores as a message, then the process was killed",
			(main: SessionManager) => {
				const kept = main.getLeafId();
				if (!kept) throw new Error("Expected the reply to keep");
				main.appendCompaction("S: the work so far.", undefined, kept, 10_000);
				main.appendMessage(storedEvalSnapshot());
				appendProcessStart(main); // the --restore process
			},
			true,
		],
		[
			"relaunches it when a session switch closed the turn, after the quit that recorded its exit, with the interrupted-turn abort and no results for the reply's calls",
			(main: SessionManager) => {
				appendDisposeExit(main); // the quit: the switch closes only a turn a recorded exit follows
				// The switch (`agent-session.ts:14342-14354`): its model change, then exit recovery's abort, without results.
				main.appendModelChange("anthropic/claude-sonnet-4-5");
				const abort = createInterruptedTurnAbortMessage(main.getBranch());
				if (!abort) throw new Error("Expected the switch to close the parent's turn");
				main.appendMessage(abort);
				appendProcessStart(main); // the --restore process
			},
			true,
		],
		[
			"relaunches it when a replay's compaction stripped the reply's calls and the model's reply then failed on its key",
			(main: SessionManager) => {
				const kept = main.getLeafId();
				if (!kept) throw new Error("Expected the reply to keep");
				main.appendCompaction("S: the work so far.", undefined, kept, 10_000);
				main.appendMessage(
					assistant({ stopReason: "error", errorMessage: KEY_ERROR, credentialUnavailable: true }),
				);
				appendProcessStart(main); // the --restore process
			},
			true,
		],
	] as const) {
		it(label, async () => {
			// What a replay or a later writer put under the reply before the batch's first call, and what the restoring
			// process writes as it starts, decide whether restore runs that batch again: it closes the turn and replays
			// the batch only when the batch's results then follow the reply in the context (`toolReplayAnchor`). A record
			// (a fallback revert's model change, an exit record) keeps that; an eval snapshot or a later reply, or a
			// closing that gives the reply's calls no results, makes restore ask the model again. The reply calls an eval
			// cell, so each process that starts on the session writes its eval snapshot. If this regresses, either Worker
			// is relaunched beside a cell the batch runs again, or it is left while no cell runs its work again.
			const { outcome } = await restoreAfterCutOffReplay({ afterFork });

			expect(outcome.subagents).toEqual(relaunched ? ["Worker"] : []);
		});
	}

	/**
	 * A parent in a session with no eval call: its reply calls `task` (`call_task`), whose subagent Worker ended its turn
	 * on its key, and the call got back an error result that names Worker's run (what the tool returns when a run
	 * settled and a later step failed, `task/index.ts:2084-2109`); the parent's next reply then failed on its key, the
	 * failed turn a `/retry` acts on. A replay of the batch from the reply then wrote
	 * `afterFork` under the reply. No process that starts on such a session writes an eval snapshot: its history holds
	 * no eval activity, and a fresh process holds no eval runtime.
	 */
	async function restoreAfterTaskReplay(afterFork: (main: SessionManager) => void) {
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		const anchor = main.appendMessage(toolCallMessage("call_task", "task"));
		tick();
		appendExecutionStart(main, "call_task", "task");
		tick();
		await writeSubagent(mainFile, cwd, "Worker", stranded, { spawnCallId: "call_task", normalExit: true });
		tick();
		const details: TaskToolDetails = {
			projectAgentsDir: null,
			results: [{ ...subagentResult("Worker"), exitCode: 1, output: "", error: KEY_ERROR }],
			totalDurationMs: 5,
		};
		main.appendMessage(toolResultMessage("call_task", "task", details, true));
		main.appendMessage(assistant({ stopReason: "error", errorMessage: KEY_ERROR, credentialUnavailable: true }));
		tick();
		main.branch(anchor);
		afterFork(main);
		return restoreParent(main, mainFile);
	}

	for (const [label, afterFork, relaunched] of [
		[
			"leaves it when a /retry replay's fallback revert wrote a model change under a task reply before its first call, then the process was killed",
			(main: SessionManager) => {
				main.appendModelChange("anthropic/claude-haiku-4-5");
				appendExitRecovery(main); // the --restore process: nothing to recover after a kill
			},
			false,
		],
		[
			"relaunches it when a replay's model change under a task reply was followed by a quit, omp -c and a /restart with no input: restore resumes no turn",
			(main: SessionManager) => {
				main.appendModelChange("anthropic/claude-haiku-4-5");
				appendDisposeExit(main); // the quit
				appendExitRecovery(main); // omp -c
				appendDisposeExit(main); // the /restart
				appendExitRecovery(main); // the --restore process
			},
			true,
		],
	] as const) {
		it(label, async () => {
			// Restore closes a turn a kill cut off and runs the batch again, so a `task` reply's first run is read and
			// Worker, whose failure the call got, is left. After a quit the next start's exit recovery closes the turn,
			// and a normal exit after that turn leaves restore no turn to resume, so the batch does not run again and
			// Worker is relaunched. If this regresses, either Worker is relaunched beside a call the batch runs again, or
			// it is left while no call runs its work again.
			const { outcome } = await restoreAfterTaskReplay(afterFork);

			expect(outcome.subagents).toEqual(relaunched ? ["Worker"] : []);
		});
	}

	/** The exit record a quit or a `/restart` writes as its session is disposed: `normal`, with the branch's calls that have no result. */
	function appendDisposeExit(main: SessionManager): void {
		const pendingToolCalls = collectPendingToolCalls(main.getBranch());
		main.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: new Date().toISOString(),
			...(pendingToolCalls.length > 0 ? { pendingToolCalls } : {}),
		});
	}

	/**
	 * Exit recovery as a process starts on the session (`sdk.ts:2209-2215`): it closes a turn the recorded exit left
	 * unfinished (its calls' results, then the interrupted-turn abort). A kill records no exit, so it recovers nothing.
	 */
	function appendExitRecovery(main: SessionManager): void {
		const branch = main.getBranch();
		const abort = createInterruptedTurnAbortMessage(branch);
		if (abort) {
			for (const result of createInterruptedToolResults(branch)) main.appendMessage(result);
			main.appendMessage(abort);
		}
	}

	/** What a process writes as it starts on a session whose history holds an eval call: exit recovery, then its eval snapshot. */
	function appendProcessStart(main: SessionManager): void {
		appendExitRecovery(main);
		main.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
	}

	/**
	 * A parent whose cell `call_eval` handed it Worker's key failure and was cut off by an Esc, after which the person
	 * moved to the cell's reply in `/tree`: `navigateTree` writes an eval snapshot under the reply, which makes the move
	 * a fork in the file. `after` writes what followed, with no input.
	 */
	async function restoreAfterTreeMoveToReply(after: (main: SessionManager) => void) {
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const records = { sessionManager: main } as unknown as ToolSession;
		tick();
		const anchor = main.appendMessage(toolCallMessage("call_eval", "eval"));
		appendExecutionStart(main, "call_eval", "eval");
		await recordEvalAgentJobs(records, ["Worker"], "owed", ["call_eval"]);
		tick();
		await writeSubagent(mainFile, cwd, "Worker", stranded, { normalExit: true, spawnCallId: "call_eval" });
		tick();
		appendAgentJobRecord(main, "Worker", "delivered");
		main.appendMessage(
			toolResultMessage("call_eval", "eval", { agentResults: [{ id: "Worker", handedAt: Date.now() }] }, true),
		);
		main.appendMessage(assistant({ stopReason: "aborted", errorMessage: USER_INTERRUPT_LABEL }));
		tick();
		main.branch(anchor);
		main.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime state", false);
		tick();
		after(main);
		return restoreParent(main, mainFile);
	}

	for (const [label, after] of [
		["relaunches it when a /tree move to the reply after an Esc was followed by a kill", () => {}],
		[
			"relaunches it when a /tree move to the reply after an Esc was followed by a /restart: its exit, then exit recovery's closing of the reply's call at the next start",
			(main: SessionManager) => {
				appendDisposeExit(main);
				appendProcessStart(main);
			},
		],
		[
			"relaunches it when a /tree move to the reply after an Esc was followed by a quit, omp -c and a /restart with no input: restore does not resume that turn",
			(main: SessionManager) => {
				appendDisposeExit(main); // the quit
				appendProcessStart(main); // omp -c
				appendDisposeExit(main); // the /restart
				appendProcessStart(main); // the --restore process
			},
		],
		[
			"relaunches it when a /tree move to the reply after an Esc wrote a summary of the branch it left, then a kill",
			(main: SessionManager) => {
				main.branchWithSummary(main.getLeafId(), "S: what the branch did.");
			},
		],
	] as const) {
		it(label, async () => {
			// A `/tree` move to the reply leaves what a replay leaves on the branch it left (error results, an abort with
			// no calls, start, job and exit records), but restore does not run the reply's calls again after it: the move's
			// eval snapshot (and a summary, when it writes one) sits between the reply and the results restore's closing
			// gives its calls, so restore asks the model again; after a normal exit it resumes no turn at all. If this
			// regresses, that branch is read and Worker is left while no cell runs its work again.
			const { outcome } = await restoreAfterTreeMoveToReply(after);

			expect(outcome.subagents).toEqual(["Worker"]);
		});
	}

	for (const [label, selected] of [
		[
			"relaunches a subagent still owed when the selected branch after the fork starts only a call the reply did not make",
			(main: SessionManager) => {
				main.appendMessage(toolCallMessage("call_other", "bash"));
				appendExecutionStart(main, "call_other", "bash");
			},
		],
		[
			"relaunches a subagent still owed when the selected branch after the closed reply holds a length reply with a call and its placeholder result: restore asks the model again",
			(main: SessionManager) => {
				appendDisposeExit(main);
				appendProcessStart(main);
				main.appendMessage(lengthReplyWithCall());
				main.appendMessage(toolResultMessage("call_long", "write", {}, true));
			},
		],
	] as const) {
		it(label, async () => {
			// If this regresses, the selected side reads as the replay of the reply's batch though restore does not run
			// that batch again: a start record of another call is no replay of it, and with a `length` reply's placeholder
			// result as the turn's tail, restore replays no batch at all: `/retry` refuses a `length` reply as a batch's
			// reply (`toolReplayStart`) and asks the model again. The handover on the first run's branch would then
			// settle a subagent the parent still waits on: Background is owed from an earlier reply, so it is relaunched
			// unless that branch is read.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const records = { sessionManager: main } as unknown as ToolSession;
			tick();
			main.appendMessage(toolCallMessage("call_agent", "eval"));
			await recordEvalAgentJobs(records, ["Background"], "owed");
			tick();
			await writeSubagent(mainFile, cwd, "Background", stranded, { normalExit: true, spawnCallId: "call_agent" });
			tick();
			main.appendMessage(toolResultMessage("call_agent", "eval", {}));
			tick();
			const anchor = main.appendMessage(evalAndBashReply());
			tick();
			appendExecutionStart(main, "call_eval", "eval");
			tick();
			main.appendMessage(
				toolResultMessage(
					"call_eval",
					"eval",
					{ agentResults: [{ id: "Background", handedAt: Date.now() }] },
					true,
				),
			);
			tick();
			main.branch(anchor);
			selected(main);

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome.subagents).toEqual(["Background"]);
		});
	}

	it(
		"judges the branches off the selected one when a corrupt file holds entries whose parents run in a cycle",
		async () => {
			// If this regresses, the walk from an off-branch entry to its fork follows the cycle for ever, and restore
			// never ends (the restore deadline fails the test); or restore does not warn of the file.
			const { main, mainFile } = await writeCutOffReplay();

			const { outcome, cycleWarnings } = await restoreParentInWorker(main, mainFile, parentCycle());

			expect(outcome.subagents).toEqual([]);
			expect(cycleWarnings).toEqual([{ transcript: mainFile }]);
		},
		WORKER_TEST_TIMEOUT_MS,
	);

	it("relaunches a subagent the current conversation still waits on, when its handover is only on the branch a /tree re-answer of an ask left", async () => {
		// If this regresses, the branch a person left by re-answering an `ask` (the reply's only call, which got its
		// result with no start record) reads as a replay's, and the handover on it settles a subagent the conversation
		// they went on with never got.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const records = { sessionManager: main } as unknown as ToolSession;
		tick();
		main.appendMessage(toolCallMessage("call_agent", "eval"));
		await recordEvalAgentJobs(records, ["Background"], "owed");
		tick();
		await writeSubagent(mainFile, cwd, "Background", stranded, { normalExit: true, spawnCallId: "call_agent" });
		tick();
		main.appendMessage(toolResultMessage("call_agent", "eval", {}));
		tick();
		main.appendMessage({ role: "user", content: "Which way?", timestamp: Date.now() });
		const askReply = main.appendMessage(toolCallMessage("call_ask", "ask"));
		main.appendMessage(toolResultMessage("call_ask", "ask", {}));
		main.appendMessage(toolCallMessage("call_wait", "eval"));
		appendAgentJobRecord(main, "Background", "delivered");
		main.appendMessage(
			toolResultMessage("call_wait", "eval", { agentResults: [{ id: "Background", handedAt: Date.now() }] }),
		);
		main.appendMessage(assistant({ content: [{ type: "text", text: "Background could not run." }] }));
		tick();
		// The person re-answered the ask in `/tree`: a sibling result under the reply, and the conversation went on.
		main.branch(askReply);
		main.appendMessage(toolResultMessage("call_ask", "ask", {}));
		main.appendMessage(assistant({ content: [{ type: "text", text: "Going the other way." }] }));

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toEqual(["Background"]);
	});

	it("leaves a subagent an earlier reply spawned, whose handover the first run of a replayed cell held", async () => {
		// The rule covers every subagent spawned in the current conversation, not only one the replayed reply's calls
		// spawned: the first restore read this handover on the selected branch and left the subagent, so the second
		// must too. If this regresses, the second restore relaunches a subagent whose failure the cell got.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const records = { sessionManager: main } as unknown as ToolSession;
		tick();
		main.appendMessage(toolCallMessage("call_agent", "eval"));
		await recordEvalAgentJobs(records, ["Background"], "owed");
		tick();
		await writeSubagent(mainFile, cwd, "Background", stranded, { normalExit: true, spawnCallId: "call_agent" });
		tick();
		main.appendMessage(toolResultMessage("call_agent", "eval", {}));
		tick();
		const anchor = main.appendMessage(evalAndBashReply());
		tick();
		appendExecutionStart(main, "call_eval", "eval");
		tick();
		main.appendMessage(
			toolResultMessage("call_eval", "eval", { agentResults: [{ id: "Background", handedAt: Date.now() }] }, true),
		);
		tick();
		main.branch(anchor);
		appendExecutionStart(main, "call_eval", "eval");
		main.appendMessage(toolResultMessage("call_eval", "eval", {}, true));
		appendExecutionStart(main, "call_bash", "bash");

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome.subagents).toEqual([]);
	});

	it("relaunches only the streamed reply's spawn when the replaced reply forked after the input, from a summary both branches share", async () => {
		// If this regresses, the replacement window opens at the first entry after the input, which here is the
		// summary both branches share, before the replaced reply: that reply's spawn is relaunched for a conversation
		// that abandoned it.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		const input = main.getLeafId();
		if (!input) throw new Error("Expected the parent's input entry");
		tick();
		main.branchWithSummary(input, "S1: the work so far.");
		const shared = main.getLeafId();
		if (!shared) throw new Error("Expected the shared summary entry");
		tick();
		main.appendMessage(toolCallMessage("call_eval_replaced", "eval"));
		tick();
		await writeSubagent(mainFile, cwd, "Replaced", stranded, { normalExit: true });
		tick();
		// The parent went back onto the shared summary; selecting it saved a second summary there.
		main.branchWithSummary(shared, "S2: the replaced reply ran a cell.");
		tick();
		await writeSubagent(mainFile, cwd, "Streamed", stranded, { normalExit: true });

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: ["Streamed"] });
	});

	for (const [records, details, relaunched] of [
		["leaves it when the eval result's agentResults names it", { agentResults: [{ id: "Held" }] }, false],
		["control: relaunches it when the eval result names no agent result", {}, true],
	] as const) {
		it(`a key-stranded subagent whose failure the parent's cut-off eval cell got through tool.task: ${records}`, async () => {
			// The process went away inside the cell that got the failure. Only `agentResults` shows the handover: without
			// it, the cut-off call reads as still waiting on what it spawned.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			tick();
			main.appendMessage(toolCallMessage("call_eval_cut", "eval"));
			tick();
			await writeSubagent(mainFile, cwd, "Held", stranded, { normalExit: true });
			tick();
			main.appendMessage(toolResultMessage("call_eval_cut", "eval", details, true));
			main.appendMessage(
				assistant({
					stopReason: "aborted",
					errorMessage: GENERIC_ABORT_SENTINEL,
					errorId: AIError.create(AIError.Flag.Abort),
				}),
			);

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: relaunched ? ["Held"] : [] });
		});
	}

	it("relaunches a background subagent an eval cell's tool.task started, whose result never reached the parent, after a later call is cut off", async () => {
		// If this regresses, the `owed` record a bridged background spawn leaves is not read: the subagent, whose
		// "started" result settled nothing and whose failure never reached the parent, is outside the cut-off call's
		// window and is left, though its parent still waits on it.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		main.appendMessage(toolCallMessage("call_eval_spawn", "eval"));
		appendAgentJobRecord(main, "Spawned", "owed");
		tick();
		await writeSubagent(mainFile, cwd, "Spawned", stranded, { normalExit: true });
		tick();
		main.appendMessage(toolResultMessage("call_eval_spawn", "eval", {}));
		tick();
		main.appendMessage(toolCallMessage("call_read", "read"));

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: ["Spawned"] });
	});

	it("does not relaunch a background subagent whose failure an eval cell's tool.wait handed over", async () => {
		// The records a bridged `tool.wait` leaves: `delivered` before the cell gets the result, and the subagent in
		// the eval result's `agentResults`.
		const { main, mainFile, cwd } = openParent();
		for (const message of parentTaskCall("Spawned", "started")) main.appendMessage(message);
		main.appendMessage(assistant({ content: [{ type: "text", text: "Spawned is running." }] }));
		await writeSubagent(mainFile, cwd, "Spawned", stranded, { normalExit: true });
		main.appendMessage({ role: "user", content: "check on it", timestamp: Date.now() });
		main.appendMessage(toolCallMessage("call_eval_wait", "eval"));
		appendAgentJobRecord(main, "Spawned", "delivered");
		main.appendMessage(toolResultMessage("call_eval_wait", "eval", { agentResults: [{ id: "Spawned" }] }));
		main.appendMessage(assistant({ content: [{ type: "text", text: "Spawned could not run." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	/** The record of eval `agent()` job `agentId` that its owner's transcript holds (`eval-agent-job`). */
	function appendAgentJobRecord(main: SessionManager, agentId: string, state: "owed" | "delivered"): void {
		main.appendCustomEntry("eval-agent-job", { agentId, state });
	}

	it("relaunches an eval agent() job's key-stranded subagent while its result is still owed to its idle parent", async () => {
		// If this regresses, the result a background agent() job still owes its parent stops counting as the
		// parent's wait, and `omp --restore` loses work the parent will receive as a delivery.
		const { main, mainFile, cwd } = openParent();
		appendAgentJobRecord(main, "Owed", "owed");
		appendParentToolResult(main, "eval", {});
		await writeSubagent(mainFile, cwd, "Owed", stranded, { normalExit: true });
		main.appendMessage(assistant({ content: [{ type: "text", text: "Owed is running." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: ["Owed"] });
		expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "Owed", restore: true });
	});

	it("does not relaunch an eval agent() job's key-stranded subagent whose result an eval cell's wait() delivered", async () => {
		const { main, mainFile, cwd } = openParent();
		appendAgentJobRecord(main, "Waited", "owed");
		await writeSubagent(mainFile, cwd, "Waited", stranded, { normalExit: true });
		// wait() writes `delivered` before the cell receives the result; the eval result names the run it handed over.
		appendAgentJobRecord(main, "Waited", "delivered");
		appendParentToolResult(main, "eval", { agentResults: [{ id: "Waited" }] });
		main.appendMessage(assistant({ content: [{ type: "text", text: "Waited could not run." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	it("does not relaunch an eval agent() job's key-stranded subagent whose result a backgrounded cell delivered", async () => {
		const { main, mainFile, cwd } = openParent();
		appendAgentJobRecord(main, "InBackground", "owed");
		appendParentToolResult(main, "eval", { async: { state: "running", jobId: "eval-job", type: "eval" } });
		await writeSubagent(mainFile, cwd, "InBackground", stranded, { normalExit: true });
		// The backgrounded cell's wait() wrote `delivered`; the cell's own job result then reached the parent.
		appendAgentJobRecord(main, "InBackground", "delivered");
		jobResultRecords["its async-result delivery"]!(main, "eval-job", "completed");
		main.appendMessage(assistant({ content: [{ type: "text", text: "The cell finished." }] }));

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	it("does not relaunch an eval agent() job's key-stranded subagent delivered just before its parent's process went away", async () => {
		// wait() writes `delivered` before the handover, so the only window a crash leaves is `delivered` without the
		// eval result that records the handover. The parent's turn was still live, which alone would relaunch it.
		const { main, mainFile, cwd } = openParent();
		appendAgentJobRecord(main, "Crashed", "owed");
		await writeSubagent(mainFile, cwd, "Crashed", stranded, { normalExit: true });
		main.appendMessage(
			assistant({
				content: [{ type: "toolCall", id: "call_eval_crash", name: "eval", arguments: {} }],
				stopReason: "toolUse",
			}),
		);
		appendAgentJobRecord(main, "Crashed", "delivered");

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	it("does not relaunch a subagent stranded without its key under a subagent spawned before the main session's /clear, though its own parent still waits on it", async () => {
		// If this regresses, `--restore` relaunches a subagent of a subagent of work the user cleared, whose own
		// parent is not relaunched: the cleared work goes on, and its result reaches a parent that never runs again.
		const start = Date.parse("2026-11-17T12:00:00.000Z");
		setSystemTime(new Date(start));
		const { main, mainFile, cwd } = openParent();
		appendTaskSpawn(main, "Outer");
		// Outer's call to Inner got no result (Outer still waits on it), then Outer exited normally.
		await writeSubagent(path.join(mainFile.slice(0, -6), "Outer.jsonl"), cwd, "Inner", stranded, {
			normalExit: true,
		});
		await writeSubagent(
			mainFile,
			cwd,
			"Outer",
			[{ role: "user", content: "Outer task", timestamp: Date.now() }, ...parentTaskCall("Inner", "cut off")],
			{ normalExit: true },
		);
		setSystemTime(new Date(start + 60_000));
		main.appendResetBoundary();
		setSystemTime(new Date(start + 120_000));
		main.appendMessage({ role: "user", content: "new work", timestamp: Date.now() });
		setSystemTime();

		const { outcome, followUp } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
		expect(followUp).not.toHaveBeenCalled();
	});

	for (const [label, claimed] of [
		[
			"never relaunches a key-stranded vibe worker that interactive mode rehydrated, though a cut-off vibe_wait waited on it",
			true,
		],
		["control: relaunches the same key-stranded subagent when no vibe record claims it", false],
	] as const) {
		it(label, async () => {
			// Interactive mode rehydrates vibe workers as subagent refs before `--restore` runs, so the persisted roster
			// keeps them. If this regresses, `--restore` runs the vibe worker's turn as a task job beside vibe mode's own
			// record of it, whose director decides its next turn.
			const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
			const { main, mainFile, cwd } = openParent();
			const lifecycle = (data: Record<string, unknown>) =>
				main.appendCustomEntry("vibe-session-lifecycle", {
					version: 1,
					id: "Vibe-1",
					ownerId: MAIN_AGENT_ID,
					parentSessionId: main.getSessionId(),
					...data,
				});
			tick();
			main.appendMessage(toolCallMessage("call_spawn", "vibe_spawn"));
			if (claimed) {
				lifecycle({
					action: "spawn",
					cli: "fast",
					agent: VIBE_CLI_AGENT.fast,
					childSessionFile: "Vibe-1.jsonl",
					createdAt: Date.now(),
				});
			}
			tick();
			main.appendMessage(toolResultMessage("call_spawn", "vibe_spawn", {}));
			tick();
			main.appendMessage(toolCallMessage("call_vibe_wait", "vibe_wait"));
			if (claimed) lifecycle({ action: "turn-started", turn: 1 });
			// The worker's transcript begins inside the cut-off call's window, so only vibe mode's claim keeps it out.
			tick();
			await writeSubagent(mainFile, cwd, "Vibe-1", stranded, { normalExit: true });
			setSystemTime();
			// Interactive mode's start-up, before `--restore`: vibe mode registers its resumable worker.
			const rehydrated = await VibeSessionRegistry.global().rehydrate({
				getSessionId: () => main.getSessionId(),
				getSessionFile: () => mainFile,
				sessionManager: main as unknown as ToolSession["sessionManager"],
				settings: Settings.isolated(),
			});
			expect(rehydrated).toBe(claimed ? 1 : 0);
			if (claimed) {
				expect(AgentRegistry.global().get("Vibe-1")).toMatchObject({ kind: "sub", parentId: MAIN_AGENT_ID });
			}

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: claimed ? [] : ["Vibe-1"] });
		});
	}

	it("relaunches a later spawn of an id a discarded launch never wrote a transcript for, cut off with no record yet", async () => {
		// If this regresses, the old discard record decides for the id however late: a later process allocated the id
		// again (the discarded launch never wrote a transcript), its spawn had written no record when the process went
		// away inside the call, and `--restore` leaves a subagent its parent still waits on.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		main.appendCustomEntry("task-launch-discarded", { agentId: "Reused" });
		tick();
		main.appendMessage(assistant({ content: [{ type: "text", text: "Moved on." }] }));
		main.appendMessage({ role: "user", content: "try again", timestamp: Date.now() });
		tick();
		main.appendMessage(toolCallMessage("call_task_again", "task"));
		tick();
		await writeSubagent(mainFile, cwd, "Reused", stranded, { normalExit: true });

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: ["Reused"] });
	});

	it("leaves a launch whose discard record is on the selected branch and came after its transcript began", async () => {
		// The guard beside the reused-id case: the discard still decides for the launch it was written for.
		const tick = clockFrom(Date.parse("2026-11-17T12:00:00.000Z"));
		const { main, mainFile, cwd } = openParent();
		tick();
		main.appendMessage(toolCallMessage("call_task_stream", "task"));
		tick();
		await writeSubagent(mainFile, cwd, "Reused", stranded, { normalExit: true });
		tick();
		main.appendCustomEntry("task-launch-discarded", { agentId: "Reused" });

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: [] });
	});

	/**
	 * Restores a parent whose sync call spawned "Unsettled", which was stranded without its key, and got the run's
	 * failed result (with `run`'s fields) after the subagent's turn began: `record` writes that result and what
	 * follows it in the parent's transcript.
	 */
	async function restoreAfterSyncResult(
		run: Partial<SingleResult>,
		record: (main: SessionManager, result: Message) => void,
	) {
		const start = Date.parse("2026-11-17T12:00:00.000Z");
		setSystemTime(new Date(start));
		const { main, mainFile, cwd } = openParent();
		const [call, result] = parentTaskCall("Unsettled", "failed", run);
		main.appendMessage(call!);
		await writeSubagent(mainFile, cwd, "Unsettled", stranded, { normalExit: true });
		setSystemTime(new Date(start + 60_000));
		record(main, result!);
		setSystemTime();
		return restoreParent(main, mainFile);
	}

	for (const [record, run] of Object.entries(unsettledRunResults)) {
		it(`relaunches a subagent stranded without its key whose parent's sync call recorded ${record}`, async () => {
			// If this regresses, the result the parent's agent loop records as its process goes away inside the call
			// reads as the subagent's failure, which the parent never acted on: `--restore` loses the subagent's turn.
			// The call's result is written as the parent's process goes away, after the subagent's turn began.
			const { outcome, followUp } = await restoreAfterSyncResult(run, (main, result) => main.appendMessage(result));

			expect(outcome).toEqual({ turn: false, subagents: ["Unsettled"] });
			expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "Unsettled", restore: true });
		});
	}

	const settledRuns: Array<[run: string, result: Partial<SingleResult>]> = [
		["whose worker crashed while its parent lived on", crashedWorkerRun],
		["whose aborted run's result its parent read", unsettledRunResults["the run its process exit cut off"]!],
	];
	for (const [run, result] of settledRuns) {
		for (const [turn, laterTurn] of Object.entries(laterTurns)) {
			it(`does not relaunch a subagent stranded without its key ${run}, after which ${turn}`, async () => {
				// If this regresses, a lost worker's or an aborted run's result reads as unsettled after the parent read
				// it and went on: `--restore` relaunches the subagent, and the parent receives a second result for a call
				// it acted on.
				const { outcome, followUp } = await restoreAfterSyncResult(result, (main, message) => {
					main.appendMessage(message);
					main.appendMessage(laterTurn());
				});

				expect(outcome).toEqual({ turn: false, subagents: [] });
				expect(followUp).not.toHaveBeenCalled();
			});
		}
	}

	for (const [end, endTurn] of Object.entries(exitTurnEnds)) {
		it(`relaunches a subagent stranded without its key whose worker its parent's exit lost, the call's result followed only by ${end}`, async () => {
			// If this regresses, the record that ends the parent's turn as its process goes away reads as a turn the
			// parent took after the result: `--restore` loses the turn of a subagent its parent still waits on.
			const { outcome, followUp } = await restoreAfterSyncResult(
				unsettledRunResults["the run lost with its worker thread"]!,
				(main, result) => {
					// As the parent's process goes away, its dispose records the exit first; the call's result and the
					// record that ends the turn follow.
					main.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
						reason: "sigterm",
						kind: "signal",
						recordedAt: new Date().toISOString(),
					});
					main.appendMessage(result);
					main.appendMessage(endTurn(main.getBranch()));
				},
			);

			expect(outcome).toEqual({ turn: false, subagents: ["Unsettled"] });
			expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "Unsettled", restore: true });
		});
	}

	it("relaunches a background subagent stranded without its key whose parent holds only the record that started it", async () => {
		// If this regresses, a background subagent whose failed job result never reached its parent is lost: the
		// parent's record of its start reads as its result.
		const { main, mainFile, cwd } = openParent();
		for (const message of parentTaskCall("Started", "started")) main.appendMessage(message);
		main.appendMessage(assistant({ content: [{ type: "text", text: "Started is running." }] }));
		await writeSubagent(mainFile, cwd, "Started", stranded, { normalExit: true });

		const { outcome } = await restoreParent(main, mainFile);

		expect(outcome).toEqual({ turn: false, subagents: ["Started"] });
	});

	for (const [record, deliver] of Object.entries(jobResultRecords)) {
		it(`does not relaunch a background subagent stranded without its key whose failed job result reached its parent: ${record}`, async () => {
			// If this regresses, `--restore` relaunches a background subagent whose failure its parent's model already
			// acted on, and the parent receives the job's result a second time.
			const { main, mainFile, cwd } = openParent();
			for (const message of parentTaskCall("Delivered", "started")) main.appendMessage(message);
			main.appendMessage(assistant({ content: [{ type: "text", text: "Delivered is running." }] }));
			await writeSubagent(mainFile, cwd, "Delivered", stranded, { normalExit: true });
			deliver(main, "Delivered", "failed");
			main.appendMessage(assistant({ content: [{ type: "text", text: "Delivered could not run." }] }));

			const { outcome, followUp } = await restoreParent(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: [] });
			expect(followUp).not.toHaveBeenCalled();
		});

		it(`relaunches a subagent whose follow-up turn ended without its key when its parent holds only an earlier turn's result: ${record}`, async () => {
			// If this regresses, the result of the subagent's first turn reads as the failure of the turn its parent
			// messaged it for: the parent waits on that turn, and `--restore` never goes on with it.
			setSystemTime(new Date(FOLLOW_UP_START));
			const { main, mainFile, cwd } = openParent();
			for (const message of parentTaskCall("FollowedUp", "started")) main.appendMessage(message);
			await writeFollowedUp(mainFile, cwd, () => {
				deliver(main, "FollowedUp", "completed");
				main.appendMessage(assistant({ content: [{ type: "text", text: "Asked FollowedUp for the rest." }] }));
			});

			const { outcome, followUp } = await restoreParent(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: ["FollowedUp"] });
			expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "FollowedUp", restore: true });
		});
	}

	/** The records an eval cell leaves when a bridged call hands it subagent `id`'s result. */
	const evalHandovers: Record<string, { agentJob: boolean; record: (main: SessionManager, id: string) => void }> = {
		"an eval cell's tool.task result": {
			agentJob: false,
			record: (main, id) => appendParentToolResult(main, "eval", { agentResults: [{ id, handedAt: Date.now() }] }),
		},
		"an agent() job's wait() in a foreground cell": {
			agentJob: true,
			record: (main, id) => {
				appendAgentJobRecord(main, id, "delivered");
				appendParentToolResult(main, "eval", { agentResults: [{ id, handedAt: Date.now() }] });
			},
		},
		"an agent() job's wait() in a backgrounded cell": {
			agentJob: true,
			record: (main, id) => appendAgentJobRecord(main, id, "delivered"),
		},
	};

	for (const [handover, { agentJob, record }] of Object.entries(evalHandovers)) {
		it(`relaunches a subagent whose follow-up turn ended without its key after ${handover} handed its parent the first turn's result`, async () => {
			// If this regresses, the eval handover of the subagent's first result reads as the failure of the turn its
			// parent messaged it for: `--restore` never goes on with that turn, as it does for a `task` spawn's.
			setSystemTime(new Date(FOLLOW_UP_START));
			const { main, mainFile, cwd } = openParent();
			if (agentJob) appendAgentJobRecord(main, "FollowedUp", "owed");
			await writeFollowedUp(mainFile, cwd, () => {
				record(main, "FollowedUp");
				main.appendMessage(assistant({ content: [{ type: "text", text: "Asked FollowedUp for the rest." }] }));
			});

			const { outcome, followUp } = await restoreParent(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: ["FollowedUp"] });
			expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "FollowedUp", restore: true });
		});
	}

	for (const [records, handedAt, relaunched] of [
		["relaunches it: the eval result says the handover came before that turn", FOLLOW_UP_START + 60_000, true],
		["control: an eval result that says no handover time settles by when it was written", undefined, false],
	] as const) {
		it(`a follow-up turn a cell started after it took the subagent's result through tool.wait, the cell's eval result written after that turn began: ${records}`, async () => {
			// If this regresses, the eval result, saved when the cell ends, settles the subagent at that later time: the
			// turn the same cell messaged it for after the handover reads as settled, and `--restore` never goes on with it.
			setSystemTime(new Date(FOLLOW_UP_START));
			const { main, mainFile, cwd } = openParent();
			appendAgentJobRecord(main, "FollowedUp", "owed");
			await writeFollowedUp(
				mainFile,
				cwd,
				// The cell's tool.wait took the first turn's result; the cell then messaged the subagent.
				() => appendAgentJobRecord(main, "FollowedUp", "delivered"),
				// The cell ended after the follow-up turn had begun; its eval result names the handover.
				() => {
					appendParentToolResult(main, "eval", {
						agentResults: [handedAt === undefined ? { id: "FollowedUp" } : { id: "FollowedUp", handedAt }],
					});
					main.appendMessage(assistant({ content: [{ type: "text", text: "Asked FollowedUp for the rest." }] }));
				},
			);

			const { outcome } = await restoreParent(main, mainFile);

			expect(outcome).toEqual({ turn: false, subagents: relaunched ? ["FollowedUp"] : [] });
		});
	}

	/**
	 * Subagent FollowedUp's transcript under `mainFile`: a first turn that finished at
	 * {@link FOLLOW_UP_START}, then, two minutes later, a turn its parent's message woke, which ended
	 * because its key could not be resolved. `parentRecords` runs a minute after the first turn, to
	 * write what the parent recorded between the two; `afterTurnBegan`, when given, a minute after
	 * the follow-up turn began.
	 */
	async function writeFollowedUp(
		mainFile: string,
		cwd: string,
		parentRecords: () => void,
		afterTurnBegan?: () => void,
	): Promise<void> {
		setSystemTime(new Date(FOLLOW_UP_START));
		const sub = await SessionManager.open(
			path.join(mainFile.slice(0, -6), "FollowedUp.jsonl"),
			undefined,
			undefined,
			{
				initialCwd: cwd,
				parentSession: mainFile,
				suppressBreadcrumb: true,
			},
		);
		sub.appendSessionInit({ systemPrompt: ["sub prompt"], task: "FollowedUp task", tools: ["read", "yield"] });
		sub.appendMessage({ role: "user", content: "FollowedUp task", timestamp: Date.now() });
		sub.appendMessage(assistant({ content: [{ type: "text", text: "first part done" }] }));
		setSystemTime(new Date(FOLLOW_UP_START + 60_000));
		parentRecords();
		// The message woke the subagent; that turn ended because its key could not be resolved.
		setSystemTime(new Date(FOLLOW_UP_START + 120_000));
		sub.appendCustomMessageEntry("irc:incoming", "Now do the rest.", true, {
			from: MAIN_AGENT_ID,
			message: "Now do the rest.",
		});
		sub.appendMessage(assistant({ stopReason: "error", errorMessage: KEY_ERROR, credentialUnavailable: true }));
		sub.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: new Date().toISOString(),
		});
		if (afterTurnBegan) {
			setSystemTime(new Date(FOLLOW_UP_START + 180_000));
			afterTurnBegan();
		}
		await sub.close();
		setSystemTime();
	}
});
