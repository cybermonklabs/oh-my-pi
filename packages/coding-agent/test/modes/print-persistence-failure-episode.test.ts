/**
 * What live observers of `onPersistenceError` read about an atomic batch that is not kept, when its failure reaches
 * them only through another write's failure in the same episode. Observers hear once per failure episode, and that
 * other write's notice says unsaved entries stay in memory: the batch, rolled back out of memory, tells them once more,
 * with its record, that it was not kept.
 *
 * - A rewrite started inside the open batch fails first, then the batch's own write fails.
 * - A recovery that a rewrite inside the batch started takes the batch's write conflict over, and its publish, which
 *   carries the batch's entries, fails.
 *
 * Each case has a positive case where the batch's own write fails alone, and reads UNKNOWN when the order it means did not
 * happen. The notices are the RPC persistence surface's frames.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { registerRpcPersistenceSurface } from "../../src/modes/rpc/rpc-mode";
import { type AtomicEntryBatchState, SessionManager } from "../../src/session/session-manager";
import { SessionWriteConflictError } from "../../src/session/session-storage";
import { openLeaseDb, STILL } from "../session/sql-session-lease-fixture";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

/** Which caller's chain a publish runs in: "batch" (the batch's own write) or "other" (a rewrite inside the batch). */
const origin = new AsyncLocalStorage<string>();

const BATCH_NOT_KEPT = "Session persistence failed: a batch of session entries was not kept.";
const REMOVED_FROM_MEMORY = "It was removed from memory, and no write retries it.";
const ROLLED_BACK = { rolledBack: true, outcomeUnknown: false };

type BatchRecord = Pick<AtomicEntryBatchState, "rolledBack" | "outcomeUnknown"> | undefined;

/** The RPC notice frames a surface wired on `manager` sends, and the batch record its observers get with each. */
function observe(manager: SessionManager): { notices: string[]; records: BatchRecord[] } {
	const notices: string[] = [];
	const records: BatchRecord[] = [];
	// The surface mirrors each frame on stderr.
	const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
	cleanup.push(() => stderr.mockRestore());
	registerRpcPersistenceSurface({ sessionManager: manager }, frame =>
		notices.push(String(isRecord(frame) ? frame.message : frame)),
	);
	manager.onPersistenceError((_error, batch) => {
		records.push(batch ? { rolledBack: batch.rolledBack, outcomeUnknown: batch.outcomeUnknown } : undefined);
	});
	return { notices, records };
}

async function seed(manager: SessionManager): Promise<void> {
	await manager.ensureOnDisk();
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "seed" }],
		stopReason: "stop",
		timestamp: 1,
	} as never);
	await manager.flush();
}

function messageOf(failure: unknown): string {
	return failure instanceof Error ? failure.message : String(failure);
}

describe("a batch that fails after another write failed in the same episode", () => {
	for (const other of [true, false]) {
		it(`tells live observers with its record that it was not kept (${other ? "a rewrite inside the batch failed first" : "the batch's write fails alone"})`, async () => {
			// If this regresses, the only live notice of the episode is the rewrite's, which says unsaved entries stay
			// in memory, while the batch was removed from memory.
			const dir = TempDir.createSync("@pi-batch-episode-");
			cleanup.push(() => dir.remove());
			const manager = SessionManager.create(dir.path(), `${dir.path()}/sessions`);
			try {
				await seed(manager);
				const { notices, records } = observe(manager);
				const storage = manager.getStorage();
				const publish = storage.writeLinesAtomic?.bind(storage);
				if (!publish) throw new Error("UNKNOWN: the store has no writeLinesAtomic");
				const failures = other ? 2 : 1;
				const calls: string[] = [];
				const spy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
					const n = calls.length + 1;
					const who = origin.getStore() ?? "?";
					if (n <= failures) {
						calls.push(`${n}:refused:${who}`);
						throw new Error(`disk unplugged (${who})`);
					}
					calls.push(`${n}:passed:${who}`);
					return publish(file, Array.from(lines), options);
				});
				let failure: unknown;
				let rewrite: unknown;
				try {
					failure = await origin
						.run("batch", () =>
							manager.appendEntriesAtomically(() => {
								manager.appendCustomEntry("episode-batch", {});
								if (other) {
									rewrite = origin.run("other", () =>
										manager.setTaskPromptCacheKey("episode-cache-key").catch((error: unknown) => error),
									);
								}
							}),
						)
						.catch((error: unknown) => error);
					await rewrite;
				} finally {
					spy.mockRestore();
				}
				if (other && !(calls[0] === "1:refused:other" && calls[1] === "2:refused:batch")) {
					throw new Error(
						`UNKNOWN: the rewrite and then the batch's write were not the two refused writes (${calls})`,
					);
				}
				if (!other && calls[0] !== "1:refused:batch") {
					throw new Error(`UNKNOWN: the batch's write was not the refused write (${calls})`);
				}
				expect({
					failure: messageOf(failure),
					inMemory: JSON.stringify(manager.getEntries()).includes("episode-batch"),
					stored: fs.readFileSync(manager.getSessionFile() as string, "utf8").includes("episode-batch"),
					notKept: notices.filter(notice => notice.startsWith(BATCH_NOT_KEPT)).length,
					lastNotice: notices.at(-1),
					lastRecord: records.at(-1),
				}).toEqual({
					failure: "disk unplugged (batch)",
					inMemory: false,
					stored: false,
					notKept: 1,
					lastNotice: `${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged (batch)`,
					lastRecord: ROLLED_BACK,
				});
			} finally {
				await manager.close().catch(() => undefined);
			}
		});
	}
});

