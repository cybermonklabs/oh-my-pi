import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import {
	createSession,
	holdPhysicalReads,
	lowUsageResponse,
	pauseThreshold,
	settlesWhileHeld,
} from "./helpers/compaction-ownership";
import { user } from "./session/resume-tail-fixture";

const overflow: MockResponse = {
	stopReason: "error",
	errorMessage: "context_length_exceeded: Your input exceeds the context window of this model.",
	content: [{ type: "thinking", thinking: "failed overflow turn" }],
};
const summary = "New summary from automatic compaction";

function useSoftCompaction(session: AgentSession) {
	cfgCompactionKeepRecentTokens.override(session.settings, 1);
	cfgCompactionMethodOrder.override(session.settings, ["soft"]);
	cfgCompactionThresholdTokens.override(session.settings, 40_000);
}

async function readJournal(file: string) {
	return Bun.JSONL.parse(await Bun.file(file).text()).filter(isRecord);
}

async function compactions(file: string) {
	return (await readJournal(file)).filter(entry => entry.type === "compaction").length - 1;
}

describe("automatic compaction admission", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["hook", "live"],
		["hook", "newer run"],
		["recall", "live"],
		["recall", "newer run"],
	] as const)(
		"settles overflow %s after a %s",
		async (held, action) => {
			using dir = TempDir.createSync("@pi-overflow-owner-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const finished = Promise.withResolvers<void>();
			const { session, manager, provider, close } = await createSession(
				dir,
				"main",
				api => {
					if (held !== "hook") return;
					api.on("session_before_compact", async event => {
						entered.resolve();
						await release.promise;
						finished.resolve();
						return {
							compaction: {
								summary,
								shortSummary: undefined,
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
				undefined,
				undefined,
				true,
			);
			useSoftCompaction(session);
			if (held === "recall") {
				cfgMemoryBackend.override(session.settings, "mnemopi");
				vi.spyOn(mnemopiBackend, "preCompactionContext").mockImplementation(async () => {
					entered.resolve();
					await release.promise;
					finished.resolve();
					return summary;
				});
				vi.spyOn(compaction, "compact").mockImplementation(
					async (prep, _model, _auth, _instructions, _signal, options) => ({
						summary: (await options?.loadExtraContext?.())?.join("\n") ?? "No recalled memory",
						firstKeptEntryId: prep.firstKeptEntryId,
						tokensBefore: prep.tokensBefore,
					}),
				);
			}
			await manager.loadHistory();
			provider.iterator = [overflow, lowUsageResponse][Symbol.iterator]();
			const reasons: string[] = [];
			const off = session.subscribe(event => {
				if (event.type === "auto_compaction_start") reasons.push(event.reason);
			});
			const check = pauseThreshold();
			const turn = session.agent.prompt(user("Original request forces recovery"));
			try {
				await untilAborted(AbortSignal.timeout(3000), check.started);
				await turn;
				check.proceed();
				await untilAborted(AbortSignal.timeout(3000), entered.promise);
				if (action === "newer run") await session.agent.prompt(user("A successor finishes successfully"));
				const settled = await settlesWhileHeld(check.finished);
				release.resolve();
				await Promise.all([check.finished, finished.promise]);
				await session.waitForIdle();
				await manager.flush();
				const file = manager.getSessionFile()!;
				expect({
					settled,
					reasons,
					entries: await compactions(file),
					published: (await Bun.file(file).text()).includes(summary),
				}).toEqual({
					settled: action === "newer run",
					reasons: ["overflow"],
					entries: action === "live" ? 1 : 0,
					published: action === "live",
				});
			} finally {
				check.proceed();
				release.resolve();
				await Promise.allSettled([turn, check.finished]);
				off();
				await close();
			}
		},
		15_000,
	);

	it.each(["cancel", "abort"] as const)(
		"preserves overflow resend policy while pre-admission history is held on %s",
		async action => {
			using dir = TempDir.createSync("@pi-overflow-history-");
			const { session, manager, provider, storage, close } = await createSession(
				dir,
				"main",
				api => {
					api.on("session_before_compact", event => ({
						compaction: {
							summary,
							shortSummary: undefined,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
				undefined,
				undefined,
				true,
			);
			useSoftCompaction(session);
			provider.iterator = [overflow, lowUsageResponse][Symbol.iterator]();
			const check = pauseThreshold();
			const turn = session.agent.prompt(user("Original request forces recovery"));
			const recovery = vi.spyOn(TurnRecovery.prototype, "runRecoveryCompactionWithRollback");
			const read = holdPhysicalReads(storage);
			const callers: string[] = [];
			let ending: Promise<unknown> | undefined;
			try {
				await untilAborted(AbortSignal.timeout(3000), check.started);
				await turn;
				expect(manager.isHistoryLoaded()).toBe(false);
				const load = manager.loadHistory.bind(manager);
				vi.spyOn(manager, "loadHistory").mockImplementation(() => {
					callers.push(new Error().stack ?? "");
					return load();
				});
				check.proceed();
				await untilAborted(AbortSignal.timeout(3000), read.first);
				expect(recovery.mock.calls.map(args => args[0])).toEqual(["overflow"]);
				expect(callers[0]).toContain("runRecoveryCompactionWithRollback");
				if (action === "abort") ending = session.abort();
				else session.abortCompaction();
				const checkReleased = await settlesWhileHeld(check.finished);
				const teardownReleased = await settlesWhileHeld(ending ?? session.waitForIdle());
				const file = manager.getSessionFile()!;
				const beforeRelease = await readJournal(file);
				read.fail(false);
				read.release();
				await Promise.all([check.finished, ending]);
				await session.waitForIdle();
				await manager.flush();
				const afterRelease = await readJournal(file);
				expect(provider.calls).toHaveLength(action === "abort" ? 1 : 2);
				if (action === "cancel") {
					expect(checkReleased).toBe(false);
					expect(teardownReleased).toBe(false);
					expect(await compactions(file)).toBe(1);
					return;
				}
				const failed = afterRelease.find(
					entry => isRecord(entry.message) && entry.message.errorMessage === overflow.errorMessage,
				);
				expect(failed?.id).toBeString();
				const recordsDrop = (entry: Record<string, unknown>) =>
					entry.customType === "retry-replaced-turn" &&
					isRecord(entry.data) &&
					entry.data.entryId === failed?.id &&
					entry.data.dropped === true;
				expect({
					checkReleased,
					teardownReleased,
					entries: await compactions(file),
					recorded: afterRelease.filter(recordsDrop).length,
				}).toEqual({
					checkReleased: true,
					teardownReleased: true,
					entries: 0,
					recorded: 1,
				});
				if (action === "abort") expect(beforeRelease.filter(recordsDrop)).toHaveLength(1);
			} finally {
				read.fail(false);
				read.release();
				check.proceed();
				await Promise.allSettled([turn, check.finished, ending]);
				await close();
			}
		},
		15_000,
	);

	it.each(["live", "cancel", "abort", "dispose", "dispose with idle pass settlement"] as const)(
		"settles an idle history read on %s",
		async action => {
			using dir = TempDir.createSync("@pi-idle-history-");
			const { session, manager, storage, close } = await createSession(dir, "main", api => {
				api.on("session_before_compact", event => ({
					compaction: {
						summary,
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			});
			useSoftCompaction(session);
			const read = holdPhysicalReads(storage);
			const file = manager.getSessionFile()!;
			const pass = session.runIdleCompaction();
			const disposing = action === "dispose" || action === "dispose with idle pass settlement";
			let ending: Promise<unknown> | undefined;
			try {
				await untilAborted(AbortSignal.timeout(3000), read.first);
				expect(manager.isHistoryLoaded()).toBe(false);
				if (action === "cancel") session.abortCompaction();
				if (action === "abort") ending = session.abort();
				if (disposing) ending = session.dispose();
				const settled = action === "dispose" ? undefined : await settlesWhileHeld(pass);
				const teardownSettled = await settlesWhileHeld(Promise.resolve(ending));
				read.fail(false);
				read.release();
				await Promise.all([pass, ending]);
				if (!disposing) await manager.flush();
				expect({ settled, teardownSettled, entries: await compactions(file) }).toEqual({
					settled: action === "dispose" ? undefined : action !== "live",
					teardownSettled: true,
					entries: action === "live" ? 1 : 0,
				});
			} finally {
				read.fail(false);
				read.release();
				await Promise.allSettled([pass, ending]);
				await close();
			}
		},
		15_000,
	);

	it.each(["live", "cancel", "abort", "dispose"] as const)(
		"settles an uncooperative credential lookup on %s",
		async action => {
			using dir = TempDir.createSync("@pi-compaction-credential-");
			const { session, manager, close } = await createSession(dir);
			useSoftCompaction(session);
			await manager.loadHistory();
			const entered = Promise.withResolvers<AbortSignal | undefined>();
			const release = Promise.withResolvers<string>();
			const getKey = ModelRegistry.prototype.getApiKey;
			vi.spyOn(ModelRegistry.prototype, "getApiKey").mockImplementation(function (this: ModelRegistry, ...args) {
				const caller = new Error().stack?.split("\n").find(frame => frame.includes("/coding-agent/src/"));
				if (!caller?.includes("session-maintenance.ts")) return getKey.apply(this, args);
				entered.resolve(args[2]?.signal);
				return release.promise;
			});
			const summarize = vi.spyOn(compaction, "compact").mockImplementation(async prep => ({
				summary,
				firstKeptEntryId: prep.firstKeptEntryId,
				tokensBefore: prep.tokensBefore,
			}));
			const file = manager.getSessionFile()!;
			const check = pauseThreshold();
			const turn = session.agent.prompt(user("Complete a high-usage turn"));
			let ending: Promise<unknown> | undefined;
			try {
				await untilAborted(AbortSignal.timeout(3000), check.started);
				await turn;
				check.proceed();
				const signal = await untilAborted(AbortSignal.timeout(3000), entered.promise);
				if (action === "cancel") session.abortCompaction();
				if (action === "abort") ending = session.abort();
				if (action === "dispose") ending = session.dispose();
				const settled = await settlesWhileHeld(Promise.all([check.finished, ending]));
				release.resolve("test-key");
				await Promise.all([check.finished, ending]);
				await session.waitForIdle();
				if (action !== "dispose") await manager.flush();
				expect({
					settled,
					aborted: signal?.aborted,
					calls: summarize.mock.calls.length,
					entries: await compactions(file),
				}).toEqual({
					settled: action !== "live",
					aborted: action !== "live",
					calls: action === "live" ? 1 : 0,
					entries: action === "live" ? 1 : 0,
				});
			} finally {
				check.proceed();
				release.resolve("test-key");
				await Promise.allSettled([turn, check.finished, ending]);
				await close();
			}
		},
		15_000,
	);
});
