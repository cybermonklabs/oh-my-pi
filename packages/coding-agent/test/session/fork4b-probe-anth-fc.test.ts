import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { toEntryPatchData } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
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

		function appendPatch(text: string, note: string): string {
			const last = JSON.parse(text.trimEnd().split("\n").at(-1)!).id as string;
			const record = {
				type: "custom",
				customType: "entry_patch",
				data: toEntryPatchData([{ entryId: note, entry: { content: "SAFE_NOTE" } }]),
				id: crypto.randomUUID().replaceAll("-", "").slice(0, 8),
				parentId: last,
				timestamp: new Date().toISOString(),
			};
			return `${text.endsWith("\n") ? text : `${text}\n`}${JSON.stringify(record)}\n`;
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

		/** Arm one failure of the next journal read through the storage (async chunks or sync range read). */
		function failNextRead(store: SessionStorage): { failed: () => number } {
			let armed = true;
			let failed = 0;
			const s = store as unknown as Record<string, unknown>;
			for (const name of ["readChunks", "readTextRangeSync", "readTextSync"]) {
				const original = s[name];
				if (typeof original !== "function") continue;
				s[name] = function (this: unknown, ...args: unknown[]) {
					const read = () => (original as (...a: unknown[]) => unknown).apply(this, args);
					const fail = () => {
						armed = false;
						failed++;
						throw Object.assign(new Error("EIO: injected probe read failure"), { code: "EIO" });
					};
					if (name === "readChunks") {
						return (async function* () {
							if (armed) fail();
							yield* read() as AsyncIterable<unknown>;
						})();
					}
					return armed ? fail() : read();
				};
			}
			return { failed: () => failed };
		}

		it("P1 rewrite, take-in before a request: one mechanism", async () => {
			const { file, manager, turn } = await seed();
			const o = await other();
			await o.write(file, rewriteLine(await o.read(file), turn, REWRITTEN));
			const run = await counting(() => manager.takeInForeignWrites());
			expect({ ...run, content: userText(manager, turn) }).toEqual({
				value: true,
				fieldCopies: 0,
				content: REWRITTEN,
			});
		});

		it("P2 rewrite, recovery of a refused append: one mechanism, rewrite kept on storage", async () => {
			const { file, manager, turn } = await seed();
			const o = await other();
			await o.write(file, rewriteLine(await o.read(file), turn, REWRITTEN));
			const errors: string[] = [];
			manager.onPersistenceError?.((error: unknown) => errors.push(String(error)));
			const run = await counting(async () => {
				manager.appendMessage({ role: "user", content: "PROBE NEW TURN", timestamp: Date.now() });
				await manager.flush();
				await storage.drain();
			});
			const stored = await o.read(manager.getSessionFile()!);
			expect({
				error: run.error,
				fieldCopies: run.fieldCopies,
				content: userText(manager, turn),
				sameFile: manager.getSessionFile() === file,
				storedRewrite: stored.includes(REWRITTEN),
				storedOriginal: stored.includes('"content":"the original turn"'),
				storedNew: stored.includes("PROBE NEW TURN"),
				errors,
			}).toEqual({
				error: undefined,
				fieldCopies: 0,
				content: REWRITTEN,
				sameFile: true,
				storedRewrite: true,
				storedOriginal: false,
				storedNew: true,
				errors: [],
			});
		});

		it("P3 rewrite, recovery whose first read fails: reads again, one mechanism", async () => {
			const { file, manager, turn } = await seed();
			const o = await other();
			await o.write(file, rewriteLine(await o.read(file), turn, REWRITTEN));
			const errors: string[] = [];
			manager.onPersistenceError?.((error: unknown) => errors.push(String(error)));
			const fault = failNextRead(storage);
			const run = await counting(async () => {
				manager.appendMessage({ role: "user", content: "PROBE NEW TURN", timestamp: Date.now() });
				await manager.flush();
				await storage.drain();
			});
			const stored = await o.read(manager.getSessionFile()!);
			expect({
				error: run.error,
				failedReads: fault.failed(),
				fieldCopies: run.fieldCopies,
				content: userText(manager, turn),
				sameFile: manager.getSessionFile() === file,
				storedRewrite: stored.includes(REWRITTEN),
				storedNew: stored.includes("PROBE NEW TURN"),
				errors,
			}).toEqual({
				error: undefined,
				failedReads: 1,
				fieldCopies: 0,
				content: REWRITTEN,
				sameFile: true,
				storedRewrite: true,
				storedNew: true,
				errors: [],
			});
		});

		it("P4 foreign patch, take-in before a request: patched, no field copy", async () => {
			const { file, manager, note } = await seed();
			const o = await other();
			await o.write(file, appendPatch(await o.read(file), note));
			const run = await counting(() => manager.takeInForeignWrites());
			const entry = manager.getEntry(note);
			expect({
				...run,
				content: entry?.type === "custom_message" ? entry.content : undefined,
			}).toEqual({ value: true, fieldCopies: 0, content: "SAFE_NOTE" });
		});

		it("P5 foreign patch, recovery of a refused append: patched and stored", async () => {
			const { file, manager, note } = await seed();
			const o = await other();
			await o.write(file, appendPatch(await o.read(file), note));
			const run = await counting(async () => {
				manager.appendMessage({ role: "user", content: "PROBE NEW TURN", timestamp: Date.now() });
				await manager.flush();
				await storage.drain();
			});
			const reread = await SessionManager.open(manager.getSessionFile()!, path.dirname(file), storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			managers.push(reread);
			const entry = manager.getEntry(note);
			const again = reread.getEntry(note);
			expect({
				error: run.error,
				fieldCopies: run.fieldCopies,
				held: entry?.type === "custom_message" ? entry.content : undefined,
				reread: again?.type === "custom_message" ? again.content : undefined,
				newTurn: reread
					.getEntries()
					.some(e => e.type === "message" && e.message.role === "user" && e.message.content === "PROBE NEW TURN"),
			}).toEqual({ error: undefined, fieldCopies: 0, held: "SAFE_NOTE", reread: "SAFE_NOTE", newTurn: true });
		});

		it("P6 unsaved in-place edit of an entry another writer rewrote: take-in refuses, recovery moves off", async () => {
			const { file, manager, turn } = await seed();
			manager.updateEntryBody(turn, entry => {
				if (entry.type === "message" && entry.message.role === "user")
					entry.message.content = "LOCAL IN-PLACE EDIT";
			});
			const o = await other();
			await o.write(file, rewriteLine(await o.read(file), turn, REWRITTEN));
			const take = await counting(() => manager.takeInForeignWrites());
			const errors: string[] = [];
			manager.onPersistenceError?.((error: unknown) => errors.push(String(error)));
			const write = await counting(async () => {
				await manager.rewriteEntries();
				await manager.flush();
				await storage.drain();
			});
			const now = manager.getSessionFile()!;
			const original = await o.read(file);
			const sibling = now !== file ? await o.read(now) : "";
			expect({
				takeError: take.error?.includes("unsaved in-place edit") ?? take.error,
				takeCopies: take.fieldCopies,
				writeError: write.error,
				writeCopies: write.fieldCopies,
				held: userText(manager, turn),
				movedOff: now !== file,
				originalKeepsRewrite: original.includes(REWRITTEN),
				siblingKeepsEdit: sibling.includes("LOCAL IN-PLACE EDIT"),
				errors,
			}).toEqual({
				takeError: true,
				takeCopies: 0,
				writeError: undefined,
				writeCopies: 0,
				held: "LOCAL IN-PLACE EDIT",
				movedOff: true,
				originalKeepsRewrite: true,
				siblingKeepsEdit: true,
				errors: [],
			});
		});
	});
}