describe("a batch whose write conflict a recovery another write started took over", () => {
	for (const foreign of [true, false]) {
		it(`tells live observers with its record that it was not kept when that recovery fails (${foreign ? "a rewrite inside the batch started the recovery" : "the batch's own write started it"})`, async () => {
			// If this regresses, the only live notice is the recovery's, with no record, which says unsaved entries
			// stay in memory, while the batch was removed from memory.
			await using db = await openLeaseDb("sqlite", "sqlite");
			const storage = await db.open({ lease: STILL });
			const dir = TempDir.createSync("@pi-batch-recovery-");
			cleanup.push(() => dir.remove());
			const sessions = SessionManager.getDefaultSessionDir(dir.path(), undefined, storage);
			const manager = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
			try {
				await seed(manager);
				const { notices, records } = observe(manager);
				const publish = storage.writeLinesAtomic.bind(storage);
				const refresh = storage.refresh?.bind(storage);
				if (!refresh) throw new Error("UNKNOWN: the store has no refresh()");
				const calls: string[] = [];
				// The publish that conflicts last: once it happened, the held refresh of the recovery goes on.
				const lastConflict = Promise.withResolvers<void>();
				const conflicts = foreign ? 2 : 1;
				let refreshHeldAtLastConflict = false;
				let refreshEntered = false;
				const writeSpy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
					const body = Array.from(lines);
					const n = calls.length + 1;
					const who = origin.getStore() ?? "?";
					if (n <= conflicts) {
						calls.push(`${n}:conflict:${who}`);
						if (n === conflicts) {
							refreshHeldAtLastConflict = refreshEntered;
							lastConflict.resolve();
						}
						throw new SessionWriteConflictError(file, options?.expectedSize ?? 0, 1);
					}
					if (n === conflicts + 1) {
						calls.push(`${n}:refused:${who}`);
						throw new Error("disk unplugged");
					}
					calls.push(`${n}:passed:${who}`);
					return publish(file, body, options);
				});
				// A recovery reads the store's index again first (refresh): hold that until the last conflict, so the
				// recovery the first conflict started is still in flight when the batch's own write conflicts.
				const refreshSpy = spyOn(storage, "refresh").mockImplementation(async scope => {
					if (calls.length >= 1 && calls.length < conflicts) {
						refreshEntered = true;
						// A bound, not a wait for an order: it only ends a hold the last conflict never released (the row
						// then reads UNKNOWN below), which no other signal of the store would end.
						await Promise.race([lastConflict.promise, Bun.sleep(5_000)]);
					}
					return refresh(scope);
				});
				let failure: unknown;
				let other: unknown;
				try {
					failure = await origin
						.run("batch", () =>
							manager.appendEntriesAtomically(() => {
								manager.appendCustomEntry("recovery-batch", {});
								if (foreign) {
									other = origin.run("other", () =>
										manager.setTaskPromptCacheKey("recovery-cache-key").catch((error: unknown) => error),
									);
								}
							}),
						)
						.catch((error: unknown) => error);
					await other;
				} finally {
					writeSpy.mockRestore();
					refreshSpy.mockRestore();
				}
				if (!calls.some(call => call.startsWith(`${conflicts + 1}:refused`))) {
					throw new Error(`UNKNOWN: no recovery publish followed the conflicts (${calls})`);
				}
				if (foreign && !refreshHeldAtLastConflict) {
					throw new Error(
						`UNKNOWN: the recovery the other write started was not in flight when the batch's write conflicted (${calls})`,
					);
				}
				// The order this case means: the other write conflicts first, then the batch's own write.
				if (foreign && (calls[0]?.endsWith(":batch") || calls[1]?.endsWith(":other"))) {
					throw new Error(`UNKNOWN: the batch's write conflicted first, not the other write (${calls})`);
				}
				expect({
					failure: messageOf(failure),
					inMemory: JSON.stringify(manager.getEntries()).includes("recovery-batch"),
					notKept: notices.filter(notice => notice.startsWith(BATCH_NOT_KEPT)).length,
					lastNotice: notices.at(-1),
					lastRecord: records.at(-1),
				}).toEqual({
					failure: "disk unplugged",
					inMemory: false,
					notKept: 1,
					lastNotice: `${BATCH_NOT_KEPT} ${REMOVED_FROM_MEMORY} disk unplugged`,
					lastRecord: ROLLED_BACK,
				});
			} finally {
				await manager.close().catch(() => undefined);
			}
		});
	}
});
