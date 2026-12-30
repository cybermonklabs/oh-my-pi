import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const SESSION_ID = "01a1f100-0000-7000-8000-0000000001a1";
const ROOT = "Original covered turn";
const KEPT = "Kept conversation turn";
const POST_CONFLICT = "Conversation after the conflict";
const WITHHELD = "SYNTHETIC_WITHHELD_BRANCH_BODY_H6Q4";
const ACCEPTED = "SYNTHETIC_RESOLVED_BRANCH_BODY_Y9T3";
const STALE_SUMMARY = "SYNTHETIC_STALE_BRANCH_SUMMARY_M7A2";
const FRESH_SUMMARY = "SYNTHETIC_FRESH_BRANCH_SUMMARY_B5L8";

function message(id: string, parentId: string, text: string) {
	return { type: "message", id, parentId, message: userTurn(text) };
}

function note(id: string, parentId: string, content: string) {
	return {
		type: "custom_message",
		id,
		parentId,
		customType: "probe_note",
		content,
		display: true,
		attribution: "agent",
	};
}

function compaction(id: string, parentId: string, summary: string, firstKeptEntryId: string) {
	return { type: "compaction", id, parentId, summary, firstKeptEntryId, tokensBefore: 700 };
}

function conflict(left: string, entryId: string, parentId: string, linePosition: number) {
	return {
		type: "custom",
		id: `conflict-${entryId}`,
		parentId,
		customType: "fork_conflict",
		data: { conflictId: `dispute-${entryId}`, entryId, journal: { path: left, sessionId: SESSION_ID }, linePosition },
	};
}

type JournalRows = Record<string, unknown>[];

type BranchCase = {
	cut: string;
	seed: (left: string) => readonly object[];
	checkSource: (manager: SessionManager, rows: JournalRows) => void;
	checkCopy: (manager: SessionManager, rows: JournalRows) => void;
};

