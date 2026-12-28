/**
 * The readers a switch to another session (`/resume`) runs while the manager holds that session from its newest
 * compaction's cut on (`setSessionFile`'s partial read): each answers as a full read of the session does.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { runEvalWorkpool } from "@oh-my-pi/pi-coding-agent/eval/workpool-bridge";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	plainTurnAbortReason,
	SESSION_ACTIVATION_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { SpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { SPOTLIGHT_ENTRY } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { readDiscardedLaunch } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import * as structured from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { WorkPoolRegistry } from "@oh-my-pi/pi-coding-agent/task/workpool";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { TempDir } from "@oh-my-pi/pi-utils";
import { answer, toolCallAnswer } from "../helpers/anthropic-gateway";
import { assistant, KiB, MiB, openAgentSession, user } from "./resume-tail-fixture";

/** Text of about `bytes` bytes, distinct per `n`. */
function filler(n: number, bytes: number): string {
	const word = `pad${n} `;
	return word.repeat(Math.ceil(bytes / word.length)).slice(0, bytes);
}

/**
 * Appends to the session at `file` request and reply pairs of about 3.9 KB each until it holds 1.25 MiB, then a
 * compaction that keeps the last 100 KB: a switch to it reads it from that compaction's cut on. Returns the first
 * padding message, an entry before the cut.
 */
function padWithCompaction(manager: SessionManager, file: string): string {
	const stat = new FileSessionStorage();
	const size = () => stat.statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < 1.25 * MiB; n++) {
		const at = size();
		const message = n % 2 === 0 ? user(filler(n, 3800)) : assistant(filler(n, 3700), "anthropic");
		offsets.push({ id: manager.appendMessage(message), at });
	}
	const kept = offsets.findLast(entry => entry.at <= size() - 100 * KiB) ?? offsets[0]!;
	manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	return offsets[0]!.id;
}

/** What {@link longSession} wrote. */
interface LongSession {
	file: string;
	/** The first padding message: an entry before the newest compaction's cut. */
	beforeCut: string;
}

/**
 * A session at a new file under `dir`, written through `SessionManager` on file storage: the entries `before`
 * appends, the padding and compaction of {@link padWithCompaction}, then the entries `after` appends at the leaf.
 */
async function longSession(
	dir: string,
	before: (manager: SessionManager) => void = () => {},
	after: (manager: SessionManager) => void = () => {},
): Promise<LongSession> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	before(manager);
	const beforeCut = padWithCompaction(manager, file);
	after(manager);
	await manager.close();
	return { file, beforeCut };
}

/** A manager on a short session of its own, switched to `file` as `/resume` switches it. */
async function switchedTo(dir: string, file: string): Promise<SessionManager> {
	const live = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	live.appendMessage(user("the session before the switch"));
	await live.ensureOnDisk();
	await live.setSessionFile(file);
	expect(live.isHistoryLoaded()).toBe(false);
	return live;
}

