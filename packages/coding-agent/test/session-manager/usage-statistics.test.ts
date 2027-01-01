import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import type { Usage } from "@oh-my-pi/pi-catalog/types";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	CURRENT_SESSION_VERSION,
	resolveSessionLeafId,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { MapEntryIndex } from "../helpers/map-entry-index";
import { assistantMsg, userMsg } from "../utilities";

const usage = (fields: Partial<Usage> & { total?: number }): Usage => {
	const { total = 0, ...rest } = fields;
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return { ...zero, totalTokens: 0, cost: { ...zero, total }, ...rest };
};

const modelUsage = {
	purpose: "auto-thinking",
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-haiku-4-5",
	stopReason: "stop",
	usage: usage({ input: 11, output: 2, cacheRead: 3, totalTokens: 16, total: 0.00153 }),
} as const;

const appendUsage = (session: SessionManager, parentId: string | null) =>
	session.appendModelUsage(modelUsage, { sessionId: session.getSessionId(), parentId });

const replicated = { type: "model_usage", timestamp: "2026-10-13T10:00:00.000Z", ...modelUsage } as const;
const ingestUsage = (session: SessionManager, parentId: string, activeLeafId: string) =>
	session.ingestReplicatedEntry({ ...replicated, id: "replicated-usage", parentId, activeLeafId });

/** Session with `owner` → `successor`; late usage attaches to `owner` while `successor` is active. */
const withSuccessor = (session = SessionManager.inMemory()) => {
	const owner = session.appendMessage({ role: "user", content: "owner", timestamp: 1 });
	const successor = session.appendMessage({ role: "user", content: "successor", timestamp: 2 });
	return { session, owner, successor };
};

const appendAssistant = (session: SessionManager, u: Usage) =>
	session.appendMessage({ ...assistantMsg("hi"), usage: u });

