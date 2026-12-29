/**
 * A `/new` the user stops while the store writes the new journal. The manager rolls back to the journal it ran,
 * and the write it abandoned publishes nothing: no journal of its own, and no stored size the restored manager
 * would then check its own journal against ({@link SessionManager.restoreState} raises the disk epoch, which the
 * in-flight atomic write's commit guard reads).
 *
 * The file store is covered by the stranded `/new` rows in `stranded-irc-cooldown-handback.test.ts`; this file
 * runs the case on every store, because the indexed stores (SQLite, PostgreSQL, MySQL, Redis) queue the publish
 * and check it against the size their index holds, where the file store writes in body.
 */
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MEMORY_STORES, memoryWindowStore } from "./helpers/memory-window-store";
import { useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "stranded-new-cancel-stores" });

/** Races a promise the row expects to settle against a watchdog: nothing here sleeps for a fixed time. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "pending" as const)]);
}

for (const backend of MEMORY_STORES) {
	const available = backend.kind === "file" || backend.kind === "sqlite" || backend.url !== undefined;
	it.skipIf(!available)(
		`${backend.kind}: a /new stopped while the store writes the new journal keeps the old journal and publishes nothing`,
		async () => {
			const store = await memoryWindowStore(backend.kind, backend.url);
			rows.onCleanup(() => store.close());
			const sessionDir =
				backend.kind === "file" ? path.join(rows.dir, Bun.randomUUIDv7()) : path.dirname(store.target);
			if (backend.kind === "file") fs.mkdirSync(sessionDir, { recursive: true });
			const manager = SessionManager.create(rows.dir, sessionDir, store.storage, { suppressBreadcrumb: true });
			const { live } = await rows.start({ model: rows.sol, sessionManager: manager });
			await manager.ensureOnDisk();
			await manager.flush();
			const oldFile = manager.getSessionFile();
			if (!oldFile) throw new Error("expected a stored journal");
			// An indexed store publishes a body through `writeLinesAtomic`, the file store through
			// `writeTextAtomic`: hold whichever this one uses, for the journal the switch starts.
			const storage = store.storage;
			const publishers = storage as unknown as {
				writeTextAtomic: (target: string, content: string, options?: unknown) => Promise<void>;
				writeLinesAtomic: (target: string, lines: Iterable<string>, options?: unknown) => Promise<void>;
			};
			const gate = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<string>();
			const hold = async (target: string): Promise<void> => {
				if (target === oldFile) return;
				reached.resolve(target);
				await gate.promise;
			};
			const spies: Array<{ mockRestore(): void }> = [];
			const publishText = publishers.writeTextAtomic.bind(publishers);
			spies.push(
				vi.spyOn(publishers, "writeTextAtomic").mockImplementation(async (target, content, options) => {
					await hold(target);
					return await publishText(target, content, options);
				}),
			);
			if (typeof publishers.writeLinesAtomic === "function") {
				const publishLines = publishers.writeLinesAtomic.bind(publishers);
				spies.push(
					vi.spyOn(publishers, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
						await hold(target);
						return await publishLines(target, lines, options);
					}),
				);
			}
			const marker = `STRANDED-R13-ENTRY-AFTER-STOPPED-NEW-${backend.kind}`;
			let ending: Promise<string> | undefined;
			let newFile: string | undefined;
			let early: string | undefined;
			let fileAtStop: string | undefined;
			try {
				ending = live.newSession().then(result => `resolved ${String(result)}`, String);
				const seen = await within(reached.promise, 8_000);
				expect(seen).not.toBe("pending");
				newFile = seen === "pending" ? undefined : seen;
				expect(live.cancelStoreWaits()).toBe(true);
				early = await within(ending, 4_000);
				fileAtStop = manager.getSessionFile() ?? undefined;
				manager.appendMessage({ role: "user", content: marker, timestamp: Date.now() });
			} finally {
				gate.resolve();
				for (const spy of spies) spy.mockRestore();
				await ending;
			}
			let flushError: string | undefined;
			try {
				await manager.flush();
			} catch (error) {
				flushError = String(error);
			}
			await storage.drain();
			const oldText = await storage.readText(oldFile);
			const published = newFile !== undefined && (await storage.exists(newFile));
			const newText = published && newFile !== undefined ? await storage.readText(newFile) : undefined;
			const report = JSON.stringify({ early, oldFile, newFile, fileAtStop, flushError, newText });
			expect(early, report).toContain("The conversation is unchanged");
			expect(fileAtStop, report).toBe(oldFile);
			expect(manager.getSessionFile(), report).toBe(oldFile);
			// The entry recorded after the stop reaches the journal the session kept, and nothing refuses it.
			expect(flushError, report).toBeUndefined();
			expect(oldText.includes(marker), report).toBe(true);
			// The abandoned write commits nothing, so no stray journal is left and no size of one can be taken
			// for the journal the session kept.
			expect(newText, report).toBeUndefined();
		},
		120_000,
	);
}
