/**
 * A failed append latches a failure that `hasPersistenceFailure()` and `getPersistenceFailure()` report while the
 * failed entry lives only in memory: the session warns the model with it on each request and a terminal exit flushes
 * its history in full. Once `flush()` has stored every entry the latch clears. A title set while the entry was
 * missing must not keep it latched: the flush stores the missed turn, the title's record and the title itself, so
 * nothing lives only in memory, and the latch must say so. So must a title whose record landed and whose store found
 * the next entry missing. The same flush without a title is the control. Each case runs on file storage, and on SQL
 * storage that claims sessions (SQLite always, PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database).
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

const TITLE = "SYNTHETIC_TITLE_SET_WHILE_UNSAVED_M2K9";
/**
 * The control without a title; a title set while the entry is missing (its record waits for the flush); a title
 * whose record lands but whose store runs after the next entry went missing.
 */
const TITLE_CASES = [
	"with no title set",
	"with a title set while the entry was missing",
	"with a title stored after the entry went missing",
] as const;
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
	describe.skipIf(!url)(`a failure whose entries flush() then stored, on ${adapter} storage`, () => {
		for (const title of TITLE_CASES) {
			it(`clears ${title}`, async () => {
				using dir = TempDir.createSync("@omp-title-unsaved-latch-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
				const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				let failing = false;
				failAppendsWhile(storage, () => failing);
				const sessionDir = db ? path.join(db.dir.path(), "sessions", "-project-") : dir.join("sessions");
				const manager = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
				try {
					// Each seed write lands before the next, so storage holds every entry and nothing more is owed.
					manager.appendMessage(assistantMessage("seed"));
					await manager.flush();
					manager.appendMessage(userTurn("before"));
					await manager.flush();
					const file = manager.getSessionFile() ?? "";

					let appendFailed: string | undefined;
					if (title === "with a title stored after the entry went missing") {
						// The title's record lands; the turn after it fails before the title's store runs, so the store
						// finds an entry missing and leaves the title owed.
						const naming = manager.setSessionName(TITLE, "user");
						failing = true;
						manager.appendMessage(userTurn("missed"));
						appendFailed = manager.getPersistenceFailure()?.message;
						await naming;
					} else {
						failing = true;
						manager.appendMessage(userTurn("missed"));
						appendFailed = manager.getPersistenceFailure()?.message;
						if (title === "with a title set while the entry was missing") {
							await manager.setSessionName(TITLE, "user");
						}
					}
					failing = false;
					await manager.flush();
					const latched = manager.getPersistenceFailure()?.message ?? null;

					const reader = db ? await db.open({ claims: false }) : new FileSessionStorage();
					const opener = await SessionManager.open(file, path.dirname(file), reader, { suppressBreadcrumb: true });
					const entries = opener.getEntries();
					const stored = {
						title: opener.getSessionName() ?? null,
						turns: entries.flatMap(entry =>
							entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
						),
					};
					await opener.close();

					expect({ appendFailed, stored, latched }).toEqual({
						appendFailed: APPEND_ERROR,
						stored: { title: title === "with no title set" ? null : TITLE, turns: ["before", "missed"] },
						latched: null,
					});
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 60_000);
		}
	});
}
