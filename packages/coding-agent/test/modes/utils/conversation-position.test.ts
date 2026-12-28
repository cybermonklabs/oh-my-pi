import { describe, expect, it } from "bun:test";
import {
	continuesConversation,
	conversationPosition,
} from "@oh-my-pi/pi-coding-agent/modes/utils/conversation-position";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { deterministic, FullReadStorage, generateEveryKindSession, user } from "../../session/resume-tail-fixture";

/**
 * The positions a TUI records as input is sent (the leaf at open, then after a follow-up), each judged as the
 * conversation goes on, where the entries the manager holds answer: a follow-up continues it, a tree move back to the
 * open's leaf keeps it and leaves the follow-up, `beforeCut` is the parent the first entry held names, another session
 * and no leaf need no entry. An answer not given at once is a promise.
 */
function judgedHeldPositions(manager: SessionManager, beforeCut: string): Record<string, boolean | Promise<boolean>> {
	const sessionId = manager.getSessionId();
	const atOpen = conversationPosition(manager);
	const judged = {
		atOpen: continuesConversation(manager, atOpen),
		rightBeforeCut: continuesConversation(manager, { sessionId, leafId: beforeCut }),
	};
	manager.appendMessage(user("a follow-up"));
	const afterFollowUp = conversationPosition(manager);
	const openAfterFollowUp = continuesConversation(manager, atOpen);
	manager.branch(atOpen.leafId!);
	return {
		...judged,
		openAfterFollowUp,
		openAfterTreeMove: continuesConversation(manager, atOpen),
		followUpAfterTreeMove: continuesConversation(manager, afterFollowUp),
		anotherSession: continuesConversation(manager, { ...atOpen, sessionId: "another-session" }),
		noLeaf: continuesConversation(manager, { sessionId, leafId: null }),
	};
}

/**
 * Kept positions whose leaf a session read from its newest compaction on does not hold: a request before the cut on the
 * branch, and the request before the cut on the side branch.
 */
async function judgedUnheldPositions(manager: SessionManager, olderRequest: string, sideRequest: string) {
	const sessionId = manager.getSessionId();
	return {
		olderOnBranch: await continuesConversation(manager, { sessionId, leafId: olderRequest }),
		olderOffBranch: await continuesConversation(manager, { sessionId, leafId: sideRequest }),
	};
}

describe("continuesConversation", () => {
	// If this regresses, input held for a queued /compact waits for a read of the whole session after a tree move in a
	// resumed process, or is placed after input sent later.
	it("judges positions the held entries answer at once on a session opened from its newest compaction as a full open does", async () => {
		using dir = TempDir.createSync("@omp-conversation-position-partial-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		let beforeCut: string | undefined;
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(fixture.file, bytes);
			const manager = await SessionManager.open(fixture.file, dir.path(), storage, { suppressBreadcrumb: true });
			try {
				expect(manager.isHistoryLoaded()).toBe(full);
				beforeCut ??= manager.getLoadedBranch()[0]!.parentId!;
				const fences = SessionManager.historyFenceHits.total;
				const judged = judgedHeldPositions(manager, beforeCut);
				await Promise.all(Object.values(judged));
				expect({
					judged,
					loaded: manager.isHistoryLoaded(),
					fences: SessionManager.historyFenceHits.total - fences,
				}).toEqual({
					judged: {
						atOpen: true,
						rightBeforeCut: true,
						openAfterFollowUp: true,
						openAfterTreeMove: true,
						followUpAfterTreeMove: false,
						anotherSession: false,
						noLeaf: true,
					},
					loaded: full,
					fences: 0,
				});
			} finally {
				await manager.close();
			}
		}
	}, 120_000);

	it("reads the entries before the cut, counted under its reason, to judge a kept position whose leaf the session does not hold", async () => {
		using dir = TempDir.createSync("@omp-conversation-position-before-cut-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const full = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		let sideRequest: string;
		try {
			sideRequest = full
				.getEntries()
				.find(
					entry =>
						entry.type === "message" && entry.message.role === "user" && entry.message.content === "request 2",
				)!.id;
			expect(await judgedUnheldPositions(full, fixture.olderRequest, sideRequest)).toEqual({
				olderOnBranch: true,
				olderOffBranch: false,
			});
		} finally {
			await full.close();
		}

		await Bun.write(fixture.file, bytes);
		const partial = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(partial.isHistoryLoaded()).toBe(false);
			expect(partial.getLoadedBranch().some(entry => entry.id === fixture.olderRequest)).toBe(false);
			const fences = SessionManager.historyFenceHits.total;
			const reason = "judge a conversation position whose leaf the held branch does not hold";
			const counted = SessionManager.historyFallbacks[reason] ?? 0;
			expect(await judgedUnheldPositions(partial, fixture.olderRequest, sideRequest)).toEqual({
				olderOnBranch: true,
				olderOffBranch: false,
			});
			expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			expect(partial.isHistoryLoaded()).toBe(true);
			expect(SessionManager.historyFallbacks[reason]).toBe(counted + 1);
		} finally {
			await partial.close();
		}
	}, 120_000);
});
