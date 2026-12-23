/**
 * Contract: `/schedule` resolves its time argument, and the session's scheduler sends each prompt as a
 * user turn once due (behind a running turn), keeps it across a reopen of the session file, also one read
 * from its newest compaction on or switched into, and never sends a cancelled one. `core.scheduled-prompts`
 * answers the newest snapshot a scan of the whole file finds.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { scheduler as eventLoop } from "node:timers/promises";
import type { UsageLimit } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	BUSY_RETRY_MS,
	PromptScheduler,
	RESET_GRACE_MS,
	SCHEDULED_PROMPTS_CUSTOM_TYPE,
	type ScheduledPrompt,
	type ScheduledPromptDelivery,
	type ScheduledPromptsEntryData,
	resolveRateLimitResetAt,
	resolveScheduleWhen,
	scheduledPromptsReducer,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";
import { compareRecordReads, newestScheduledPrompts, readFromRecord } from "./session/reducer-readers";
import {
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	REOPEN_IDS,
	registerFoldedCards,
	withoutResumeRecords,
} from "./session/resume-tail-fixture";

afterEach(disposeTestSessions);

const MIN = 60_000;
const HOUR = 60 * MIN;
const noReset = async (): Promise<number | undefined> => undefined;

describe("resolveScheduleWhen", () => {
	const now = new Date(2026, 10, 30, 23, 50, 0, 0).getTime();

	it.each([
		{ when: "2h30m", dueAt: now + 2 * HOUR + 30 * MIN },
		{ when: "45m", dueAt: now + 45 * MIN },
		{ when: "1d2h", dueAt: now + 26 * HOUR },
		{ when: "23:55", dueAt: new Date(2026, 10, 30, 23, 55).getTime() },
		// Past today's time: the next occurrence is after midnight.
		{ when: "00:10", dueAt: new Date(2026, 11, 1, 0, 10).getTime() },
		{ when: "23:50", dueAt: new Date(2026, 11, 1, 23, 50).getTime() },
		{ when: "7:30am", dueAt: new Date(2026, 11, 1, 7, 30).getTime() },
		{ when: "12am", dueAt: new Date(2026, 11, 1, 0, 0).getTime() },
	])("$when resolves to its due time", async ({ when, dueAt }) => {
		expect(await resolveScheduleWhen(when, now, noReset)).toEqual({ dueAt });
	});

	it.each(["0m", "25:00", "13pm", "5", "soon"])("rejects %s", async when => {
		expect(await resolveScheduleWhen(when, now, noReset)).toMatchObject({ kind: "invalid" });
	});

	it("reset waits for the known reset time, plus a grace period", async () => {
		const resetAt = now + 3 * HOUR;
		expect(await resolveScheduleWhen("reset", now, async () => resetAt)).toEqual({
			dueAt: resetAt + RESET_GRACE_MS,
		});
		expect(await resolveScheduleWhen("limit", now, async () => resetAt)).toEqual({
			dueAt: resetAt + RESET_GRACE_MS,
		});
	});

	it("reset is refused when omp does not know the reset time", async () => {
		expect(await resolveScheduleWhen("reset", now, noReset)).toMatchObject({ kind: "unknown-reset" });
		// A reset already behind us is no answer either.
		expect(await resolveScheduleWhen("reset", now, async () => now - MIN)).toMatchObject({
			kind: "unknown-reset",
		});
	});
});

describe("resolveRateLimitResetAt", () => {
	const nowMs = 1_000_000_000;
	const limit = (windowId: string, usedFraction: number, resetsAt: number): UsageLimit => ({
		id: windowId,
		label: windowId,
		scope: { provider: "anthropic", windowId },
		window: { id: windowId, label: windowId, resetsAt },
		amount: { usedFraction, unit: "percent" },
	});

	it("waits for the latest of the exhausted windows and known blocks", () => {
		expect(
			resolveRateLimitResetAt({
				nowMs,
				blockedUntil: [nowMs + 2 * HOUR, undefined],
				limits: [limit("5h", 1, nowMs + HOUR), limit("7d", 1, nowMs + 50 * HOUR), limit("1h", 0.2, nowMs + MIN)],
			}),
		).toBe(nowMs + 50 * HOUR);
	});

	it("with nothing exhausted, is the soonest window reset", () => {
		expect(
			resolveRateLimitResetAt({
				nowMs,
				blockedUntil: [],
				limits: [limit("7d", 0.6, nowMs + 50 * HOUR), limit("5h", 0.4, nowMs + 2 * HOUR)],
			}),
		).toBe(nowMs + 2 * HOUR);
	});

	it("is unknown without blocks or future window resets", () => {
		expect(
			resolveRateLimitResetAt({ nowMs, blockedUntil: [nowMs - MIN], limits: [limit("5h", 1, nowMs - MIN)] }),
		).toBeUndefined();
	});
});

/** Scheduler over an empty session and a clock that moves only through `advance`. */
function fakeScheduler(deliver: (prompt: ScheduledPrompt) => ScheduledPromptDelivery) {
	let now = 0;
	const timers = new Set<{ at: number; fire: () => void }>();
	const snapshots: ScheduledPromptsEntryData[] = [];
	const delivered: string[] = [];
	const scheduler = new PromptScheduler({
		stored: () => ({ nextId: 1, prompts: [] }),
		persist: data => {
			snapshots.push(data);
		},
		deliver: async prompt => {
			const outcome = deliver(prompt);
			if (outcome === "done") delivered.push(prompt.text);
			return outcome;
		},
		clock: {
			now: () => now,
			setTimer: (fire, delayMs) => {
				const timer = { at: now + delayMs, fire };
				timers.add(timer);
				return () => timers.delete(timer);
			},
		},
	});
	const advance = async (ms: number): Promise<void> => {
		now += ms;
		for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
			if (timer.at > now || !timers.delete(timer)) continue;
			timer.fire();
			for (let i = 0; i < 10; i++) await eventLoop.yield();
		}
	};
	return { scheduler, delivered, advance, persisted: () => snapshots.at(-1) };
}