describe("SessionManager usage statistics", () => {
	it("counts copied assistant, task-result and model usage once, including after a reopen", async () => {
		using dir = TempDir.createSync("@pi-all-copied-usage-");
		const session = SessionManager.create(dir.path(), dir.path());
		try {
			const parent = session.appendMessage({ role: "user", content: "Task", timestamp: 0 });
			const usage = { ...modelUsage.usage, premiumRequests: 2, aiu: { nano: 100 } };
			session.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: "task_1", name: "task", arguments: {} }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-haiku-4-5",
				usage,
				stopReason: "toolUse",
				timestamp: 1,
			});
			session.appendMessage({
				role: "toolResult",
				toolCallId: "task_1",
				toolName: "task",
				content: [],
				details: { usage },
				isError: false,
				timestamp: 2,
			});
			session.appendModelUsage(
				{ ...modelUsage, usage },
				{ sessionId: session.getSessionId(), parentId: session.getLeafId() },
			);
			const before = session.getUsageStatistics();
			const originalRows = session.getBranch().slice(1);
			session.branch(parent);
			session.appendEntryCopies(originalRows);
			const firstCopies = session.getBranch().slice(1);
			session.branch(parent);
			session.appendEntryCopies(firstCopies);
			await session.ensureOnDisk();
			await session.flush();
			const file = session.getSessionFile();
			if (!file) throw new Error("Expected the session file");
			const reopened = await SessionManager.open(file);
			try {
				expect(session.getUsageStatistics()).toEqual(before);
				expect(reopened.getUsageStatistics()).toEqual(before);
				expect(before).toMatchObject({
					input: 33,
					output: 6,
					cacheRead: 9,
					totalTokens: 48,
					premiumRequests: 6,
					aiuNano: 200,
				});
				expect(before.subagentCost).toBeCloseTo(usage.cost.total);
				expect(
					reopened
						.getBranch()
						.slice(1)
						.map(entry => entry.copyOf),
				).toEqual(originalRows.map(entry => entry.id));
			} finally {
				await reopened.close();
			}
		} finally {
			await session.close();
		}
	});

	// If this regresses, the status line and a fork's starting spend keep the usage an entry had before the change.
	it.each<[string, (session: SessionManager) => void | Promise<void>]>([
		["notifyBodyMutated", session => session.notifyBodyMutated()],
		["rewriteEntries", session => session.rewriteEntries()],
	])("counts again after a change in place that %s announces, naming no entry", async (_announcement, announce) => {
		const session = SessionManager.inMemory();
		const reply = session.getEntry(appendAssistant(session, usage({ output: 5 })));
		if (reply?.type !== "message" || reply.message.role !== "assistant") throw new Error("Expected the reply");
		expect(session.getUsageStatistics().output).toBe(5);

		reply.message.usage = usage({ output: 50 });
		await announce(session);
		expect(session.getUsageStatistics().output).toBe(50);
	});

	// If this regresses, the status line keeps the cache rate of a reply whose usage a later record corrected.
	it.each<[string, (session: SessionManager, id: string, next: Usage) => void | Promise<void>]>([
		[
			"updateEntryBody",
			(session, id, next) =>
				session.updateEntryBody(id, entry => {
					if (entry.type === "message" && entry.message.role === "assistant") entry.message.usage = next;
				}),
		],
		[
			"rewriteEntries",
			(session, id, next) => {
				const entry = session.getEntry(id);
				if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("Expected the reply");
				entry.message.usage = next;
				return session.rewriteEntries();
			},
		],
	])("counts the cache counters again after a change in place through %s", async (_announcement, change) => {
		for (const readFirst of ["totals", "counters"]) {
			const session = SessionManager.inMemory();
			appendAssistant(session, usage({ input: 1, cacheRead: 2, cacheWrite: 4 }));
			const id = appendAssistant(session, usage({ input: 10, cacheRead: 20, cacheWrite: 40 }));
			expect(session.getAssistantCacheStatistics()).toEqual({ input: 11, cacheRead: 22, cacheWrite: 44 });

			await change(session, id, usage({ input: 100, cacheRead: 200, cacheWrite: 400 }));
			// Both answers follow the edit, whichever is asked for first.
			if (readFirst === "totals") expect(session.getUsageStatistics().input).toBe(101);
			expect(session.getAssistantCacheStatistics()).toEqual({ input: 101, cacheRead: 202, cacheWrite: 404 });
			expect(session.getUsageStatistics().input).toBe(101);
		}
	});

	// If this regresses, an edit of one entry changes what other entries count, until the session is opened again.
	it("counts the first of two rows that share an id after another entry is edited, as a reload does", async () => {
		using dir = TempDir.createSync("@pi-usage-shared-id-");
		const timestamp = "2026-12-01T00:00:00.000Z";
		const row = (id: string, parentId: string | null, output: number) => ({
			type: "message",
			id,
			parentId,
			timestamp,
			message: { ...assistantMsg(`reply of ${output}`), usage: usage({ output }) },
		});
		const lines = [
			{ type: "session", version: CURRENT_SESSION_VERSION, id: "shared-id", timestamp, cwd: dir.path() },
			row("aaaaaaaa", null, 2),
			row("aaaaaaaa", null, 8),
			row("bbbbbbbb", "aaaaaaaa", 1),
		];
		const file = dir.join("session.jsonl");
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const open = () => SessionManager.open(file, dir.path(), undefined, { suppressBreadcrumb: true });

		const session = await open();
		expect(session.getUsageStatistics().output).toBe(3);
		session.updateEntryBody("bbbbbbbb", entry => {
			if (entry.type === "message" && entry.message.role === "assistant") entry.message.usage = usage({ output: 3 });
		});
		expect(session.getUsageStatistics().output).toBe(5);
		await session.rewriteEntries();
		await session.close();

		const reopened = await open();
		expect(reopened.getUsageStatistics().output).toBe(5);
		await reopened.close();
	});

	it("records usage as the leaf of its current owner, off-branch when late; forks land on late usage", () => {
		const session = SessionManager.inMemory();
		const owner = session.appendMessage(userMsg("owner"));
		const ownUsage = appendUsage(session, owner)!;
		expect(session.getLeafId()).toBe(ownUsage);
		expect(resolveSessionLeafId(session.getEntries())).toBe(ownUsage);
		const stats = session.getUsageStatistics();
		expect(stats).toMatchObject({ input: 11, output: 2, cacheRead: 3, totalTokens: 16, cost: 0.00153 });

		// Late usage attaches to `owner` while `successor` stays active.
		const successor = session.appendMessage(userMsg("successor"));
		const usageId = appendUsage(session, owner)!;
		expect(session.getLeafId()).toBe(successor);
		expect(session.getBranch().some(entry => entry.id === usageId)).toBe(false);
		expect(session.getBranch(usageId).at(-1)).toMatchObject({ type: "model_usage", parentId: owner });
		expect(session.getEntry(usageId)).toMatchObject({ activeLeafId: successor });
		expect(resolveSessionLeafId(session.getEntries())).toBe(successor);
		const replayed = buildSessionContext(session.getEntries()).messages;
		expect(replayed).toMatchObject([{ content: "owner" }, { content: "successor" }]);

		// A later session-exit entry wins over the late usage marker.
		const exitId = session.appendCustomEntry("session_exit", { reason: "dispose" });
		expect(resolveSessionLeafId(session.getEntries())).toBe(exitId);
		expect(buildSessionContext(session.getEntries()).messages.at(-1)).toMatchObject({ content: "successor" });

		// Forking from the usage entry lands on that entry, not its captured leaf.
		session.createBranchedSession(usageId);
		expect(session.getBranch().map(entry => entry.id)).toEqual([owner, usageId]);
		const next = session.appendMessage({ role: "user", content: "next", timestamp: 3 });
		expect(session.getEntry(next)?.parentId).toBe(usageId);
	});

	it("restores the captured active leaf after late usage: explicit null when cleared, warm view when replicated", () => {
		const { session, owner, successor } = withSuccessor();
		session.resetLeaf();
		const usageId = appendUsage(session, owner);

		expect(session.getEntry(usageId!)).toMatchObject({ type: "model_usage", activeLeafId: null });
		expect(session.getLeafId()).toBeNull();
		expect(buildSessionContext(session.getEntries()).messages).toEqual([]);
		expect(resolveSessionLeafId(session.getEntries())).toBeNull();

		// Warm the branch view on `owner`, then replicate late usage that restores `successor`.
		session.branch(owner);
		session.getBranch();
		ingestUsage(session, owner, successor);

		expect(session.getLeafId()).toBe(successor);
		expect(session.getBranch().map(entry => entry.id)).toEqual([owner, successor]);
	});

	it("replays a dangling late-usage leaf to the newest real entry", async () => {
		using tempDir = TempDir.createSync("omp-dangling-usage-leaf-");
		const { session, owner, successor } = withSuccessor(SessionManager.create(tempDir.path(), tempDir.path()));
		ingestUsage(session, owner, "removed-entry");
		const entries = session.getEntries();
		expect(resolveSessionLeafId(entries)).toBe(successor);
		expect(buildSessionContext(entries).messages.at(-1)).toMatchObject({ content: "successor" });
		expect(buildSessionContext(entries, "missing-entry").messages.at(-1)).toMatchObject({ content: "successor" });
		await session.ensureOnDisk();
		const sessionFile = session.getSessionFile()!;
		await session.close();

		const reopened = await SessionManager.open(sessionFile, undefined, undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		expect(reopened.getLeafId()).toBe(successor);
		const next = reopened.appendMessage({ role: "user", content: "next", timestamp: 3 });
		expect(reopened.getEntry(next)?.parentId).toBe(successor);
		await reopened.close();
	});

	it.each([
		[1, 2, 3],
		[0.33, 3, 3.33],
		[undefined, undefined, 0],
	])("aggregates assistant and task-result usage (premium %p + %p)", (ownPremium, taskPremium, premium) => {
		const session = SessionManager.inMemory();
		appendAssistant(session, usage({ input: 10, output: 5, premiumRequests: ownPremium, total: 0.38 }));
		session.appendMessage({
			role: "toolResult",
			toolCallId: "task_1",
			toolName: "task",
			content: [{ type: "text", text: "task output" }],
			details: { usage: usage({ input: 2, output: 3, premiumRequests: taskPremium, total: 0.12 }) },
			isError: false,
			timestamp: 3,
		});

		const stats = session.getUsageStatistics();
		expect(stats).toMatchObject({ input: 12, output: 8 });
		expect(stats.premiumRequests).toBeCloseTo(premium, 8);
		expect(stats.cost).toBeCloseTo(0.5);
		expect(stats.subagentCost).toBeCloseTo(0.12);
	});

	it("sums full billed cost (cache reads included) and keeps orchestration out of ordinary input", () => {
		// Cache-read cost is real billed spend: the aggregate sums each turn's `cost.total`, not input+output+cacheWrite.
		const session = SessionManager.inMemory();
		const cost = { input: 1, output: 2, cacheRead: 5, cacheWrite: 1, total: 9 };
		appendAssistant(session, usage({ input: 1, output: 2, cacheRead: 100, cacheWrite: 10, totalTokens: 113, cost }));
		const orchestration = { input: 5_629 };
		appendAssistant(session, usage({ cacheRead: 200, totalTokens: 5_829, orchestration, total: 5.629 }));

		const stats = session.getUsageStatistics();
		expect(stats).toMatchObject({ input: 1, cacheRead: 300, totalTokens: 5_942, orchestrationInput: 5_629 });
		expect(stats.cost).toBeCloseTo(14.629, 8);
	});

	it("isolates own assistant cache counters from auxiliary model_usage and subagent task rollups", () => {
		const session = SessionManager.inMemory();
		const turn1 = appendAssistant(
			session,
			usage({ input: 200, output: 10, cacheRead: 750, cacheWrite: 50, totalTokens: 1_010, total: 0.1 }),
		);
		// Auxiliary judge/classifier call with 0% cache hit
		session.appendModelUsage(
			{
				...modelUsage,
				usage: usage({ input: 500, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 510, total: 0.01 }),
			},
			{ sessionId: session.getSessionId(), parentId: turn1 },
		);
		// Completed subagent task result with 0% cache hit
		session.appendMessage({
			role: "toolResult",
			toolCallId: "task_cache_1",
			toolName: "task",
			content: [{ type: "text", text: "done" }],
			details: {
				usage: usage({ input: 500, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 520, total: 0.05 }),
			},
			isError: false,
			timestamp: 4,
		});

		// Total accounting stays intact for billing and /usage.
		expect(session.getUsageStatistics()).toMatchObject({ input: 1_200, cacheRead: 750, cacheWrite: 50 });
		// Assistant-only cache counters stay at 750 / (750 + 50 + 200) = 75.00%.
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 200, cacheRead: 750, cacheWrite: 50 });
	});

	it("scopes assistant cache counters to the active branch after compaction and reset boundaries", () => {
		const session = SessionManager.inMemory();
		const first = appendAssistant(
			session,
			usage({ input: 100_000_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 100_000_100 }),
		);
		session.appendCompaction("compacted", undefined, first, 100_000);
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0 });

		const postCompaction = appendAssistant(
			session,
			usage({ input: 100, output: 10, cacheRead: 900, cacheWrite: 0, totalTokens: 1_010 }),
		);
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 100, cacheRead: 900, cacheWrite: 0 });

		// Branching back to pre-compaction entry switches the active-branch counters cleanly.
		session.branch(first);
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 100_000_000, cacheRead: 0, cacheWrite: 0 });

		// Returning to the post-compaction leaf and adding a reset boundary clears the window again.
		session.branch(postCompaction);
		session.appendResetBoundary();
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0 });
		appendAssistant(session, usage({ input: 50, output: 5, cacheRead: 450, cacheWrite: 0, totalTokens: 505 }));
		expect(session.getAssistantCacheStatistics()).toEqual({ input: 50, cacheRead: 450, cacheWrite: 0 });
	});
});

