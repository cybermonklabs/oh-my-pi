import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import {
	recordSessionActivation,
	SESSION_ACTIVATION_CUSTOM_TYPE,
	SESSION_EXIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as sessionLoaderModule from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { TASK_LAUNCH_DISCARDED_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { taskResult } from "../helpers/Ucodingagen10";

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return { ...createAssistantMessage("all done"), model: "claude-sonnet-4-5", ...fields };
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
const finished: Message[] = [{ role: "user", content: "work", timestamp: Date.now() }, assistant({})];

/** Writes subagent `id`'s transcript under the main session `mainFile`, with its spawn contract. */
async function writeSubagent(
	mainFile: string,
	cwd: string,
	id: string,
	messages: Message[],
	agent?: string,
	parentToolCallId?: string,
): Promise<string> {
	const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
	const manager = await SessionManager.open(file, undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({
		systemPrompt: ["sub prompt"],
		task: `${id} task`,
		tools: ["read", "yield"],
		agent,
		parentToolCallId,
	});
	for (const message of messages) manager.appendMessage(message);
	await manager.close();
	return file;
}

/** Bytes this process has read through read system calls so far (Linux `rchar`); undefined where none is reported. */
function bytesReadSoFar(): number | undefined {
	try {
		const match = /^rchar: (\d+)$/m.exec(fs.readFileSync("/proc/self/io", "utf8"));
		return match ? Number(match[1]) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Writes subagent `id`'s transcript of `turns` finished turns, each prompt `promptChars` long, ending as a run
 * that its session closed does: its answer, then a normal exit record.
 */
async function writeFinishedSubagent(
	mainFile: string,
	cwd: string,
	id: string,
	turns: number,
	promptChars: number,
): Promise<string> {
	const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
	const manager = await SessionManager.open(file, undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({ systemPrompt: ["sub prompt"], task: `${id} task`, tools: ["read", "yield"] });
	for (let turn = 0; turn < turns; turn++) {
		manager.appendMessage({ role: "user", content: `${turn} ${"x".repeat(promptChars)}`, timestamp: Date.now() });
		manager.appendMessage(assistant({}));
	}
	manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
		reason: "dispose",
		kind: "normal",
		recordedAt: new Date().toISOString(),
	});
	await manager.close();
	return file;
}

describe("restoreSession (omp --restore)", () => {
	const ids = ["Cut", "Done", "Killed", "Fresh", "Kid"];
	let root: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		await root?.dispose();
		root = undefined;
		authStorage?.close();
		authStorage = undefined;
		for (const id of ids) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function createRoot(sessionManager: SessionManager): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled test model");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		manager = new AsyncJobManager({});
		root = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: createMockModel({ handler: () => ({ content: ["done"] }) }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			ownedAsyncJobManager: manager,
		});
		return root;
	}

	async function recoverSubagents(): Promise<string[]> {
		if (!root) throw new Error("Expected a root agent session");
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue({
			index: 0,
			id: "Fresh",
			agent: "Fresh",
			agentSource: "user",
			task: "Fresh task",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		});
		const outcome = await restoreSession(root);
		const job = manager?.getJob("Fresh");
		if (!job) throw new Error("Expected restored subagent job");
		await job.promise;
		return outcome.subagents;
	}

	it("goes on with each subagent cut off mid-turn as a job its parent receives, not with finished or killed ones", async () => {
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-subagents-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		setSystemTime();
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff, "scout");
		await writeSubagent(mainFile, cwd, "Done", finished);
		const killed = await writeSubagent(mainFile, cwd, "Killed", cutOff);
		await Bun.write(getAgentTombstonePath(killed), "");
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);

		manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink(MAIN_AGENT_ID, jobId => {
			delivered.push(jobId);
		});
		const result = taskResult("Cut", "Cut", {
			agentSource: "user",
			task: "Cut task",
			output: "finished after the restart",
		});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(result);
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: active,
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
		await active.close();
	});

	it("does not restart an abandoned subagent after the parent ran a replacement in a later process", async () => {
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-stale-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Done", finished);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue({
			index: 0,
			id: "Fresh",
			agent: "Fresh",
			agentSource: "user",
			task: "Fresh task",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		});
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual(["Fresh"]);
		expect(followUp).toHaveBeenCalledTimes(1);
		await active.close();
	});

	it("tells each parent which of its spawning calls continue as restored children, so it does not spawn them again", async () => {
		setSystemTime(new Date("2026-10-12T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-continuing-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		setSystemTime(new Date("2026-10-12T00:01:00Z"));
		const cut = await writeSubagent(mainFile, cwd, "Cut", cutOff, undefined, "call_cut");
		await writeSubagent(cut, cwd, "Kid", cutOff, undefined, "call_kid");
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async ({ id }) => taskResult(id, id, { agentSource: "user", task: `${id} task` }));
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: restoreTurn,
		} as unknown as AgentSession;

		expect((await restoreSession(session)).subagents).toEqual(["Cut", "Kid"]);
		expect(restoreTurn).toHaveBeenCalledWith({ call_cut: ["Cut"] });
		await Promise.all([manager.getJob("Cut")!.promise, manager.getJob("Kid")!.promise]);
		const continuing = Object.fromEntries(followUp.mock.calls.map(([options]) => [options.id, options.continuing]));
		expect(continuing).toEqual({ Cut: { call_kid: ["Kid"] }, Kid: {} });
		await active.close();
	});

	it("recovers a revived subagent when another process exits before its turn is written", async () => {
		tempDir = TempDir.createSync("pi-restore-revival-crash-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const original = SessionManager.create(cwd, path.join(cwd, "sessions"));
		original.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		recordSessionActivation(original);
		await original.ensureOnDisk();
		const mainFile = original.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		setSystemTime(new Date("2026-10-09T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		await original.close();

		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		const first = await SessionManager.open(mainFile);
		recordSessionActivation(first);
		const result = taskResult("Cut", "Cut", { agentSource: "user", task: "Cut task", output: "done" });
		const pending = Promise.withResolvers<typeof result>();
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementationOnce(() => pending.promise)
			.mockResolvedValue(result);
		manager = new AsyncJobManager({});
		const firstRun = {
			sessionManager: first,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;
		try {
			expect((await restoreSession(firstRun)).subagents).toEqual(["Cut"]);
			expect(followUp).toHaveBeenCalledTimes(1);
			await manager.dispose({ timeoutMs: 0 });
			await first.close();

			setSystemTime(new Date("2026-10-23T00:00:00Z"));
			const second = await SessionManager.open(mainFile);
			try {
				recordSessionActivation(second);
				manager = new AsyncJobManager({});
				const secondRun = {
					sessionManager: second,
					asyncJobManager: manager,
					settings: Settings.isolated(),
					restoreInterruptedTurn: async () => false,
				} as unknown as AgentSession;
				expect((await restoreSession(secondRun)).subagents).toEqual(["Cut"]);
				const job = manager.getJob("Cut");
				if (!job) throw new Error("Expected restored subagent job");
				await job.promise;
				expect(followUp).toHaveBeenCalledTimes(2);
			} finally {
				await second.close();
			}
		} finally {
			pending.resolve(result);
			await first.close();
		}
	});

	it("restores a cut-off subagent from a session created with /new in this process", async () => {
		tempDir = TempDir.createSync("pi-restore-new-session-");
		const cwd = tempDir.path();
		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		expect(await active.newSession()).toBe(true);
		const newFile = current.getSessionFile();
		if (!newFile) throw new Error("Expected a persisted new session");

		setSystemTime(new Date(Date.now() + 60_000));
		await writeSubagent(newFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date(Date.now() + 60_000));
		recordSessionActivation(current);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("restores only work started after switching back to a previously abandoned session", async () => {
		tempDir = TempDir.createSync("pi-restore-switch-session-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const target = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(target);
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("Expected a persisted target session");
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		await writeSubagent(targetFile, cwd, "Cut", cutOff);
		await target.close();

		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		expect(await active.switchSession(targetFile)).toBe(true);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(targetFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		recordSessionActivation(current);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("does not guess which legacy subagents were running without a recorded process boundary", async () => {
		tempDir = TempDir.createSync("pi-restore-legacy-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		recordSessionActivation(main);
		await main.close();

		manager = new AsyncJobManager({});
		const session = {
			sessionManager: { getSessionFile: () => mainFile, getEntries: () => main.getEntries() },
			asyncJobManager: manager,
			restoreInterruptedTurn: async () => true,
		} as unknown as AgentSession;

		expect(await restoreSession(session)).toEqual({ turn: true, subagents: [] });
	});

	describe("on a session with many finished subagents", () => {
		const finishedCount = 24;
		const turns = 64;
		const promptChars = 16 * 1024;
		/** Per finished subagent, at most this much may be read, whatever the size of its transcript. */
		const perFinishedBound = 128 * 1024;

		/** Restores a session holding the subagent "Cut" (cut off mid-turn) and `finishedCount` finished ones. */
		async function restoreAndCount(
			cut: Message[],
		): Promise<{ read: number; finishedBytes: number; cutBytes: number }> {
			setSystemTime(new Date("2026-10-09T00:00:00Z"));
			tempDir = TempDir.createSync("pi-restore-bounded-");
			const cwd = tempDir.path();
			const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
			recordSessionActivation(main);
			setSystemTime();
			main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
			const mainFile = main.getSessionFile();
			if (!mainFile) throw new Error("Expected a persisted session file");
			const cutFile = await writeSubagent(mainFile, cwd, "Cut", cut);
			let finishedBytes = 0;
			for (let index = 0; index < finishedCount; index++) {
				const id = `Done${index}`;
				ids.push(id);
				const file = await writeFinishedSubagent(mainFile, cwd, id, turns, promptChars);
				finishedBytes += fs.statSync(file).size;
			}
			recordSessionActivation(main);
			await main.ensureOnDisk();
			await main.close();
			const active = await SessionManager.open(mainFile);
			manager = new AsyncJobManager({});
			manager.registerDeliverySink(MAIN_AGENT_ID, () => {});
			vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(
				taskResult("Cut", "Cut", { agentSource: "user", task: "Cut task", output: "done" }),
			);
			const session = {
				sessionManager: active,
				asyncJobManager: manager,
				settings: Settings.isolated(),
				restoreInterruptedTurn: async () => true,
			} as unknown as AgentSession;

			const before = bytesReadSoFar();
			const outcome = await restoreSession(session);
			const after = bytesReadSoFar();
			if (before === undefined || after === undefined) throw new Error("Expected /proc/self/io to report rchar");
			expect(outcome).toEqual({ turn: true, subagents: ["Cut"] });
			await manager.getJob("Cut")!.promise;
			await active.close();
			return { read: after - before, finishedBytes, cutBytes: fs.statSync(cutFile).size };
		}

		it.skipIf(bytesReadSoFar() === undefined)(
			"reads a bounded tail of each finished subagent's transcript, not the whole transcript",
			async () => {
				// If this regresses, `/restart` of a session with thousands of subagents parses every transcript
				// whole at once (gigabytes), and the restoring process can be killed for lack of memory.
				const { read, finishedBytes } = await restoreAndCount(cutOff);
				expect(finishedBytes).toBeGreaterThan(finishedCount * turns * promptChars);
				expect(read, `restore read ${read} bytes; finished transcripts hold ${finishedBytes}`).toBeLessThan(
					finishedCount * perFinishedBound,
				);
			},
			120_000,
		);

		it.skipIf(bytesReadSoFar() === undefined)(
			"counts the whole read of a large transcript a restore must parse (the byte count's control)",
			async () => {
				// The cut-off subagent's transcript is read whole. It holds twice what the finished ones may cost in
				// all, so the count reaches its size only if it holds that whole read.
				const cutChars = 2 * finishedCount * perFinishedBound;
				const bigCut: Message[] = [];
				for (let turn = 0; turn * promptChars < cutChars; turn++) {
					bigCut.push({ role: "user", content: `${turn} ${"x".repeat(promptChars)}`, timestamp: Date.now() });
					bigCut.push(assistant({}));
				}
				bigCut.push(...cutOff);
				const { read, cutBytes } = await restoreAndCount(bigCut);
				expect(cutBytes).toBeGreaterThan(cutChars);
				expect(read, `restore read ${read} bytes; the cut-off transcript holds ${cutBytes}`).toBeGreaterThanOrEqual(
					cutBytes,
				);
			},
			120_000,
		);
	});
});

describe("restoreSession over many subagent transcripts", () => {
	const T0 = Date.parse("2026-10-01T00:00:00Z");
	const at = (seconds: number) => T0 + seconds * 1000;
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	type Body = Record<string, unknown>;
	const message = (message: Body): Body => ({ type: "message", message });
	const prompt = (time: number): [number, Body] => [time, message({ role: "user", content: "work", timestamp: time })];
	const reply = (time: number, fields: Body): [number, Body] => [
		time,
		message({
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage,
			stopReason: "stop",
			timestamp: time,
			...fields,
		}),
	];
	const call = (time: number, name: string, id: string) =>
		reply(time, { content: [{ type: "toolCall", id, name, arguments: {} }], stopReason: "toolUse" });
	const toolResult = (time: number, name: string, id: string, details?: unknown): [number, Body] => [
		time,
		message({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: "ok" }],
			isError: false,
			details,
			timestamp: time,
		}),
	];
	const normalExit = (time: number): [number, Body] => [
		time,
		{
			type: "custom",
			customType: SESSION_EXIT_CUSTOM_TYPE,
			data: { reason: "dispose", kind: "normal", recordedAt: new Date(time).toISOString() },
		},
	];
	/** A turn cut off mid tool call: no result, no exit record. */
	const cutAt = (seconds: number) => [prompt(at(seconds)), call(at(seconds + 1), "read", `read_${seconds}`)];
	/** A parent that spawned its child with `task`, then went on as `tail` says. */
	const spawned = (tail: Array<[number, Body]>) => [
		prompt(at(10)),
		call(at(11), "task", "call_task"),
		toolResult(at(12), "task", "call_task"),
		...tail,
	];

	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;
	const written: string[] = [];

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const id of written.splice(0)) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	/**
	 * Writes the session's subagent `key` ("Parent/Child") as raw JSONL, its transcript begun at `spawnedAt`,
	 * with `init` in its `session_init`.
	 */
	function writeTranscript(
		mainFile: string,
		key: string,
		spawnedAt: number,
		records: Array<[number, Body]>,
		init: Body = {},
	): string {
		const agentId = key.split("/").at(-1)!;
		written.push(agentId);
		const file = path.join(mainFile.slice(0, -6), `${key}.jsonl`);
		writeRecords(file, `session-${agentId}`, agentId, [
			[
				spawnedAt,
				{
					type: "session_init",
					systemPrompt: ["sub prompt"],
					task: `${agentId} task`,
					tools: ["read", "yield"],
					...init,
				},
			],
			...records,
		]);
		return file;
	}

	/**
	 * Writes a transcript to `file`: a header whose id is `sessionId` and whose time is the first record's, then
	 * `records`, each a child of the one before and its id `${prefix}-${index}`.
	 */
	function writeRecords(file: string, sessionId: string, prefix: string, records: Array<[number, Body]>): void {
		const startedAt = new Date(records[0]![0]).toISOString();
		const lines = [
			JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: startedAt, cwd: tempDir!.path() }),
		];
		let parentId: string | null = null;
		for (const [index, [time, body]] of records.entries()) {
			const id = `${prefix}-${index}`;
			lines.push(JSON.stringify({ ...body, id, parentId, timestamp: new Date(time).toISOString() }));
			parentId = id;
		}
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${lines.join("\n")}\n`);
	}

	/**
	 * A session whose last run began at T0, with the subagents `write` puts under it and the records
	 * `main` appends, restored by a process started a day later. Returns the ids that go on.
	 */
	async function restoreWith(
		write: (mainFile: string) => void,
		main?: (session: SessionManager) => void,
	): Promise<string[]> {
		tempDir = TempDir.createSync("pi-restore-many-");
		const cwd = tempDir.path();
		setSystemTime(new Date(T0));
		const session = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(session);
		setSystemTime(new Date(at(1)));
		session.appendMessage({ role: "user", content: "fan out", timestamp: at(1) });
		main?.(session);
		const mainFile = session.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		write(mainFile);
		setSystemTime(new Date(T0 + 24 * 3600_000));
		recordSessionActivation(session);
		await session.ensureOnDisk();
		await session.close();
		setSystemTime();
		return (await restoreFile(mainFile)).revived;
	}

	/**
	 * Restores the session `mainFile` as a process started after its last run. Returns the ids that go on, how
	 * many entries its cold store held when it opened, and how many cold records the restore read back.
	 */
	async function restoreFile(mainFile: string): Promise<{ revived: string[]; coldEntries: number; parses: number }> {
		const active = await SessionManager.open(mainFile);
		const { coldEntries } = active.coldStoreStats();
		manager = new AsyncJobManager({});
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async ({ id }) =>
			taskResult(id, id, { agentSource: "user", task: `${id} task` }),
		);
		const parse = vi.spyOn(ColdEntryStore.prototype, "parse");
		try {
			const outcome = await restoreSession({
				sessionManager: active,
				asyncJobManager: manager,
				settings: Settings.isolated(),
				restoreInterruptedTurn: async () => false,
			} as unknown as AgentSession);
			return { revived: outcome.subagents, coldEntries, parses: parse.mock.calls.length };
		} finally {
			await active.close();
		}
	}

	/** Larger than any value a cold entry keeps in memory. */
	const BODY = "x".repeat(4096);

	/**
	 * Restores, as {@link restoreFile} does, a session whose last run began at T0 and whose `older` records lie
	 * before its compaction's cut, so its cold store keeps them, with the subagents `write` puts under it.
	 */
	function restoreCold(older: Array<[number, Body]>, write?: (mainFile: string) => void) {
		tempDir = TempDir.createSync("pi-restore-cold-");
		const mainFile = path.join(tempDir.path(), "sessions", "main.jsonl");
		const kept = older.length + 1;
		writeRecords(mainFile, crypto.randomUUID(), "main", [
			[T0, { type: "custom", customType: SESSION_ACTIVATION_CUSTOM_TYPE }],
			...older,
			prompt(at(30)),
			[
				at(31),
				{ type: "compaction", summary: "earlier work", firstKeptEntryId: `main-${kept}`, tokensBefore: 1000 },
			],
			[T0 + 24 * 3600_000, { type: "custom", customType: SESSION_ACTIVATION_CUSTOM_TYPE }],
		]);
		write?.(mainFile);
		return restoreFile(mainFile);
	}

	it("holds no earlier transcript's entries while it reads the next one", async () => {
		const loaded: WeakRef<object>[] = [];
		let mostHeld = 0;
		const load = sessionLoaderModule.loadSessionFile;
		const spy = vi.spyOn(sessionLoaderModule, "loadSessionFile");
		spy.mockImplementation(async (file, ...rest) => {
			// A spy keeps each call's result, and with it each transcript: drop what it kept.
			spy.mockClear();
			const transcript = file.includes(`${path.sep}Held`);
			if (transcript) {
				Bun.gc(true);
				mostHeld = Math.max(mostHeld, loaded.filter(ref => ref.deref() !== undefined).length);
			}
			const result = await load(file, ...rest);
			const last = result?.entries.at(-1);
			if (transcript && last) loaded.push(new WeakRef(last));
			return result;
		});
		const ids = ["Held0", "Held1", "Held2", "Held3", "Held4", "Held5"];
		const revived = await restoreWith(mainFile => {
			for (const [index, id] of ids.entries()) writeTranscript(mainFile, id, at(10), cutAt(20 + index * 10));
		});

		expect(revived).toEqual(ids);
		expect(loaded).toHaveLength(ids.length);
		// The one before may still sit in a register; the walk holds no more.
		expect(mostHeld).toBeLessThanOrEqual(1);
	});

	it("leaves a worker its parent stopped though its running call wrote after the stop, and goes on with one woken after it", async () => {
		const revived = await restoreWith(
			mainFile => {
				writeTranscript(mainFile, "Kept", at(10), cutAt(10));
				writeTranscript(mainFile, "Stopped", at(10), [
					prompt(at(10)),
					call(at(11), "read", "call_read"),
					toolResult(at(40), "read", "call_read"),
				]);
				writeTranscript(mainFile, "Woken", at(10), [
					...cutAt(10),
					toolResult(at(12), "read", "read_10"),
					prompt(at(40)),
					call(at(41), "read", "call_woken"),
				]);
			},
			session => {
				setSystemTime(new Date(at(30)));
				session.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "Stopped" });
				session.appendCustomEntry(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE, { agentId: "Woken" });
			},
		);

		expect(revived).toEqual(["Kept", "Woken"]);
	});

	it("leaves the children of a parent parked at its terminal yield, and goes on with those of one cut off there", async () => {
		const yielded = [
			call(at(13), "yield", "call_yield"),
			toolResult(at(14), "yield", "call_yield", { status: "success", data: {} }),
		];
		const revived = await restoreWith(mainFile => {
			writeTranscript(mainFile, "Parked", at(10), spawned([...yielded, normalExit(at(15))]));
			writeTranscript(mainFile, "Parked/ParkedKid", at(11), cutAt(20));
			writeTranscript(mainFile, "Waiting", at(10), spawned(yielded));
			writeTranscript(mainFile, "Waiting/WaitingKid", at(11), cutAt(20));
		});

		expect(revived).toEqual(["Waiting", "WaitingKid"]);
	});

	it("leaves the subagents under one that was killed or stopped", async () => {
		const revived = await restoreWith(mainFile => {
			const killed = writeTranscript(mainFile, "Killed", at(10), spawned([]));
			fs.writeFileSync(getAgentTombstonePath(killed), "");
			writeTranscript(mainFile, "Killed/Middle", at(11), [prompt(at(12)), call(at(13), "task", "call_middle")]);
			writeTranscript(mainFile, "Killed/Middle/Deep", at(13), cutAt(20));
			writeTranscript(
				mainFile,
				"Stopped",
				at(10),
				spawned([reply(at(30), { stopReason: "aborted", errorMessage: USER_INTERRUPT_LABEL })]),
			);
			writeTranscript(mainFile, "Stopped/StoppedKid", at(11), cutAt(20));
			writeTranscript(
				mainFile,
				"Finished",
				at(10),
				spawned([reply(at(30), { content: [{ type: "text", text: "done" }] }), normalExit(at(31))]),
			);
			writeTranscript(mainFile, "Finished/FinishedKid", at(11), cutAt(20));
		});

		expect(revived).toEqual(["FinishedKid"]);
	});

	it("leaves a subagent its parent spawned before a /clear", async () => {
		const revived = await restoreWith(mainFile => {
			writeTranscript(
				mainFile,
				"Cleared",
				at(10),
				spawned([
					[at(15), { type: "reset_boundary" }],
					prompt(at(16)),
					reply(at(17), { content: [{ type: "text", text: "done" }] }),
					normalExit(at(18)),
				]),
			);
			writeTranscript(mainFile, "Cleared/Before", at(11), cutAt(20));
			writeTranscript(mainFile, "Cleared/After", at(16), cutAt(20));
		});

		expect(revived).toEqual(["After"]);
	});

	it("leaves a subagent spawned on a branch its parent left, placed by the task call its session_init names", async () => {
		const taskCall = (id: string) =>
			assistant({ content: [{ type: "toolCall", id, name: "task", arguments: {} }], stopReason: "toolUse" });
		const revived = await restoreWith(
			mainFile => {
				writeTranscript(mainFile, "SLeft", at(10), cutAt(20), { parentToolCallId: "call_A" });
				writeTranscript(mainFile, "SKept", at(10), cutAt(20), { parentToolCallId: "call_B" });
				// No saved reply made its call, and no record names it: it began in the current conversation.
				writeTranscript(mainFile, "SUnsaved", at(10), cutAt(20), { parentToolCallId: "call_unsaved" });
				writeTranscript(mainFile, "SNoCall", at(10), cutAt(20));
			},
			session => {
				const fanOut = session.getLeafId()!;
				session.appendMessage(taskCall("call_A"));
				session.branch(fanOut);
				session.appendMessage(taskCall("call_B"));
			},
		);

		expect(revived).toEqual(["SKept", "SNoCall", "SUnsaved"]);
	});

	it("reads no older body of a long session with no subagent", async () => {
		const restored = await restoreCold([
			prompt(at(2)),
			reply(at(3), {
				content: [
					{ type: "text", text: BODY },
					{ type: "toolCall", id: "call_task", name: "task", arguments: {} },
				],
				stopReason: "toolUse",
			}),
			toolResult(at(4), "task", "call_task", { results: [{ id: "Finished", output: BODY }] }),
			call(at(5), "read", "call_read"),
			toolResult(at(6), "read", "call_read", { text: BODY }),
		]);

		expect(restored.coldEntries).toBeGreaterThan(0);
		expect(restored).toMatchObject({ revived: [], parses: 0 });
	});

	it("places a subagent by its spawn call without reading older bodies", async () => {
		const restored = await restoreCold(
			[
				prompt(at(2)),
				call(at(3), "read", "call_read"),
				toolResult(at(4), "read", "call_read", { text: BODY }),
				// The process died before the `task` call's result was written.
				reply(at(5), {
					content: [
						{ type: "text", text: BODY },
						{ type: "toolCall", id: "call_task", name: "task", arguments: {} },
					],
					stopReason: "toolUse",
				}),
			],
			mainFile => writeTranscript(mainFile, "Placed", at(6), cutAt(20), { parentToolCallId: "call_task" }),
		);

		expect(restored.coldEntries).toBeGreaterThan(0);
		expect(restored).toMatchObject({ revived: ["Placed"], parses: 0 });
	});
});
