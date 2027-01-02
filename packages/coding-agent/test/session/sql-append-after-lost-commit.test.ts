/**
 * An append after a lost COMMIT answer lands. An append's COMMIT lands on the database and its answer is lost, as when
 * the connection drops right after the server committed. The store's index must then come up to what that append
 * committed, so the next append of the same file from the same store is written after it, not refused as if another
 * writer had changed the file. The manager's arm is the same loss through a session: entry A's COMMIT lands with its
 * answer lost, then entry B goes; neither is dropped, and the session keeps its file.
 *
 * Runs on SQLite always, on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database, and on MySQL or
 * MariaDB when `OMP_TEST_SQL_MYSQL_URL` does. The fault is the recording client's hook after a COMMIT landed, which
 * throws as a lost connection does.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";
import { TestClient, type TransactionRecord } from "./sql-transaction-recorder";

const ID = ["01a1f900", "0000", "7000", "8000", "0000000a1c01"].join("-");

/** A transcript line: a user message with `text`. */
function message(id: string, text: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-12-31T00:00:00.000Z", message: { role: "user", content: text } })}\n`;
}

/**
 * Arm `client` to lose the answer of the next COMMIT whose transaction sent `text`: the COMMIT lands, then its answer
 * is lost as on a connection that closed after the server committed. The hook disarms itself when it fires.
 */
function loseCommitAnswer(client: TestClient, text: string): void {
	client.afterCommit = async (record: TransactionRecord) => {
		const sent =
			record.statements.some(statement => statement.includes(text)) ||
			record.values.some(value => typeof value === "string" && value.includes(text));
		if (!sent) return;
		client.afterCommit = undefined;
		throw new Error("Connection closed after COMMIT was sent");
	};
}

/** What a call answered: "written" for a write that landed, its outcome when it names another, or its error's name. */
async function answerOf(promise: Promise<unknown>): Promise<string> {
	try {
		const answered = await promise;
		// A store that answers no outcome answers a landed write with nothing.
		if (answered && typeof answered === "object" && "outcome" in answered) return String(answered.outcome);
		return "written";
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

/** How many times `text` is in `content`. */
function count(content: string | undefined, text: string): number {
	return content === undefined ? 0 : content.split(text).length - 1;
}

/** The size `store`'s index holds for `file`, or the name of the error its read answers. */
function indexedSize(store: SqlSessionStorage, file: string): number | string {
	try {
		return store.statSync(file).size;
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`An append after a lost COMMIT answer (${adapter})`, () => {
		/**
		 * The store's own append: the first append's COMMIT lands with its answer lost, and no retry with its handle
		 * follows. The next append of the same file from the same store is written after it: the row holds the seed and
		 * both lines, each once and in order, and the index's size is the stored byte length.
		 */
		it("An append after a lost COMMIT answer lands, store: the next append of the same file from the same store is written after the first, each line once and in order, and the index holds the stored size", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const client = new TestClient();
			const store = await db.open({ claims: false, wrap: inner => client.wrap(inner) });
			const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-31T00-00-00-000Z_${ID}.jsonl`);
			const seeded = transcript(ID, "the seed turn");
			await store.writeText(file, seeded);
			await store.drain(file);
			const first = message("a1c-first", "the first append, whose COMMIT answer is lost");
			const second = message("a1c-second", "the next append of the same file");
			loseCommitAnswer(client, first);
			const firstAnswer = await answerOf(store.openWriter(file).append(first));
			await store.drain(file).catch(() => undefined);
			if (client.afterCommit !== undefined) {
				throw new Error(`UNKNOWN: the first append's COMMIT was never seen (${firstAnswer})`);
			}
			if ((await db.row(file))?.content !== seeded + first) {
				throw new Error(`UNKNOWN: the first append's COMMIT did not land (${firstAnswer})`);
			}
			const next = await answerOf(store.openWriter(file).append(second));
			await store.drain(file).catch(() => undefined);
			const row = await db.row(file);
			const indexed = indexedSize(store, file);
			expect({
				next,
				row: row?.content === seeded + first + second ? "the seed, the first and the next" : row?.content,
				once: [count(row?.content, first), count(row?.content, second)],
				indexed: indexed === row?.byteLen ? "the stored size" : indexed,
			}).toEqual({
				next: "written",
				row: "the seed, the first and the next",
				once: [1, 1],
				indexed: "the stored size",
			});
		}, 60_000);

		/**
		 * The same loss through a session, the closest to a loss seen on PostgreSQL: the manager records entry A, whose
		 * COMMIT lands with its answer lost, then entry B, then one more. No flush fails, the manager reports and latches
		 * no persistence failure, it moves to no other file, it drops no held transcript and keeps no entries as another
		 * writer's; the store's index holds the stored size, A and B are each stored once, in order, and the next entry
		 * lands after them.
		 */
		it("An append after a lost COMMIT answer lands, session manager: entry A's COMMIT lands with its answer lost, then entry B and one more; no persistence failure, no conflict recovery, A and B each stored once and in order, and the next entry lands", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const client = new TestClient();
			const store = await db.open({ lease: STILL, wrap: inner => client.wrap(inner) });
			const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions"), store, {
				suppressBreadcrumb: true,
			});
			const warned: string[] = [];
			const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
				warned.push(message);
			});
			const failures: string[] = [];
			const notices: string[] = [];
			manager.onPersistenceError(error => failures.push(`${error.name}: ${error.message}`));
			manager.onPersistenceNotice(notice => notices.push(notice.reason));
			try {
				manager.appendMessage(userTurn("the session's first turn"));
				await manager.ensureOnDisk();
				await manager.flush();
				const file = manager.getSessionFile();
				if (!file) throw new Error("UNKNOWN: the session has no file");
				const A = "entry A, whose COMMIT answer is lost";
				const B = "entry B, after it";
				const C = "the session's next entry";
				loseCommitAnswer(client, A);
				manager.appendMessage(userTurn(A));
				const flushedA = await answerOf(manager.flush());
				if (client.afterCommit !== undefined) {
					throw new Error(`UNKNOWN: entry A's COMMIT was never seen (${flushedA})`);
				}
				if (count((await db.row(file))?.content, A) !== 1) {
					throw new Error(`UNKNOWN: entry A's COMMIT did not land (${flushedA})`);
				}
				manager.appendMessage(userTurn(B));
				const flushedB = await answerOf(manager.flush());
				manager.appendMessage(userTurn(C));
				const flushedC = await answerOf(manager.flush());
				const stayed = manager.getSessionFile() === file;
				const failure = manager.getPersistenceFailure();
				const indexed = indexedSize(store, file);
				const storedSize = (await db.row(file))?.byteLen;
				const closed = await answerOf(manager.close());
				const content = (await db.row(file))?.content;
				expect({
					flushedA,
					flushedB,
					flushedC,
					closed,
					failure: failure ? `${failure.name}: ${failure.message}` : "none",
					failures,
					notices,
					warned,
					stayed,
					indexed: indexed === storedSize ? "the stored size" : indexed,
					once: [count(content, A), count(content, B), count(content, C)],
					inOrder:
						content !== undefined &&
						content.indexOf(A) < content.indexOf(B) &&
						content.indexOf(B) < content.indexOf(C),
				}).toEqual({
					flushedA: "written",
					flushedB: "written",
					flushedC: "written",
					closed: "written",
					failure: "none",
					failures: [],
					notices: [],
					warned: [],
					stayed: true,
					indexed: "the stored size",
					once: [1, 1, 1],
					inOrder: true,
				});
			} finally {
				warn.mockRestore();
				await manager.close().catch(() => undefined);
			}
		}, 60_000);
	});
}
