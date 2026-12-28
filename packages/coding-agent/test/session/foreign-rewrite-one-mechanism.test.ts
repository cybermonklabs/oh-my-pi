/**
 * An entry another writer rewrote in place is taken in by one mechanism per adoption, the one the read that found
 * it decides. A whole read of the journal this session writes rebuilds the entry from its stored line; the reconcile
 * of a journal this session left copies the file's fields onto the entry instead (`#takeRewrittenEntries`, whose
 * take-in it logs). A take-in that ran both would copy the fields and then rebuild the same entry: this row counts
 * the copy on a take-in of this session's own journal, which must be none while the rewrite still lands.
 *
 * Neither mechanism takes the other writer's version of an entry this session changed in place and has not
 * published: the adoption refuses before anything of it applies, and the recovery of the refused write then leaves
 * the journal to the other writer and goes on in a contested sibling. The second describe holds that refusal to
 * account on file storage and on SQL storage (SQLite always, PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database): the journal keeps the rewrite, the sibling keeps the local edit, and
 * the move costs the journal reads of the one recovery that found the refusal (a read-budget row).
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { makeAssistantMessage } from "../session-manager/helpers";

/** What `#takeRewrittenEntries` logs when it takes in at least one entry: the fork reconcile's mechanism ran. */
const FIELD_COPY = "Took in the session journal's own copy of entries another writer rewrote";

describe("an entry another writer rewrote in place, taken in from this session's own journal", () => {
	it("is rebuilt from its stored line and never also field-copied", async () => {
		using dir = TempDir.createSync("@omp-one-rewrite-mechanism-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const id = manager.appendMessage({ role: "user", content: "the original turn", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage());
			manager.appendMessage({ role: "user", content: "a later turn", timestamp: Date.now() });
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session file");

			// Another writer rewrites the first turn in place, at another length, so the take-in reads the whole journal.
			const rewritten = "the original turn, rewritten in place by another writer";
			const before = fs.readFileSync(file, "utf8");
			const after = before
				.split("\n")
				.map(line => {
					if (line.trim().length === 0) return line;
					const record = JSON.parse(line) as { id?: string; message?: Record<string, unknown> };
					return record.id === id && record.message
						? JSON.stringify({ ...record, message: { ...record.message, content: rewritten } })
						: line;
				})
				.join("\n");
			expect(after).not.toBe(before);
			fs.writeFileSync(file, after);

			const warn = spyOn(logger, "warn");
			let tookIn: boolean;
			let fieldCopies: number;
			try {
				tookIn = await manager.takeInForeignWrites();
				fieldCopies = warn.mock.calls.filter(([message]) => message === FIELD_COPY).length;
			} finally {
				warn.mockRestore();
			}
			const entry = manager.getEntry(id);

			expect({
				tookIn,
				content: entry?.type === "message" && entry.message.role === "user" ? entry.message.content : undefined,
				fieldCopies,
			}).toEqual({ tookIn: true, content: rewritten, fieldCopies: 0 });
		} finally {
			await manager.close();
		}
	});
});

/** What this session writes over its first turn in place, and never publishes before the other writer's rewrite. */
const LOCAL_EDIT = "the original turn, edited in place by this session";
const OTHER_REWRITE = "the original turn, rewritten in place by another writer";

/** `text`, a journal, with the user turn `id` holding `content`. */
function withTurn(text: string, id: string, content: string): string {
	return text
		.split("\n")
		.map(line => {
			if (line.trim().length === 0) return line;
			const record = JSON.parse(line) as { id?: string; message?: Record<string, unknown> };
			return record.id === id && record.message
				? JSON.stringify({ ...record, message: { ...record.message, content } })
				: line;
		})
		.join("\n");
}