afterEach(() => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

describe("a session a switch read from its newest compaction's cut on", () => {
	it("fences the children of an entry after the cut too, and lists them once the history is read", async () => {
		using dir = TempDir.createSync("@omp-switch-children-");
		const ids: Record<string, string> = {};
		const long = await longSession(dir.path(), undefined, manager => {
			ids.request = manager.appendMessage(user("a request after the cut"));
			ids.first = manager.appendMessage(assistant("first reply", "anthropic"));
			manager.branch(ids.request);
			ids.second = manager.appendMessage(assistant("second reply", "anthropic"));
		});
		const live = await switchedTo(dir.path(), long.file);
		try {
			// A stored child may name a parent first stored after it, so no entry's children are complete before the read.
			expect(() => live.getChildren(ids.request!)).toThrow(SessionHistoryNotLoadedError);
			expect(() => live.getChildren(long.beforeCut)).toThrow(SessionHistoryNotLoadedError);
			await live.loadHistory();
			expect(live.getChildren(ids.request!).map(entry => entry.id)).toEqual([ids.first, ids.second]);
			expect(live.getChildren(ids.second!)).toEqual([]);
		} finally {
			await live.close();
		}
	}, 60_000);

	it("switches an agent session to it when its branch ran eval, recording the eval snapshot under its leaf", async () => {
		using dir = TempDir.createSync("@omp-switch-eval-");
		const call = "call-eval-after-cut";
		const evalCall: AssistantMessage = {
			...assistant("", "anthropic"),
			content: [{ type: "toolCall", id: call, name: "eval", arguments: { language: "js", code: "1 + 1" } }],
			stopReason: "toolUse",
		};
		const evalResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call,
			toolName: "eval",
			content: [{ type: "text", text: "2" }],
			isError: false,
			timestamp: Date.now(),
		};
		let leafId = "";
		const long = await longSession(dir.path(), undefined, manager => {
			manager.appendMessage(user("compute one plus one"));
			manager.appendMessage(evalCall);
			manager.appendMessage(evalResult);
			leafId = manager.appendMessage(assistant("It is 2.", "anthropic"));
		});
		const short = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		short.appendMessage(user("the session before the switch"));
		await short.ensureOnDisk();
		const shortFile = short.getSessionFile()!;
		await short.close();
		const opened = await openAgentSession(shortFile, dir.path(), new FileSessionStorage());
		try {
			expect(await opened.session.switchSession(long.file)).toBe(true);
			const manager = opened.session.sessionManager;
			// The switch records the session's activation after the snapshot.
			const activation = manager.getLeafEntry();
			expect(activation).toMatchObject({ type: "custom", customType: SESSION_ACTIVATION_CUSTOM_TYPE });
			const snapshot = manager.getEntry(activation?.parentId ?? "");
			expect(snapshot).toMatchObject({
				type: "custom_message",
				customType: EVAL_STATE_CONTEXT_TYPE,
				parentId: leafId,
			});
			expect(opened.session.messages.at(-1)).toMatchObject({ role: "custom", customType: EVAL_STATE_CONTEXT_TYPE });
			// The snapshot's slot is read among the leaf's children, which the switch reads the history for.
			expect(manager.isHistoryLoaded()).toBe(true);
		} finally {
			await opened.close();
		}
	}, 120_000);

	it("rehydrates the vibe worker its journal records before the cut", async () => {
		using dir = TempDir.createSync("@omp-switch-vibe-");
		const workerId = "VibeBeforeCut";
		const long = await longSession(dir.path(), manager => {
			const base = {
				version: VIBE_LIFECYCLE_VERSION,
				id: workerId,
				ownerId: MAIN_AGENT_ID,
				parentSessionId: manager.getSessionId(),
			};
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
				...base,
				action: "spawn",
				cli: "good",
				agent: "task",
				childSessionFile: `${workerId}.jsonl`,
				createdAt: 1,
			});
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base, action: "turn-settled", turn: 1 });
		});
		const childFile = path.join(long.file.slice(0, -".jsonl".length), `${workerId}.jsonl`);
		await fs.mkdir(path.dirname(childFile), { recursive: true });
		const timestamp = "2026-11-02T00:00:00.000Z";
		await Bun.write(
			childFile,
			[
				{ type: "session", version: 3, id: workerId, timestamp, cwd: dir.path() },
				{ type: "session_init", id: "i1", parentId: null, timestamp, systemPrompt: "", task: "work", tools: [] },
				{
					type: "message",
					id: "u1",
					parentId: "i1",
					timestamp,
					message: { role: "user", content: "work", timestamp: 1 },
				},
			]
				.map(record => JSON.stringify(record))
				.join("\n")
				.concat("\n"),
		);
		const live = await switchedTo(dir.path(), long.file);
		try {
			const restored = await VibeSessionRegistry.global().rehydrate({
				getAgentId: () => MAIN_AGENT_ID,
				getSessionId: () => live.getSessionId(),
				getSessionFile: () => live.getSessionFile() ?? null,
				sessionManager: live,
				settings: Settings.isolated(),
			});
			expect(restored).toBe(1);
			expect(AgentRegistry.global().get(workerId)).toMatchObject({ status: "parked", sessionFile: childFile });
		} finally {
			await live.close();
		}
	}, 60_000);

	it("gives a new vibe worker another id than the one its journal records before the cut", async () => {
		using dir = TempDir.createSync("@omp-switch-vibe-spawn-");
		const long = await longSession(dir.path(), manager => {
			manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
				version: VIBE_LIFECYCLE_VERSION,
				id: "Reviewer",
				ownerId: MAIN_AGENT_ID,
				parentSessionId: manager.getSessionId(),
				action: "spawn",
				cli: "good",
				agent: "task",
				childSessionFile: "Reviewer.jsonl",
				createdAt: 1,
			});
		});
		const live = await switchedTo(dir.path(), long.file);
		const spawned = Promise.withResolvers<string>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			spawned.resolve(options.id);
			return {
				index: 0,
				id: options.id,
				agent: options.agent.name,
				agentSource: "bundled",
				task: options.task,
				exitCode: 0,
				output: "done",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
			} as SingleResult;
		});
		const jobs = new AsyncJobManager({ retentionMs: 0 });
		const parent = {
			cwd: dir.path(),
			settings: Settings.isolated(),
			asyncJobManager: jobs,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => live.getSessionId(),
			getSessionFile: () => live.getSessionFile() ?? null,
			getArtifactsDir: () => long.file.slice(0, -".jsonl".length),
			taskDepth: 0,
			enableLsp: false,
			sessionManager: live,
		} as unknown as ToolSession;
		try {
			await VibeSessionRegistry.global().spawn(parent, { cli: "good", name: "Reviewer", prompt: "work" });
			expect(await spawned.promise).toBe("Reviewer-2");
		} finally {
			await jobs.dispose();
			await live.close();
		}
	}, 60_000);

	for (const transition of ["switch", "reload", "leave"] as const) {
		const what =
			transition === "switch"
				? "the switch to another long session stopped records in the pool's own transcript, not in it"
				: transition === "reload"
					? "a stop after its own session grew long and reloaded records in it, its spawn records before the cut"
					: "a stop after its own session grew long and was left records in it, its spawn records before the cut";
		it(`records the workers of a pool ${what}`, async () => {
			using dir = TempDir.createSync("@omp-switch-pool-");
			const live = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			live.appendMessage(user("run the pool"));
			await live.ensureOnDisk();
			const ownFile = live.getSessionFile()!;
			const scout: AgentDefinition = {
				name: "scout",
				description: "Test scout",
				systemPrompt: "Inspect things.",
				source: "bundled",
			};
			vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [scout], projectAgentsDir: null });
			const started = Promise.withResolvers<void>();
			vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
				started.resolve();
				const stopped = Promise.withResolvers<void>();
				request.signal?.addEventListener("abort", () => stopped.reject(new Error("aborted")), { once: true });
				await stopped.promise;
				throw new Error("unreachable");
			});
			const jobs = new AsyncJobManager({ retentionMs: 0 });
			const session = {
				cwd: dir.path(),
				hasUI: false,
				settings: Settings.isolated({ "task.maxConcurrency": 2, "task.isolation.enabled": false }),
				asyncJobManager: jobs,
				getAgentId: () => MAIN_AGENT_ID,
				getSessionFile: () => live.getSessionFile() ?? null,
				getSessionSpawns: () => "*",
				getArtifactsDir: () => null,
				sessionManager: live,
			} as unknown as ToolSession;
			try {
				await runEvalWorkpool({ op: "create", name: "stopped", agent: "scout" }, { session });
				await runEvalWorkpool({ op: "push", name: "stopped", items: ["one"] }, { session });
				await started.promise;
				const worker = WorkPoolRegistry.global().get(MAIN_AGENT_ID, "stopped")!.agents[0]!.id;
				if (transition === "switch") {
					await live.setSessionFile((await longSession(dir.path())).file);
					expect(live.isHistoryLoaded()).toBe(false);
				} else if (transition === "reload") {
					padWithCompaction(live, ownFile);
					await live.flush();
					await live.setSessionFile(ownFile);
					expect(live.isHistoryLoaded()).toBe(false);
				} else {
					padWithCompaction(live, ownFile);
					await live.flush();
					const other = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
						suppressBreadcrumb: true,
					});
					other.appendMessage(user("another short session"));
					await other.ensureOnDisk();
					const otherFile = other.getSessionFile()!;
					await other.close();
					await live.setSessionFile(otherFile);
				}
				jobs.cancel("stopped", { ownerId: MAIN_AGENT_ID }, plainTurnAbortReason("stop"));
				// A stop that leaves the batch running never settles the pool's job.
				await jobs.getJob("stopped")!.promise.catch(() => {});
				await live.flush();

				const discarded = (entries: readonly SessionEntry[]) =>
					entries.flatMap(entry => {
						const id = readDiscardedLaunch(entry);
						return id ? [id] : [];
					});
				await live.loadHistory();
				const inLive = discarded(live.getEntries());
				await live.close();
				const own = await SessionManager.open(ownFile, undefined, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				await own.loadHistory();
				const inOwn = discarded(own.getEntries());
				await own.close();
				expect({ inLive, inOwn }).toEqual({ inLive: transition === "reload" ? [worker] : [], inOwn: [worker] });
			} finally {
				await jobs.dispose();
			}
		}, 60_000);
	}

	it("records a stopped pool's workers in its live long session from a spawn record after the cut, reading no history", async () => {
		using dir = TempDir.createSync("@omp-switch-pool-live-");
		const live = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		live.appendMessage(user("run the pool"));
		await live.ensureOnDisk();
		const ownFile = live.getSessionFile()!;
		const scout: AgentDefinition = {
			name: "scout",
			description: "Test scout",
			systemPrompt: "Inspect things.",
			source: "bundled",
		};
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [scout], projectAgentsDir: null });
		const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const toStart = [...started];
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			toStart.shift()?.resolve();
			const stopped = Promise.withResolvers<void>();
			request.signal?.addEventListener("abort", () => stopped.reject(new Error("aborted")), { once: true });
			await stopped.promise;
			throw new Error("unreachable");
		});
		const jobs = new AsyncJobManager({ retentionMs: 0 });
		const session = {
			cwd: dir.path(),
			hasUI: false,
			settings: Settings.isolated({ "task.maxConcurrency": 2, "task.isolation.enabled": false }),
			asyncJobManager: jobs,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionFile: () => live.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => null,
			sessionManager: live,
		} as unknown as ToolSession;
		try {
			await runEvalWorkpool({ op: "create", name: "stopped", agent: "scout" }, { session });
			await runEvalWorkpool({ op: "push", name: "stopped", items: ["one"] }, { session });
			await started[0]!.promise;
			// The first worker's spawn record goes before the newest compaction's cut, the second worker's after it.
			padWithCompaction(live, ownFile);
			await live.flush();
			await live.setSessionFile(ownFile);
			expect(live.isHistoryLoaded()).toBe(false);
			await runEvalWorkpool({ op: "push", name: "stopped", items: ["two"] }, { session });
			await started[1]!.promise;
			const workers = WorkPoolRegistry.global()
				.get(MAIN_AGENT_ID, "stopped")!
				.agents.map(agent => agent.id);
			expect(workers.length).toBe(2);

			const historyLoads = SessionManager.transcriptLoads.history;
			jobs.cancel("stopped", { ownerId: MAIN_AGENT_ID }, plainTurnAbortReason("stop"));
			await jobs.getJob("stopped")!.promise.catch(() => {});
			await live.flush();
			expect(SessionManager.transcriptLoads.history - historyLoads).toBe(0);
			expect(live.isHistoryLoaded()).toBe(false);

			await live.loadHistory();
			const discarded = live.getEntries().flatMap(entry => {
				const id = readDiscardedLaunch(entry);
				return id ? [id] : [];
			});
			expect(discarded.sort()).toEqual([...workers].sort());
		} finally {
			await jobs.dispose();
			await live.close();
		}
	}, 60_000);

	it("writes a discard into a left long session holding a spawn record after its cut, reading no history", async () => {
		using dir = TempDir.createSync("@omp-switch-pool-holding-");
		let sessionId = "";
		let oldSpawn = "";
		let newSpawn = "";
		const long = await longSession(
			dir.path(),
			manager => {
				sessionId = manager.getSessionId();
				oldSpawn = manager.appendCustomEntry("eval-agent-job", { state: "owed", agentId: "OldWorker" });
			},
			manager => {
				newSpawn = manager.appendCustomEntry("eval-agent-job", { state: "owed", agentId: "NewWorker" });
			},
		);
		const historyLoads = SessionManager.transcriptLoads.history;
		const outcome = await SessionManager.appendCustomEntriesToFile(
			sessionId,
			long.file,
			[{ customType: "task-launch-discarded", data: { agentId: "NewWorker" } }],
			new FileSessionStorage(),
			{ holding: [oldSpawn, newSpawn] },
		);
		expect(outcome).toBe("appended");
		expect(SessionManager.transcriptLoads.history - historyLoads).toBe(0);
		const reopened = await SessionManager.open(long.file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(reopened.getLoadedBranch().at(-1)).toMatchObject({
				type: "custom",
				customType: "task-launch-discarded",
				data: { agentId: "NewWorker" },
			});
		} finally {
			await reopened.close();
		}
	}, 60_000);

	for (const [what, stored, entries] of [
		["the same shares", { holdout: 0, scoreFree: 0 }, 1],
		["other shares", { holdout: 0.5, scoreFree: 0 }, 2],
	] as const) {
		it(`journals the spotlight session entry after the switch when its entry before the cut has ${what}`, async () => {
			using dir = TempDir.createSync("@omp-switch-spotlight-");
			const long = await longSession(dir.path(), manager => {
				manager.appendCustomEntry(SPOTLIGHT_ENTRY.session, { ...stored, tools: ["*"] });
			});
			const live = await switchedTo(dir.path(), long.file);
			try {
				const client = new SpotlightClient({ url: "http://127.0.0.1:9/", model: "spotlight", timeoutMs: 1000 });
				const experiment = new SpotlightExperiment(client, "low", live, { holdout: 0, scoreFree: 0 });
				await experiment.onSessionChange();
				const journaled = live
					.getEntries()
					.filter(entry => entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.session);
				expect(journaled.length).toBe(entries);
				expect(journaled.at(-1)).toMatchObject({ data: entries === 1 ? stored : { holdout: 0, scoreFree: 0 } });
			} finally {
				await live.close();
			}
		}, 60_000);
	}

	it("journals the spotlight session entry or skips it, with no rejection, when the same session reloads meanwhile", async () => {
		using dir = TempDir.createSync("@omp-switch-spotlight-reload-");
		const long = await longSession(dir.path(), manager => {
			manager.appendCustomEntry(SPOTLIGHT_ENTRY.session, { holdout: 0.5, scoreFree: 0, tools: ["*"] });
		});
		const live = await switchedTo(dir.path(), long.file);
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			const client = new SpotlightClient({ url: "http://127.0.0.1:9/", model: "spotlight", timeoutMs: 1000 });
			const experiment = new SpotlightExperiment(client, "low", live, { holdout: 0, scoreFree: 0 });
			const change = experiment.onSessionChange();
			// The same session reloads while the first read of its older entries is pending: that read splices nothing.
			await live.setSessionFile(long.file);
			expect(live.isHistoryLoaded()).toBe(false);
			await change;
			const settled = Promise.withResolvers<void>();
			setImmediate(settled.resolve);
			await settled.promise;
			expect(rejections).toEqual([]);
			await live.loadHistory();
			const journaled = live
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.session);
			expect(journaled.length).toBeLessThanOrEqual(2);
		} finally {
			process.off("unhandledRejection", onRejection);
			await live.close();
		}
	}, 60_000);
});

