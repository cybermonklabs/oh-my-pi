// The normal backend commits, then its acknowledgment is held until after Esc restores the old session.
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MEMORY_STORES, memoryWindowStore } from "./helpers/memory-window-store";
import { useRouteRows } from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "stranded-new-commit-ack-stores" });

/** Races a promise the row expects to settle against a watchdog: nothing here sleeps for a fixed time. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
	return Promise.race([promise, Bun.sleep(ms).then(() => "pending" as const)]);
}

for (const backend of MEMORY_STORES) {
	const available = backend.kind === "file" || backend.kind === "sqlite" || backend.url !== undefined;
	it.skipIf(!available)(
		`${backend.kind}: an Esc after the backend committed keeps only the old journal and leaves it writable`,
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
					await publishText(target, content, options);
					await hold(target);
				}),
			);
			if (typeof publishers.writeLinesAtomic === "function") {
				const publishLines = publishers.writeLinesAtomic.bind(publishers);
				spies.push(
					vi.spyOn(publishers, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
						await publishLines(target, lines, options);
						await hold(target);
					}),
				);
			}
			const marker = `READER-R13-ENTRY-AFTER-COMMIT-BEFORE-ACK-${backend.kind}`;
			const runManager = manager.newSession.bind(manager);
			let managerSettled: Promise<string> | undefined;
			const managerSpy = vi.spyOn(manager, "newSession").mockImplementation((...args) => {
				const result = runManager(...args);
				managerSettled = result.then(String, String);
				return result;
			});
			let ending: Promise<string> | undefined;
			let newFile: string | undefined;
			let early: string | undefined;
			let fileAtStop: string | undefined;
			try {
				ending = live.newSession().then(result => `resolved ${String(result)}`, String);
				const seen = await within(reached.promise, 8_000);
				expect(seen).not.toBe("pending");
				if (seen === "pending") throw new Error("store did not reach its acknowledgement gate");
				newFile = seen;
				expect(await storage.exists(newFile)).toBe(true);
				expect(live.cancelStoreWaits()).toBe(true);
				early = await within(ending, 4_000);
				fileAtStop = manager.getSessionFile() ?? undefined;
			} finally {
				gate.resolve();
				for (const spy of spies) spy.mockRestore();
				await ending;
				await managerSettled;
				managerSpy.mockRestore();
			}
			manager.appendMessage({ role: "user", content: marker, timestamp: Date.now() });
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

for (const backend of MEMORY_STORES) {
	const available = backend.kind === "file" || backend.kind === "sqlite" || backend.url !== undefined;
	it.skipIf(!available)(
		`${backend.kind}: an Esc that cannot remove the committed transcript names it and leaves the old journal writable`,
		async () => {
			// If this regresses, the user is told the conversation is unchanged while the transcript `/new`
			// started is still in the store, and that transcript's acknowledgement states its size for the
			// journal the conversation kept, which the next write to that journal is then refused for.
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
			const storage = store.storage;
			const publishers = storage as unknown as {
				writeTextAtomic: (target: string, content: string, options?: unknown) => Promise<void>;
				writeLinesAtomic: (target: string, lines: Iterable<string>, options?: unknown) => Promise<void>;
				deleteSessionWithArtifacts: (target: string) => Promise<void>;
				deleteSessionWithArtifactsIfContent?: (
					target: string,
					expected: unknown,
					stillWanted?: () => boolean,
				) => Promise<unknown>;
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
					await publishText(target, content, options);
					await hold(target);
				}),
			);
			if (typeof publishers.writeLinesAtomic === "function") {
				const publishLines = publishers.writeLinesAtomic.bind(publishers);
				spies.push(
					vi.spyOn(publishers, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
						await publishLines(target, lines, options);
						await hold(target);
					}),
				);
			}
			// The store refuses to remove the transcript the stopped `/new` started.
			spies.push(
				vi.spyOn(publishers, "deleteSessionWithArtifacts").mockImplementation(async () => {
					throw new Error("the store refused to delete the transcript");
				}),
			);
			// The retirement takes the conditional delete where the store has one: refuse that too.
			if (typeof publishers.deleteSessionWithArtifactsIfContent === "function") {
				spies.push(
					vi.spyOn(publishers, "deleteSessionWithArtifactsIfContent").mockImplementation(async () => {
						throw new Error("the store refused to delete the transcript");
					}),
				);
			}
			const marker = `STRANDED-ENTRY-AFTER-A-REFUSED-REMOVAL-${backend.kind}`;
			const runManager = manager.newSession.bind(manager);
			let managerSettled: Promise<string> | undefined;
			const managerSpy = vi.spyOn(manager, "newSession").mockImplementation((...args) => {
				const result = runManager(...args);
				managerSettled = result.then(String, String);
				return result;
			});
			let ending: Promise<string> | undefined;
			let newFile: string | undefined;
			let early: string | undefined;
			try {
				ending = live.newSession().then(result => `resolved ${String(result)}`, String);
				const seen = await within(reached.promise, 8_000);
				expect(seen).not.toBe("pending");
				if (seen === "pending") throw new Error("store did not reach its acknowledgement gate");
				newFile = seen;
				expect(await storage.exists(newFile)).toBe(true);
				expect(live.cancelStoreWaits()).toBe(true);
				early = await within(ending, 8_000);
			} finally {
				gate.resolve();
				for (const spy of spies) spy.mockRestore();
				await ending;
				await managerSettled;
				managerSpy.mockRestore();
			}
			manager.appendMessage({ role: "user", content: marker, timestamp: Date.now() });
			let flushError: string | undefined;
			try {
				await manager.flush();
			} catch (error) {
				flushError = String(error);
			}
			await storage.drain();
			const oldText = await storage.readText(oldFile);
			const report = JSON.stringify({ early, oldFile, newFile, flushError });
			// The journal the removal could not take is named, and the conversation is never called unchanged.
			expect(early, report).toContain(newFile);
			expect(early, report).not.toContain("The conversation is unchanged");
			expect(manager.getSessionFile(), report).toBe(oldFile);
			// The journal the session kept takes its next entry: the late acknowledgement stated no size for it.
			expect(flushError, report).toBeUndefined();
			expect(oldText.includes(marker), report).toBe(true);
		},
		120_000,
	);
}