for (const { adapter, url } of [
	{ adapter: "file" as const, url: "file" },
	{ adapter: "sqlite" as const, url: "sqlite" },
	{ adapter: "postgres" as const, url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql" as const, url: process.env.OMP_TEST_SQL_MYSQL_URL },
]) {
	describe.skipIf(!url)(`an entry edited here in place that another writer rewrote, on ${adapter} storage`, () => {
		it("keeps the rewrite in the journal and the edit in a contested sibling", async () => {
			using dir = TempDir.createSync("@omp-one-rewrite-refusal-");
			const table = `omp_refusal_${process.pid}_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
			const sqlUrl = adapter === "sqlite" ? `sqlite:${dir.join("sessions.db")}` : url;
			const clients = adapter === "file" ? [] : [new SQL(sqlUrl ?? ""), new SQL(sqlUrl ?? "")];
			const store = (client: SQL | undefined, claims: boolean): Promise<SessionStorage> | SessionStorage =>
				client
					? SqlSessionStorage.create({ client, table, adapter: adapter as SqlSessionStorageAdapter, claims })
					: new FileSessionStorage();
			const storage = await store(clients[0], true);
			// The other writer claims nothing, as an older build or an external tool does; on file storage it writes the
			// journal in place.
			const other = await store(clients[1], false);
			const read = (file: string) => (clients[1] ? other.readText(file) : fs.promises.readFile(file, "utf8"));
			const managers: SessionManager[] = [];
			try {
				const creator = SessionManager.create(dir.path(), dir.join("sessions"), storage, {
					suppressBreadcrumb: true,
				});
				managers.push(creator);
				const turn = creator.appendMessage({ role: "user", content: "the original turn", timestamp: Date.now() });
				creator.appendMessage(makeAssistantMessage());
				creator.appendMessage({ role: "user", content: "a later turn", timestamp: Date.now() });
				await creator.flush();
				const file = creator.getSessionFile();
				if (!file) throw new Error("Expected a session file");
				await creator.close();
				await storage.drain();
				const manager = await SessionManager.open(file, path.dirname(file), storage, {
					suppressBreadcrumb: true,
					throwIfMissing: true,
				});
				managers.push(manager);
				manager.claimForWriting();
				const errors: string[] = [];
				manager.onPersistenceError(error => errors.push(String(error)));
				const notices: string[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice.reason));

				// Every read of the journal through this session's storage: where the session was, and what it held.
				const reads: Array<{ at: "journal" | "sibling"; held: unknown }> = [];
				const userContent = () => {
					const entry = manager.getEntry(turn);
					return entry?.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
				};
				const reader = storage as unknown as Record<string, unknown>;
				for (const name of ["readChunks", "readTextRangeSync", "readTextSync"]) {
					const original = reader[name];
					if (typeof original !== "function") continue;
					reader[name] = function (this: unknown, ...args: unknown[]) {
						if (args[0] === file)
							reads.push({ at: manager.getSessionFile() === file ? "journal" : "sibling", held: userContent() });
						return Reflect.apply(original, this, args);
					};
				}

				// This session's in-place edit, unpublished; then the other writer's rewrite of the same turn.
				manager.updateEntryBody(turn, entry => {
					if (entry.type === "message" && entry.message.role === "user") entry.message.content = LOCAL_EDIT;
				});
				const rewritten = withTurn(await read(file), turn, OTHER_REWRITE);
				if (clients[1]) await other.writeText(file, rewritten);
				else fs.writeFileSync(file, rewritten);
				await other.drain();
				await manager.rewriteEntries();
				await manager.flush();
				await storage.drain();

				const now = manager.getSessionFile() ?? "";
				const left = await read(file);
				const sibling = now === file ? "" : await read(now);
				expect({
					movedOff: now !== file,
					notices,
					errors,
					leftKeepsRewrite: left.includes(OTHER_REWRITE),
					leftHasEdit: left.includes(LOCAL_EDIT),
					siblingKeepsEdit: sibling.includes(LOCAL_EDIT),
					siblingHasRewrite: sibling.includes(OTHER_REWRITE),
					held: userContent(),
					// The read budget: the recovery's first read finds the refusal and moves off on it. Retrying the
					// refused rewrite reads the journal again on each pass, and moving off as a race owes it one more read
					// from the sibling, though nothing of it may be taken.
					journalReads: reads.length <= 2 ? "at most two" : reads,
					readsFromSibling: reads.filter(read => read.at === "sibling").length,
					heldAtEachRead: reads.every(read => read.held === LOCAL_EDIT),
				}).toEqual({
					movedOff: true,
					notices: ["contested"],
					errors: [],
					leftKeepsRewrite: true,
					leftHasEdit: false,
					siblingKeepsEdit: true,
					siblingHasRewrite: false,
					held: LOCAL_EDIT,
					journalReads: "at most two",
					readsFromSibling: 0,
					heldAtEachRead: true,
				});
			} finally {
				for (const manager of managers) await manager.close().catch(() => undefined);
				await storage.drain();
				await other.drain();
				if (clients[0]) await dropSessionStoreTables(clients[0], table);
				for (const client of clients) await client.end();
			}
		}, 60_000);
	});
}