describe("PromptScheduler", () => {
	it("sends each prompt once due, soonest first, and only once started", async () => {
		const { scheduler, delivered, advance, persisted } = fakeScheduler(() => "done");
		scheduler.add("later", 10 * MIN);
		scheduler.add("sooner", 5 * MIN);
		await advance(20 * MIN);
		expect(delivered).toEqual([]);

		scheduler.start();
		await advance(0);
		expect(delivered).toEqual(["sooner", "later"]);
		expect(scheduler.prompts).toEqual([]);
		expect(persisted()?.prompts).toEqual([]);
	});

	it("waits for its due time", async () => {
		const { scheduler, delivered, advance } = fakeScheduler(() => "done");
		scheduler.start();
		scheduler.add("hello", 5 * MIN);
		await advance(5 * MIN - 1);
		expect(delivered).toEqual([]);
		await advance(1);
		expect(delivered).toEqual(["hello"]);
	});

	it("keeps a due prompt while the session is busy and offers it again", async () => {
		let busy = true;
		const { scheduler, delivered, advance } = fakeScheduler(() => (busy ? "busy" : "done"));
		scheduler.start();
		scheduler.add("hello", MIN);
		await advance(MIN);
		expect(delivered).toEqual([]);
		expect(scheduler.prompts.map(prompt => prompt.text)).toEqual(["hello"]);
		busy = false;
		await advance(BUSY_RETRY_MS);
		expect(delivered).toEqual(["hello"]);
	});

	it("never sends a cancelled prompt", async () => {
		const { scheduler, delivered, advance, persisted } = fakeScheduler(() => "done");
		scheduler.start();
		const cancelled = scheduler.add("cancel me", MIN);
		scheduler.add("keep me", 2 * MIN);
		expect(scheduler.cancel(cancelled.id)).toBe(true);
		expect(scheduler.cancel(cancelled.id)).toBe(false);
		expect(persisted()?.prompts.map(prompt => prompt.text)).toEqual(["keep me"]);
		await advance(2 * MIN);
		expect(delivered).toEqual(["keep me"]);
	});
});

describe("AgentSession scheduled prompts", () => {
	it("survive reopening the session file, and ids keep counting", async () => {
		const first = createTestSession({ sessionManager: "persisted" });
		const dueAt = Date.now() + HOUR;
		first.session.scheduledPrompts.add("one", dueAt);
		first.session.scheduledPrompts.add("two", dueAt + MIN);
		expect(first.session.scheduledPrompts.cancel(1)).toBe(true);
		await first.sessionManager.flush();
		const file = first.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");

		const reopened = await SessionManager.open(file);
		const second = createTestSession({ sessionManager: reopened });
		expect(second.session.scheduledPrompts.prompts.map(({ id, text, dueAt }) => ({ id, text, dueAt }))).toEqual([
			{ id: 2, text: "two", dueAt: dueAt + MIN },
		]);
		expect(second.session.scheduledPrompts.add("three", dueAt).id).toBe(3);
	});

	it("queues a due prompt behind the running turn as the user's next turn", async () => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const held = async (): Promise<MockResponse> => {
			reached.resolve();
			await gate.promise;
			return { content: ["first answer"] };
		};
		const { session } = createTestSession({ responses: [held, { content: ["second answer"] }] });
		const running = session.prompt("first");
		await reached.promise;

		session.scheduledPrompts.add("scheduled hello", Date.now() - 1);
		session.scheduledPrompts.start();
		while (session.scheduledPrompts.prompts.length > 0) await eventLoop.yield();
		expect(session.getQueuedMessages().followUp).toEqual(["scheduled hello"]);

		gate.resolve();
		await running;
		while (session.isStreaming) await eventLoop.yield();
		const turns = session.messages
			.filter(message => message.role === "user" || message.role === "assistant")
			.map(message => {
				const content = message.content;
				return typeof content === "string"
					? content
					: content.map(part => ("text" in part ? part.text : "")).join("");
			});
		expect(turns).toEqual(["first", "first answer", "scheduled hello", "second answer"]);
	});
});

