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
 * open's leaf keeps it, another session and no leaf answer at once.
 */
async function judgedHeldPositions(manager: SessionManager): Promise<Record<string, boolean>> {
	const atOpen = conversationPosition(manager);
	const judged = { atOpen: await continuesConversation(manager, atOpen) };
	manager.appendMessage(user("a follow-up"));
	const openAfterFollowUp = await continuesConversation(manager, atOpen);
	manager.branch(atOpen.leafId!);
	return {
		...judged,
		openAfterFollowUp,
		openAfterTreeMove: await continuesConversation(manager, atOpen),
		anotherSession: await continuesConversation(manager, { ...atOpen, sessionId: "another-session" }),
		noLeaf: await continuesConversation(manager, { sessionId: manager.getSessionId(), leafId: null }),
	};
}

/**
 * Kept positions whose leaf is not on the branch as far back as a session read from its newest compaction on holds it:
 * a request before the cut on the branch, the request before the cut on the side branch, and a follow-up a tree move
 * left.
 */
async function judgedUnheldPositions(manager: SessionManager, olderRequest: string, sideRequest: string) {
	const sessionId = manager.getSessionId();
	const judged = {
		olderOnBranch: await continuesConversation(manager, { sessionId, leafId: olderRequest }),
		olderOffBranch: await continuesConversation(manager, { sessionId, leafId: sideRequest }),
	};
	const atOpen = conversationPosition(manager);
	manager.appendMessage(user("a follow-up"));
	const afterFollowUp = conversationPosition(manager);
	manager.branch(atOpen.leafId!);
	return { ...judged, followUpAfterTreeMove: await continuesConversation(manager, afterFollowUp) };
}

describe("continuesConversation", () => {
	it("judges positions the held entries answer on a session opened from its newest compaction as a full open does", async () => {
		using dir = TempDir.createSync("@omp-conversation-position-partial-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const expected = {
			atOpen: true,
			openAfterFollowUp: true,
			openAfterTreeMove: true,
			anotherSession: false,
			noLeaf: true,
		};
		const full = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(await judgedHeldPositions(full)).toEqual(expected);
		} finally {
			await full.close();
		}

		await Bun.write(fixture.file, bytes);
		const partial = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(partial.isHistoryLoaded()).toBe(false);
			const fences = SessionManager.historyFenceHits.total;
			expect(await judgedHeldPositions(partial)).toEqual(expected);
			expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			expect(partial.isHistoryLoaded()).toBe(false);
		} finally {
			await partial.close();
		}
	}, 120_000);

	it("reads the entries before the cut to judge a kept position whose leaf the held branch does not hold", async () => {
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
				followUpAfterTreeMove: false,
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
			expect(await judgedUnheldPositions(partial, fixture.olderRequest, sideRequest)).toEqual({
				olderOnBranch: true,
				olderOffBranch: false,
				followUpAfterTreeMove: false,
			});
			expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			expect(partial.isHistoryLoaded()).toBe(true);
		} finally {
			await partial.close();
		}
	}, 120_000);
});
