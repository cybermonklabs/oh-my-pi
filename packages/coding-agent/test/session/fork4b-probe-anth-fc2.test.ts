import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const FIELD_COPY = "Took in the session journal's own copy of entries another writer rewrote";
const REWRITTEN = "the original turn, rewritten in place by another writer";

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`foreign-chain review probe (${adapter})`, () => {
		let dir: TempDir;
		let db: LeaseDb | undefined;
		let storage: SessionStorage;
		const managers: SessionManager[] = [];

		beforeEach(async () => {
			dir = TempDir.createSync("@omp-fc-probe-");
			db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
		});

		afterEach(async () => {
			try {
				for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
				await storage?.drain();
			} finally {
				try {
					await db?.[Symbol.asyncDispose]();
				} finally {
					dir.removeSync();
				}
			}
		});

		async function other() {
			const store = db ? await db.open({ claims: false }) : new FileSessionStorage();
			return {
				read: async (file: string) => {
					const text = db ? (await db.row(file))?.content : await store.readText(file);
					if (!text) throw new Error(`UNKNOWN: missing journal ${file}`);
					return text;
				},
				write: async (file: string, text: string) => {
					await store.writeText(file, text);
					await store.drain();
				},
			};
		}

		async function seed(): Promise<{ file: string; manager: SessionManager; turn: string; note: string }> {
			const creator = SessionManager.create(dir.path(), dir.join("sessions", "--probe--"), storage, {
				suppressBreadcrumb: true,
			});
			await creator.ensureOnDisk();
			const turn = creator.appendMessage({ role: "user", content: "the original turn", timestamp: Date.now() });
			creator.appendMessage(makeAssistantMessage());
			const note = creator.appendCustomMessageEntry("probe_note", "THE NOTE AS WRITTEN", true);
			creator.appendMessage({ role: "user", content: "a later turn", timestamp: Date.now() });
			await creator.flush();
			const file = creator.getSessionFile()!;
			await creator.close();
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			if (db) await manager.claimOpenedSession();
			else manager.claimForWriting();
			managers.push(manager);
			expect(userText(manager, turn)).toBe("the original turn");
			expect(manager.getEntry(note)).toMatchObject({ content: "THE NOTE AS WRITTEN" });
			return { file, manager, turn, note };
		}

		function rewriteLine(text: string, id: string, content: string): string {
			let hit = false;
			const next = text
				.split("\n")
				.map(line => {
					if (line.trim().length === 0) return line;
					const record = JSON.parse(line) as { id?: string; message?: Record<string, unknown> };
					if (record.id !== id || !record.message) return line;
					hit = true;
					return JSON.stringify({ ...record, message: { ...record.message, content } });
				})
				.join("\n");
			if (!hit) throw new Error(`no line ${id}`);
			return next;
		}

		function userText(manager: SessionManager, id: string): unknown {
			const entry = manager.getEntry(id);
			return entry?.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
		}

		async function counting<T>(work: () => Promise<T>): Promise<{ value?: T; error?: string; fieldCopies: number }> {
			const warn = spyOn(logger, "warn");
			try {
				const value = await work();
				return { value, fieldCopies: warn.mock.calls.filter(([m]) => m === FIELD_COPY).length };
			} catch (error) {
				return {
					error: error instanceof Error ? error.message : String(error),
					fieldCopies: warn.mock.calls.filter(([m]) => m === FIELD_COPY).length,
				};
			} finally {
				warn.mockRestore();
			}
		}

		function countReads(store: SessionStorage): { reads: () => number } {
			let reads = 0;
			const s = store as unknown as Record<string, unknown>;
			for (const name of ["readChunks", "readTextRangeSync", "readTextSync"]) {
				const original = s[name];
				if (typeof original !== "function") continue;
				s[name] = function (this: unknown, ...args: unknown[]) {
					reads++;
					return (original as (...a: unknown[]) => unknown).apply(this, args);
				};
			}
			return { reads: () => reads };
		}

		it("Q2 unsaved in-place edit of an entry another writer rewrote: the recovery moves off on its first read", async () => {
			const { file, manager, turn } = await seed();
			manager.updateEntryBody(turn, entry => {
				if (entry.type === "message" && entry.message.role === "user")
					entry.message.content = "LOCAL IN-PLACE EDIT";
			});
			const o = await other();
			await o.write(file, rewriteLine(await o.read(file), turn, REWRITTEN));
			const counter = countReads(storage);
			const errors: string[] = [];
			manager.onPersistenceError((error: unknown) => errors.push(String(error)));
			const write = await counting(async () => {
				await manager.rewriteEntries();
				await manager.flush();
				await storage.drain();
			});
			const reads = counter.reads();
			const now = manager.getSessionFile()!;
			const original = await o.read(file);
			const sibling = now !== file ? await o.read(now) : "";
			expect({
				writeError: write.error,
				writeCopies: write.fieldCopies,
				movedOff: now !== file,
				originalKeepsRewrite: original.includes(REWRITTEN),
				siblingKeepsEdit: sibling.includes("LOCAL IN-PLACE EDIT"),
				siblingHasRewrite: sibling.includes(REWRITTEN),
				readsAtMostTwo: reads > 0 && reads <= 2 ? true : reads,
				errors,
			}).toEqual({
				writeError: undefined,
				writeCopies: 0,
				movedOff: true,
				originalKeepsRewrite: true,
				siblingKeepsEdit: true,
				siblingHasRewrite: false,
				readsAtMostTwo: true,
				errors: [],
			});
		});

		it("Q1 a title set while entries are unsaved returns, and the close stores it", async () => {
			const manager = SessionManager.create(dir.path(), dir.join("sessions", "--probe--"), storage, {
				suppressBreadcrumb: true,
			});
			managers.push(manager);
			manager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage());
			const started = performance.now();
			const set = await manager.setSessionName("PROBE TITLE SET WHILE UNSAVED", "user");
			const ms = performance.now() - started;
			manager.appendMessage({ role: "user", content: "after the title", timestamp: Date.now() });
			const file = manager.getSessionFile()!;
			await manager.close();
			await storage.drain();
			const reread = await SessionManager.open(file, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			managers.push(reread);
			expect({
				set,
				quick: ms < 5000 ? true : ms,
				title: reread.getSessionName(),
				records: reread.getEntries().filter(e => e.type === "title_change").length,
				after: reread
					.getEntries()
					.some(e => e.type === "message" && e.message.role === "user" && e.message.content === "after the title"),
			}).toEqual({ set: true, quick: true, title: "PROBE TITLE SET WHILE UNSAVED", records: 1, after: true });
		});
	});
}