const NOW = 1_800_000_000_000;

function scheduled(id: number, text: string): ScheduledPrompt {
	return { id, text, dueAt: NOW + id * HOUR, createdAt: NOW };
}

/** Appends a snapshot as the scheduler persists one; returns its data. */
function snapshot(session: SessionManager, nextId: number, ...prompts: ScheduledPrompt[]): ScheduledPromptsEntryData {
	const data = { nextId, prompts };
	session.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, data);
	return data;
}

function ask(session: SessionManager, text: string): string {
	return session.appendMessage({ role: "user", content: text, timestamp: NOW });
}

interface CompactedSchedule {
	file: string;
	bytes: Uint8Array;
	/** The newest snapshot, which a scan of the whole file finds. */
	expected: ScheduledPromptsEntryData;
}

/** The every-kind session with two snapshots, both before the cut of a compaction appended after them. */
async function compactedSchedule(dir: string): Promise<CompactedSchedule> {
	registerFoldedCards();
	const undo = deterministic();
	try {
		const fixture = await generateEveryKindSession(dir);
		const writer = await SessionManager.open(fixture.file, dir, new FullReadStorage(), { suppressBreadcrumb: true });
		snapshot(writer, 2, scheduled(1, "one"));
		const expected = snapshot(writer, 4, scheduled(1, "one"), scheduled(3, "three"));
		const kept = ask(writer, "the first request kept after scheduling");
		writer.appendCompaction("scheduled prompts", undefined, kept, 1000);
		ask(writer, "after the cut");
		expect(newestScheduledPrompts(writer.getEntries())).toEqual(expected);
		await writer.close();
		return { file: fixture.file, bytes: await Bun.file(fixture.file).bytes(), expected };
	} finally {
		undo();
	}
}

describe("core.scheduled-prompts against the whole-file scan", () => {
	it("answers the file's newest snapshot through records built on each other and a branch switch", () => {
		const s = SessionManager.inMemory();
		const root = ask(s, "first");
		snapshot(s, 2, scheduled(1, "one"));
		const firstKept = ask(s, "first kept");
		const first = s.appendCompaction("summary one", undefined, firstKept, 100);
		// A snapshot on a sibling branch is still the newest: scheduled prompts follow the file, not a branch.
		s.branch(root);
		const side = snapshot(s, 4, scheduled(1, "one"), scheduled(3, "three"));
		s.branch(first);
		const secondKept = ask(s, "second kept");
		const second = s.appendCompaction("summary two", undefined, secondKept, 100);
		ask(s, "after the second cut");
		expect(newestScheduledPrompts(s.getEntries())).toEqual(side);
		expect(readFromRecord(s, second, scheduledPromptsReducer, undefined)).toEqual(side);
		expect(s.readReducer(scheduledPromptsReducer)).toEqual(side);
		compareRecordReads(s, first, "scheduled prompts at the first record");
		compareRecordReads(s, second, "scheduled prompts at the record built on the first");

		const emptied = snapshot(s, 5);
		expect(newestScheduledPrompts(s.getEntries())).toEqual(emptied);
		expect(readFromRecord(s, second, scheduledPromptsReducer, undefined)).toEqual(emptied);
		compareRecordReads(s, second, "scheduled prompts emptied after the cut");
	});

	it("gives a resume read from the newest compaction on the prompts of a full open", async () => {
		using dir = TempDir.createSync("@omp-scheduled-resume-");
		const f = await compactedSchedule(dir.path());
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(f.file, full ? withoutResumeRecords(f.bytes) : f.bytes);
			const reset = deterministic(REOPEN_IDS);
			const fences = SessionManager.historyFenceHits.total;
			const opened = await openAgentSession(f.file, dir.path(), storage);
			try {
				expect(opened.path).toBe(full ? "full" : "partial");
				expect(opened.manager.isHistoryLoaded()).toBe(full);
				expect(SessionManager.historyFenceHits.total - fences).toBe(0);
				expect(opened.session.scheduledPrompts.prompts).toEqual(f.expected.prompts);
				expect(opened.session.scheduledPrompts.add("next", NOW).id).toBe(f.expected.nextId);
			} finally {
				await opened.close();
				reset();
			}
		}
	}, 120_000);

	it("gives a session switched into from its newest compaction on the prompts written before the cut", async () => {
		using dir = TempDir.createSync("@omp-scheduled-switch-");
		const f = await compactedSchedule(dir.path());
		const reset = deterministic(REOPEN_IDS);
		const storage = new FileSessionStorage();
		const opened = await openAgentSession(f.file, dir.path(), storage, {
			sessionManager: SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true }),
		});
		try {
			expect(opened.session.scheduledPrompts.prompts).toEqual([]);
			expect(await opened.session.switchSession(f.file)).toBe(true);
			expect(opened.manager.isHistoryLoaded()).toBe(false);
			expect(opened.session.scheduledPrompts.prompts).toEqual(f.expected.prompts);
		} finally {
			await opened.close();
			reset();
		}
	}, 120_000);
});
