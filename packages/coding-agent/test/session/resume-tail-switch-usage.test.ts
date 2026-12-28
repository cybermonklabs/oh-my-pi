/**
 * `/resume` and `reload()` (`switchSession` → `setSessionFile`) of a session read from its newest compaction on, whose
 * tail copies a usage origin older than the origins its record keeps: the usage read throws past the bound, so the
 * switch reads the entries before the cut, counted, before it seeds the cost gate, and restores the session with the
 * totals a full open gives.
 */
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { USAGE_ORIGIN_BUCKET, usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assistant,
	declareResumeExtensions,
	deterministic,
	openAgentSession,
	usage,
	user,
} from "./resume-tail-fixture";

/** Side calls past the first 1 MiB a resume reads whole, and past the two buckets of origins a record keeps. */
const SIDE_CALLS = 5 * USAGE_ORIGIN_BUCKET;
/** The first reply's cost, once, and each side call's. */
const COST = 0.25 + SIDE_CALLS * 0.125;

/** A session whose newest compaction's record dropped the first reply's origin, with a copy of that reply after it. */
async function writeTarget(dir: string): Promise<string> {
	await declareResumeExtensions(dir);
	const undo = deterministic();
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		manager.appendModelChange("anthropic/claude-sonnet-4-6");
		manager.appendMessage(user("first request"));
		const reply = manager.appendMessage(assistant("first reply", "anthropic"));
		for (let n = 0; n < SIDE_CALLS; n++) {
			manager.appendModelUsage(
				{
					purpose: "side",
					api: "anthropic-messages",
					provider: "anthropic",
					model: "m",
					usage: usage(1, 0.125),
					stopReason: "stop",
				},
				{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
			);
		}
		manager.appendCompaction("summary", undefined, manager.appendMessage(user("kept")), 100);
		manager.appendEntryCopies([manager.getEntry(reply)!]);
		await manager.flush();
		return manager.getSessionFile()!;
	} finally {
		await manager.close();
		undo();
	}
}

/** The history reads `SessionManager.historyFallbacks` counted since `before` for a usage read a copy fenced. */
function usageFallbacksSince(before: Record<string, number>): number {
	let count = 0;
	for (const [reason, times] of Object.entries(SessionManager.historyFallbacks)) {
		if (reason.includes(`read ${usageReducer.id} (a copy names an origin`)) count += times - (before[reason] ?? 0);
	}
	return count;
}

describe("a switch into a session whose usage the record cannot answer", () => {
	it("switchSession reads the entries before the cut once, and seeds the cost gate with the full open's cost", async () => {
		using dir = TempDir.createSync("@omp-switch-usage-");
		const target = await writeTarget(dir.path());
		const left = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		left.appendModelChange("anthropic/claude-sonnet-4-6");
		left.appendMessage(user("the session the switch leaves"));
		await left.ensureOnDisk();
		const leftFile = left.getSessionFile()!;
		await left.close();

		const opened = await openAgentSession(leftFile, dir.path(), new FileSessionStorage());
		try {
			const loads = { ...SessionManager.transcriptLoads };
			const fallbacks = { ...SessionManager.historyFallbacks };
			expect(await opened.session.switchSession(target)).toBe(true);
			expect(opened.session.sessionFile).toBe(target);
			expect(SessionManager.transcriptLoads.partial - loads.partial).toBe(1);
			expect(SessionManager.transcriptLoads.history - loads.history).toBe(1);
			expect(usageFallbacksSince(fallbacks)).toBe(1);
			expect(opened.session.costGate.spent).toBe(COST);
			expect(opened.manager.getUsageStatistics().cost).toBe(COST);
		} finally {
			await opened.close();
		}
	}, 120_000);

	it("reload reads the entries before the cut once, and seeds the cost gate with the full open's cost", async () => {
		using dir = TempDir.createSync("@omp-reload-usage-");
		const target = await writeTarget(dir.path());
		const opened = await openAgentSession(target, dir.path(), new FileSessionStorage());
		try {
			expect(opened.path).toBe("partial");
			expect(opened.session.costGate.spent).toBe(COST);
			const loads = { ...SessionManager.transcriptLoads };
			const fallbacks = { ...SessionManager.historyFallbacks };
			await opened.session.reload();
			expect(opened.session.sessionFile).toBe(target);
			expect(SessionManager.transcriptLoads.partial - loads.partial).toBe(1);
			expect(SessionManager.transcriptLoads.history - loads.history).toBe(1);
			expect(usageFallbacksSince(fallbacks)).toBe(1);
			expect(opened.session.costGate.spent).toBe(COST);
			expect(opened.manager.getUsageStatistics().cost).toBe(COST);
		} finally {
			await opened.close();
		}
	}, 120_000);
});