describe("a turn of a session resumed from its newest compaction's cut on", () => {
	it("rewinds to the checkpoint's own result entry when the turn calls checkpoint, then rewind", async () => {
		using dir = TempDir.createSync("@omp-resume-checkpoint-");
		const long = await longSession(dir.path());
		const opened = await openAgentSession(
			long.file,
			dir.path(),
			new FileSessionStorage(),
			{
				toolNames: ["checkpoint", "rewind"],
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"checkpoint.enabled": true,
				}),
			},
			// A checkpoint left pending ends every turn in a rewind reminder, so the second reply rewinds.
			turn =>
				turn === 1
					? toolCallAnswer(turn, "checkpoint", { goal: "explore" })
					: turn === 2
						? toolCallAnswer(turn, "rewind", { report: "the findings" })
						: answer(turn),
		);
		try {
			expect(opened.path).toBe("partial");
			await opened.session.prompt("explore behind a checkpoint");
			await opened.session.waitForIdle();
			expect(opened.session.getLastCompletedRewind()?.report).toBe("the findings");
			const branch = opened.manager.getLoadedBranch();
			const checkpoint = branch.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "checkpoint",
			);
			const summary = branch.findLast(entry => entry.type === "branch_summary");
			expect(checkpoint).toBeDefined();
			expect(summary?.parentId).toBe(checkpoint!.id);
		} finally {
			await opened.close();
		}
	}, 60_000);
});
