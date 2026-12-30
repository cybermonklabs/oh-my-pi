/**
 * A title set while an entry of the session is not in storage (its append failed) stores nothing at once: the
 * rename waits for the entries before it, as no title may reach storage ahead of its record. When no entry follows
 * the title, no later write carries it either, so the close is the one write left to store it: it appends the
 * missing entries, the title's record among them, then stores the title. A fresh opener of the journal then reads
 * the new title, and the missed turn and the title's record follow the entries before them. Each case runs on file
 * storage, and on SQL storage that claims sessions (SQLite always, PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database).
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriter,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const TITLE = "SYNTHETIC_TITLE_SET_WHILE_UNSAVED_Q4P7";
/** What an append fails with while the case makes appends fail. */
const APPEND_ERROR = "ENOSPC: no space left on device, write";

function assistantMessage(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled anthropic model");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/**
 * Make every append through a writer `storage` opens fail while `failing()` holds, before the writer takes the line,
 * as a full disk or a dropped connection fails a turn's write. Everything else goes to the writer.
 */
function failAppendsWhile(storage: SessionStorage, failing: () => boolean): void {
	const openWriter = storage.openWriter.bind(storage);
	storage.openWriter = (file, options) => {
		const writer = openWriter(file, options);
		const refuse = (): void => {
			if (failing()) throw Object.assign(new Error(APPEND_ERROR), { code: "ENOSPC" });
		};
		const appendSync = writer.appendSync?.bind(writer);
		const flushSync = writer.flushSync?.bind(writer);
		const wrapped: SessionStorageWriter = {
			append: async (line, spend) => {
				refuse();
				await writer.append(line, spend);
			},
			flush: () => writer.flush(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
		if (appendSync) {
			wrapped.appendSync = (line, spend) => {
				refuse();
				appendSync(line, spend);
			};
		}
		if (flushSync) wrapped.flushSync = flushSync;
		return wrapped;
	};
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`a title set while an entry is not in storage, on ${adapter} storage`, () => {
		it("is stored by close() with no later write, and a fresh opener reads it", async () => {
			using dir = TempDir.createSync("@omp-title-unsaved-close-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			let failing = false;
			failAppendsWhile(storage, () => failing);
			const sessionDir = db ? path.join(db.dir.path(), "sessions", "-project-") : dir.join("sessions");
			const manager = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
			let closed = false;
			try {
				// Each seed write lands before the next, so storage holds every entry and nothing more is owed.
				manager.appendMessage(assistantMessage("seed"));
				await manager.flush();
				manager.appendMessage(userTurn("before"));
				await manager.flush();
				const file = manager.getSessionFile() ?? "";

				// The turn's append fails, and so does the title record's: the rename finds an entry missing from
				// storage and returns without storing the title. No entry follows it.
				failing = true;
				manager.appendMessage(userTurn("missed"));
				const appendFailed = manager.getPersistenceFailure()?.message;
				const renamed = await manager.setSessionName(TITLE, "user");
				failing = false;
				const close = await manager.close().then(
					() => "resolved",
					(error: unknown) => String(error),
				);
				closed = true;

				const reader = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const opener = await SessionManager.open(file, path.dirname(file), reader, { suppressBreadcrumb: true });
				const entries = opener.getEntries();
				const reopened = {
					title: opener.getSessionName(),
					turns: entries.flatMap(entry =>
						entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
					),
					titles: entries.flatMap(entry => (entry.type === "title_change" ? [entry.title] : [])),
					last: entries.at(-1)?.type,
				};
				await opener.close();

				expect({ appendFailed, renamed, close, reopened }).toEqual({
					appendFailed: APPEND_ERROR,
					renamed: true,
					close: "resolved",
					reopened: { title: TITLE, turns: ["before", "missed"], titles: [TITLE], last: "title_change" },
				});
			} finally {
				if (!closed) await manager.close().catch(() => undefined);
			}
		}, 60_000);
	});
}