function requestText(manager: SessionManager): string {
	return JSON.stringify(manager.buildSessionContext().messages);
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`durable branch decisions on ${adapter}`, () => {
		async function branch(testCase: BranchCase) {
			using dir = TempDir.createSync("@omp-fork4b-branch-decisions-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			const sessionDir = db ? path.join(db.dir.path(), "sessions", "-project-") : dir.path();
			const timestamp = new Date().toISOString();
			const left = path.join(sessionDir, `${timestamp.replaceAll(":", "-").replace(".", "-")}_${SESSION_ID}.jsonl`);
			const readRows = async (file: string): Promise<JournalRows> => {
				const text = db ? (await db.row(file))?.content : await storage.readText(file);
				const rows = text ? Bun.JSONL.parse(text).filter(isRecord) : [];
				const header = rows[rows[0]?.type === "title" ? 1 : 0];
				if (header?.type !== "session" || !rows.some(row => row.id === "m1")) {
					throw new Error(`UNKNOWN: could not read the fixture header and original turn at ${file}`);
				}
				return rows;
			};
			const seeded = testCase.seed(left).map(entry => JSON.stringify({ timestamp, ...entry }));
			await storage.writeText(left, `${transcript(SESSION_ID, ROOT)}${seeded.join("\n")}\n`);
			await storage.drain();
			const options = { suppressBreadcrumb: true, throwIfMissing: true, coldStore: false };
			const manager = await SessionManager.open(left, sessionDir, storage, options);
			let copy: string;
			let copyId: string;
			try {
				if (db) await manager.claimOpenedSession();
				else manager.claimForWriting();
				testCase.checkSource(manager, await readRows(left));
				const branched = manager.createBranchedSession(testCase.cut);
				if (!branched || branched === left || branched !== manager.getSessionFile()) {
					throw new Error("UNKNOWN: the branch did not get its own journal");
				}
				copy = branched;
				copyId = manager.getSessionId();
				await manager.flush();
				const copiedRows = await readRows(copy);
				expect(copiedRows.find(row => row.type === "session")).toMatchObject({ id: copyId });
				testCase.checkCopy(manager, copiedRows);
			} finally {
				await manager.close();
			}
			const reader = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const reopened = await SessionManager.open(copy, sessionDir, reader, {
				...options,
				expectedSessionId: copyId,
			});
			try {
				testCase.checkCopy(reopened, await readRows(copy));
			} finally {
				await reopened.close();
			}
		}

		it("reopens a cut before the conflict records with the same withheld and resolved notes", async () => {
			await branch({
				cut: "cut",
				seed: left => [
					note("hide-note", "m1", WITHHELD),
					note("accepted", "hide-note", ACCEPTED),
					message("cut", "accepted", KEPT),
					conflict(left, "hide-note", "cut", 2),
					conflict(left, "accepted", "conflict-hide-note", 3),
					{
						type: "custom",
						id: "resolution",
						parentId: "conflict-accepted",
						customType: "fork_conflict_resolved",
						data: { conflictId: "dispute-accepted", entryId: "accepted", choice: "keep" },
					},
				],
				checkSource(manager, rows) {
					expect(manager.getBranch("cut").map(entry => entry.id)).toEqual(["m1", "hide-note", "accepted", "cut"]);
					expect(rows.slice(5).map(row => row.customType)).toEqual([
						"fork_conflict",
						"fork_conflict",
						"fork_conflict_resolved",
					]);
				},
				checkCopy(manager, rows) {
					const request = requestText(manager);
					expect(request).toContain(KEPT);
					expect(request).toContain(ACCEPTED);
					expect(request).not.toContain(WITHHELD);
					expect(request).toContain("hide-note");
					expect(rows.find(row => row.id === "hide-note")).toMatchObject({ content: WITHHELD });
					expect(rows.filter(row => row.customType === "fork_conflict").map(row => row.data)).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ conflictId: "dispute-hide-note", entryId: "hide-note" }),
							expect.objectContaining({ conflictId: "dispute-accepted", entryId: "accepted" }),
						]),
					);
					expect(rows.find(row => row.customType === "fork_conflict_resolved")).toMatchObject({
						data: { conflictId: "dispute-accepted", entryId: "accepted", choice: "keep" },
					});
				},
			});
		}, 60_000);

		it("reopens a cut between a compaction and the record that invalidates it", async () => {
			await branch({
				cut: "old-summary",
				seed: () => [
					message("kept", "m1", KEPT),
					compaction("old-summary", "kept", STALE_SUMMARY, "kept"),
					{
						type: "custom",
						id: "invalidation",
						parentId: "old-summary",
						customType: "compaction_invalidated",
						data: { compactionIds: ["old-summary"] },
					},
				],
				checkSource(manager, rows) {
					expect(rows.slice(3).map(row => row.id)).toEqual(["old-summary", "invalidation"]);
					expect(rows.at(-1)).toMatchObject({ customType: "compaction_invalidated", parentId: "old-summary" });
					expect(requestText(manager)).toContain(KEPT);
				},
				checkCopy(manager, rows) {
					const request = requestText(manager);
					expect(request).toContain(KEPT);
					expect(request).not.toContain(STALE_SUMMARY);
					expect(request).toContain(ROOT);
					const summary = rows.findIndex(row => row.id === "old-summary");
					const decision = rows.findIndex(row => row.customType === "compaction_invalidated");
					expect(summary).toBeGreaterThan(0);
					expect(decision).toBeGreaterThan(summary);
					expect(rows[decision]).toMatchObject({ data: { compactionIds: ["old-summary"] } });
				},
			});
		}, 60_000);

		it("keeps the later compaction usable when copying a conflict off its branch path", async () => {
			await branch({
				cut: "fresh-summary",
				seed: left => [
					note("hide-note", "m1", WITHHELD),
					message("kept", "hide-note", KEPT),
					compaction("old-summary", "kept", STALE_SUMMARY, "kept"),
					conflict(left, "hide-note", "old-summary", 2),
					message("tail", "old-summary", POST_CONFLICT),
					compaction("fresh-summary", "tail", FRESH_SUMMARY, "tail"),
				],
				checkSource(manager, rows) {
					expect(rows.slice(4).map(row => row.id)).toEqual([
						"old-summary",
						"conflict-hide-note",
						"tail",
						"fresh-summary",
					]);
					expect(rows.find(row => row.id === "tail")).toMatchObject({ parentId: "old-summary" });
					expect(requestText(manager)).toContain(FRESH_SUMMARY);
				},
				checkCopy(manager, rows) {
					const request = requestText(manager);
					expect(request).toContain(POST_CONFLICT);
					expect(request).toContain(FRESH_SUMMARY);
					expect(request).not.toContain(STALE_SUMMARY);
					const older = rows.findIndex(row => row.id === "old-summary");
					const newer = rows.findIndex(row => row.id === "fresh-summary");
					const decision = rows.findIndex(row => row.customType === "fork_conflict");
					expect(older).toBeGreaterThan(0);
					expect(decision).toBeGreaterThan(older);
					expect(decision).toBeLessThan(newer);
				},
			});
		}, 60_000);
	});
}
