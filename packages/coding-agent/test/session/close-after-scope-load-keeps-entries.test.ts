import { afterEach, describe, expect, it, vi } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseServer, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const SQL_STORES: ReadonlyArray<{ store: LeaseServer; url: string | undefined }> = [
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ store: adapter, url })),
	{ store: "mariadb", url: process.env.OMP_TEST_SQL_MARIADB_URL },
];

const RECORD = "THE-SCOPE-LOAD-OWED-RECORD";
const FOREIGN = "THE-SCOPE-LOAD-FOREIGN-RECORD";

describe("a sealed SQL close after a scope reload", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const { store, url } of SQL_STORES) {
		it.skipIf(!url)(
			`keeps an entry that waited for a scope reload when another writer appends before close (${store})`,
			async () => {
				await using db = await openLeaseDb(store === "mariadb" ? "mysql" : store, url ?? "");
				await using cleanup = new AsyncDisposableStack();
				useAgentDir(cleanup, db.dir.join("agent"));
				expect(db.server).toBe(store);

				const storage = await db.open({ load: false, lease: STILL });
				const sessions = db.dir.join("sessions");
				const seed = SessionManager.create(db.dir.path(), sessions, storage, { suppressBreadcrumb: true });
				seed.appendMessage(userTurn("the first question"));
				const answer = seed.appendMessage(assistant("the first answer"));
				await seed.flush();
				const file = seed.getSessionFile();
				if (!file) throw new Error("Expected a seeded session file");
				await seed.close();
				expect(storage.isLoaded(file)).toBe(false);

				const manager = await SessionManager.open(file, sessions, storage, { suppressBreadcrumb: true });
				cleanup.defer(async () => {
					manager.seal();
					await manager.close().catch(() => undefined);
					manager.releaseRetainedEntries();
				});
				const id = manager.getSessionId();
				const storedBefore = await db.row(file);
				if (!storedBefore) throw new Error("Expected a stored row before close");
				expect(storage.isLoaded(file)).toBe(true);
				expect(manager.captureState().needsRewrite).toBe(false);
				expect(manager.captureState().durable).toEqual({ count: 2, size: storedBefore.byteLen });

				await manager.close();
				expect(storage.isLoaded(file)).toBe(false);
				expect(manager.captureState().needsRewrite).toBe(false);
				expect(manager.captureState().durable).toEqual({ count: 2, size: storedBefore.byteLen });
				const releaseClaim = manager.claimForWriting();
				cleanup.defer(() => releaseClaim());
				expect(storage.isLoaded(file)).toBe(false);

				const events: string[] = [];
				const loadFinished = Promise.withResolvers<void>();
				const releaseLoad = Promise.withResolvers<void>();
				cleanup.defer(() => releaseLoad.resolve());
				const load = storage.load.bind(storage);
				let armed = true;
				vi.spyOn(storage, "load").mockImplementation(async scope => {
					await load(scope);
					if (armed && scope.paths?.includes(file)) {
						armed = false;
						events.push("scope-loaded");
						loadFinished.resolve();
						await releaseLoad.promise;
					}
				});

				const openWriter = storage.openWriter.bind(storage);
				let conflicts = 0;
				vi.spyOn(storage, "openWriter").mockImplementation((target, options) =>
					openWriter(target, {
						...options,
						onError(error) {
							if (target === file && error instanceof SessionWriteConflictError) {
								conflicts++;
								events.push("append-conflict");
							}
							options?.onError?.(error);
						},
					}),
				);

				const record = manager.appendCustomEntry("relay-state", { resume: RECORD });
				await loadFinished.promise;
				expect(storage.isLoaded(file)).toBe(true);
				expect(storage.statSync(file).size).toBe(storedBefore.byteLen);

				const older = await db.open({ claims: false });
				const foreignEntry = {
					type: "custom",
					id: "f0re1gn0",
					parentId: answer,
					timestamp: new Date(3).toISOString(),
					customType: "another-writer",
					data: FOREIGN,
				};
				const foreignLine = `${JSON.stringify(foreignEntry).replace('{"type":', '{ "type":')}\r\n`;
				const writer = older.openWriter(file, { flags: "a" });
				await writer.append(foreignLine);
				await writer.flush();
				await writer.close();
				await older.drain(file);
				const preserved = (await db.row(file))?.content ?? "";
				expect(preserved).toContain(foreignLine);

				manager.seal({ keepEntries: true });
				events.push("seal");
				releaseLoad.resolve();
				let closeError: unknown;
				try {
					await manager.close();
				} catch (error) {
					closeError = error;
				}

				const content = (await db.row(file))?.content ?? "";
				expect(conflicts).toBeGreaterThan(0);
				expect(events.indexOf("scope-loaded")).toBeGreaterThan(-1);
				expect(events.indexOf("seal")).toBeGreaterThan(events.indexOf("scope-loaded"));
				expect(events.indexOf("append-conflict")).toBeGreaterThan(events.indexOf("seal"));
				expect({
					error: closeError instanceof Error ? `${closeError.name}: ${closeError.message}` : closeError,
					file: manager.getSessionFile(),
					id: manager.getSessionId(),
					answer: content.split("the first answer").length - 1,
					owed: content.split(RECORD).length - 1,
					foreign: content.split(FOREIGN).length - 1,
					foreignBytesKept: content.includes(foreignLine),
					prefixKept: content.startsWith(preserved),
				}).toEqual({
					error: undefined,
					file,
					id,
					answer: 1,
					owed: 1,
					foreign: 1,
					foreignBytesKept: true,
					prefixKept: true,
				});
				expect(manager.getBranch().some(entry => entry.id === record)).toBe(true);
				manager.releaseRetainedEntries();
			},
		);
	}
});