/** The heap bytes per entry an index of `entries` keeps once full collections ran: the middle of three counts. */
function indexBytesPerEntry(entries: readonly SessionEntry[]): number {
	const once = (): number => {
		Bun.gc(true);
		const before = heapStats().heapSize;
		const index = new SessionEntryIndex();
		for (const entry of entries) index.insert(entry);
		Bun.gc(true);
		const bytes = heapStats().heapSize - before;
		expect(index.leafId()).toBe(entries.at(-1)!.id);
		return bytes / entries.length;
	};
	once();
	return [once(), once(), once()].sort((a, b) => a - b)[1]!;
}

describe("the origins an entry index counts usage under", () => {
	/** A session of `turns` assistant replies, each with its own usage. */
	const replies = (turns: number): SessionManager => {
		const session = SessionManager.inMemory();
		for (let turn = 1; turn <= turns; turn++)
			appendAssistant(session, usage({ input: turn, output: 1, total: turn / 100 }));
		return session;
	};
	/** The totals the Map index counted for `entries`, inserted in order. */
	const mapTotals = (entries: readonly SessionEntry[]) => {
		const reference = new MapEntryIndex();
		for (const entry of entries) reference.insert(entry);
		return reference.usageSnapshot();
	};

	it("count 2,000 replies, a copy of them and an id inserted again as the Map index counted them", () => {
		const session = replies(2_000);
		const entries = session.getEntries();
		expect(session.getUsageStatistics()).toEqual(mapTotals(entries));
		expect(session.getUsageStatistics().input).toBe((2_000 * 2_001) / 2);

		// A copy of the newest ten replies counts nothing: its origins were counted.
		const before = session.getUsageStatistics();
		session.branch(entries.at(-11)!.id);
		session.appendEntryCopies(entries.slice(-10));
		expect(session.getUsageStatistics()).toEqual(before);
		expect(session.getUsageStatistics()).toEqual(mapTotals(session.getEntries()));

		// An index given one of the replies again, and a copy of one, counts each origin once.
		const index = new SessionEntryIndex();
		const again = [...entries, entries[5]!, { ...entries[7]!, id: "copy-of-7", copyOf: entries[7]!.id }];
		for (const entry of again) index.insert(entry);
		expect(index.usageSnapshot()).toEqual(before);
		expect(index.usageSnapshot()).toEqual(mapTotals(again));
		index.recountUsage(again);
		expect(index.usageSnapshot()).toEqual(before);
	});

	it("count a copy whose origin had no usage, and a string id after a number id that prints alike, as the Map index", () => {
		const session = replies(3);
		const [first, second] = session.getEntries();
		if (first?.type !== "message") throw new Error("Expected a reply first");
		// A reply read from a file can have no usage field.
		const none = assistantMsg("none");
		Reflect.deleteProperty(none, "usage");
		const noUsage: SessionEntry = { ...first, id: "no-usage", message: none };
		// The copy counts: its origin counted nothing.
		const copied = [...session.getEntries(), noUsage, { ...second!, id: "copy-of-none", copyOf: "no-usage" }];
		// A number id and then a string id that prints alike: two ids to the index, one origin to the count.
		const alike = [...session.getEntries(), { ...second!, id: 7 as unknown as string }, { ...second!, id: "7" }];
		for (const entries of [copied, alike]) {
			const index = new SessionEntryIndex();
			for (const entry of entries) index.insert(entry);
			expect(index.usageSnapshot()).toEqual(mapTotals(entries));
			index.recountUsage(entries);
			expect(index.usageSnapshot()).toEqual(mapTotals(entries));
		}
	});

	it("keep no record of origins for a session without copies or repeated ids, at 20,000 replies", () => {
		// The same replies without usage: what an index of the first keeps beyond one of the second is kept for usage.
		// A record of each counted origin keeps about 51 bytes per entry.
		const entries = replies(20_000).getEntries();
		const withoutUsage = entries.map(entry => {
			if (entry.type !== "message") return entry;
			const message = { ...entry.message };
			Reflect.deleteProperty(message, "usage");
			return { ...entry, message };
		});
		expect(indexBytesPerEntry(entries) - indexBytesPerEntry(withoutUsage)).toBeLessThan(10);
	}, 60_000);
});

describe("usage counted again after an edit in place", () => {
	it("counts the first of two replies an edit gave one origin, also where no two shared one before", () => {
		const session = SessionManager.inMemory();
		const first = session.appendMessage({ ...assistantMsg("first"), usage: usage({ output: 2, totalTokens: 2 }) });
		const second = session.appendMessage({
			...assistantMsg("second"),
			usage: usage({ output: 11, totalTokens: 11 }),
		});
		expect(session.getUsageStatistics().output).toBe(13);
		session.updateEntryBody(second, entry => {
			entry.copyOf = first;
		});
		expect(session.getUsageStatistics().output).toBe(2);
	});
});
