/**
 * A move stores entries held during rename before returning or throwing.
 * The completed move also confirms entries queued during its final publication.
 * Reads inspect the backing store, not its optimistic index. No later append,
 * manager flush or close may store the entries before those reads.
 */
import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { configs, transcript, X, Y } from "./sol8-fixture";
import { openLeaseDb, STILL } from "./sql-session-lease-fixture";

/**
 * Two stores on the same disposable backend, and an independent read of its stored bytes. A store that claims
 * sessions writes no id-less session it holds no claim on, so on SQL a writer that claims nothing (another process, an
 * older build) stores the session the case moves.
 */
async function moveFixture(scope: AsyncDisposableStack, kind: string, url: string) {
	const tmp = scope.adopt(TempDir.createSync("@move-return-"), dir => dir.remove());
	useAgentDir(scope, tmp.join("agent"));
	const prior = process.cwd();
	scope.defer(() => process.chdir(prior));
	process.chdir(tmp.path());
	let storage: IndexedSessionStorage;
	let other: IndexedSessionStorage;
	let raw: (file: string) => Promise<string | undefined>;
	let seed = (file: string, content: string): Promise<void> => storage.writeText(file, content);
	if (kind === "redis") {
		const a = new RedisClient(url);
		const b = new RedisClient(url);
		const prefix = `move-return:${crypto.randomUUID()}:`;
		scope.defer(async () => {
			try {
				const keys = (await a.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length) await a.send("DEL", keys);
			} finally {
				a.close();
				b.close();
			}
		});
		storage = await RedisSessionStorage.create({ client: a, prefix });
		other = await RedisSessionStorage.create({ client: b, prefix });
		raw = async file => (await b.get(`${prefix}file:${file}`)) ?? undefined;
	} else {
		const db = scope.use(
			await openLeaseDb(kind === "postgres C" ? "postgres" : (kind as "sqlite" | "postgres" | "mysql"), url),
		);
		storage = await db.open({ claims: true, lease: STILL });
		other = await db.open({ claims: true, lease: STILL });
		raw = async file => (await db.row(file))?.content;
		const seeder = await db.open({ claims: false });
		seed = async (file, content) => {
			await seeder.writeText(file, content);
			await seeder.drain();
			await storage.refresh({ paths: [file] });
		};
	}
	const source = "target.jsonl";
	const dest = tmp.join("destination", source);
	await seed(source, transcript(X, tmp.path()));
	await storage.drain();
	const manager = await SessionManager.open(source, tmp.path(), storage, { suppressBreadcrumb: true });
	scope.defer(() => manager.close());
	return { tmp, storage, other, source, dest, manager, raw };
}

/** As a process that creates session `id` at `file` does: claim it where the store claims sessions, then store it. */
async function createAsPeer(other: SessionStorage, file: string, id: string, content: string): Promise<void> {
	if (other.acquireSessionClaim) expect(typeof (await other.acquireSessionClaim(id, file))).toBe("function");
	await other.writeText(file, content);
	await other.drain();
}

/** Pause before the real no-replace rename, so entries arrive while the move waits on it. */
function holdRename(scope: AsyncDisposableStack, storage: IndexedSessionStorage, source: string) {
	const gate = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	scope.defer(() => resume.resolve());
	const rename = storage.renameNoReplace.bind(storage);
	const spy = spyOn(storage, "renameNoReplace").mockImplementation(async (from: string, to: string) => {
		if (from === source) {
			gate.resolve();
			await resume.promise;
		}
		await rename(from, to);
	});
	scope.defer(() => spy.mockRestore());
	return { gate, resume };
}

/** Pause after the destination body landed but before the manager hears its acknowledgement. */
function holdPublication(scope: AsyncDisposableStack, storage: IndexedSessionStorage, dest: string) {
	const gate = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	scope.defer(() => resume.resolve());
	const publish = storage.writeLinesAtomic.bind(storage);
	let held = false;
	const spy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (...args) => {
		await publish(...args);
		if (args[0] === dest && !held) {
			held = true;
			gate.resolve();
			await resume.promise;
		}
	});
	scope.defer(() => spy.mockRestore());
	return { gate, resume };
}

for (const [kind, url] of configs) {
	if (kind === "file") continue;

	it.skipIf(!url)(
		`RV_MOVE_END none-then-reopen on ${kind}: a refused move stores its held entry before throwing`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, storage, other, source, dest, manager, raw } = await moveFixture(scope, kind, url!);
			const { gate, resume } = holdRename(scope, storage, source);
			const move = manager.moveTo(tmp.join("new-cwd"), path.dirname(dest)).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(await Promise.race([gate.promise.then(() => true), move.then(() => false)])).toBe(true);
			const peer = transcript(Y, tmp.path());
			await createAsPeer(other, dest, Y, peer);
			await storage.refresh();
			manager.appendMessage({ role: "user", content: "waited-during-rename", timestamp: 3 });
			manager.flushSync();
			resume.resolve();
			const error = await move;
			const before = (await raw(source))?.includes("waited-during-rename") ?? false;
			// The "none-then-reopen" ending: no manager append, flush or close runs between the move and the reopen below.
			await storage.drain();
			const after = (await raw(source))?.includes("waited-during-rename") ?? false;
			expect({
				refused: error instanceof SessionMoveRefusedError,
				before,
				after,
				file: manager.getSessionFile(),
			}).toEqual({
				refused: true,
				before: true,
				after: true,
				file: source,
			});
			expect(await raw(dest)).toBe(peer);
			await other.refresh();
			const reopened = await SessionManager.open(source, tmp.path(), other, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			scope.defer(() => reopened.close());
			const turns = reopened
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
				);
			expect(turns).toContain("waited-during-rename");
		},
		60_000,
	);

	it.skipIf(!url)(
		`RV_MOVE_END completed none-then-reopen on ${kind}: held entries and final-publication entries are stored before return`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, storage, other, source, dest, manager, raw } = await moveFixture(scope, kind, url!);
			const rename = holdRename(scope, storage, source);
			const publication = holdPublication(scope, storage, dest);
			// Keep the real backend append pending so a move that only queues it
			// cannot accidentally pass because this backend happened to be fast.
			const atAppend = Promise.withResolvers<void>();
			const resumeAppend = Promise.withResolvers<void>();
			scope.defer(() => resumeAppend.resolve());
			const append = storage._queueAppend.bind(storage);
			let heldAppend = false;
			const appendSpy = spyOn(storage, "_queueAppend").mockImplementation(async (...args) => {
				if (args[0] === dest && !heldAppend) {
					heldAppend = true;
					atAppend.resolve();
					await resumeAppend.promise;
				}
				await append(...args);
			});
			scope.defer(() => appendSpy.mockRestore());
			let settled = false;
			const move = manager.moveTo(tmp.join("new-cwd"), path.dirname(dest)).then(
				() => {
					settled = true;
					return undefined;
				},
				(error: unknown) => {
					settled = true;
					return error;
				},
			);
			expect(await Promise.race([rename.gate.promise.then(() => true), move.then(() => false)])).toBe(true);
			manager.appendMessage({ role: "user", content: "waited-during-rename", timestamp: 3 });
			manager.flushSync();
			rename.resume.resolve();
			expect(await Promise.race([publication.gate.promise.then(() => true), move.then(() => false)])).toBe(true);
			manager.appendMessage({ role: "user", content: "waited-during-publication", timestamp: 4 });
			manager.flushSync();
			publication.resume.resolve();
			expect(await Promise.race([atAppend.promise.then(() => true), move.then(() => false)])).toBe(true);
			const whileHeld = await raw(dest);
			expect({ settled, stored: whileHeld?.includes("waited-during-publication") ?? false }).toEqual({
				settled: false,
				stored: false,
			});
			resumeAppend.resolve();
			const error = await move;
			const stored = await raw(dest);
			expect({
				error,
				file: manager.getSessionFile(),
				after: stored?.includes("waited-during-rename") ?? false,
				publication: stored?.includes("waited-during-publication") ?? false,
				source: await raw(source),
			}).toEqual({ error: undefined, file: dest, after: true, publication: true, source: undefined });
			await other.refresh();
			const reopened = await SessionManager.open(dest, tmp.path(), other, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			scope.defer(() => reopened.close());
			const turns = reopened
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
				);
			expect(turns).toContain("waited-during-rename");
			expect(turns).toContain("waited-during-publication");
		},
		60_000,
	);

	it.skipIf(!url)(
		`a completed move on ${kind} rejects and reports a final-publication entry it could not store`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, storage, dest, manager, raw } = await moveFixture(scope, kind, url!);
			const publication = holdPublication(scope, storage, dest);
			const failure = new Error("move-return writer refused");
			const errors: Error[] = [];
			scope.defer(manager.onPersistenceError(error => errors.push(error)));
			const writerSpy = spyOn(storage, "openWriter").mockImplementation(() => {
				throw failure;
			});
			scope.defer(() => writerSpy.mockRestore());
			const move = manager.moveTo(tmp.join("new-cwd"), path.dirname(dest)).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(await Promise.race([publication.gate.promise.then(() => true), move.then(() => false)])).toBe(true);
			manager.appendMessage({ role: "user", content: "publication-could-not-store", timestamp: 4 });
			publication.resume.resolve();
			expect(await move).toBe(failure);
			expect(errors).toEqual([failure]);
			expect(manager.getSessionFile()).toBe(dest);
			expect((await raw(dest))?.includes("publication-could-not-store")).toBe(false);
		},
		60_000,
	);

	it.skipIf(!url)(
		`a refused move on ${kind} keeps its move error and reports a held-entry persistence failure separately`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { tmp, storage, other, source, dest, manager, raw } = await moveFixture(scope, kind, url!);
			const { gate, resume } = holdRename(scope, storage, source);
			const move = manager.moveTo(tmp.join("new-cwd"), path.dirname(dest)).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(await Promise.race([gate.promise.then(() => true), move.then(() => false)])).toBe(true);
			const peer = transcript(Y, tmp.path());
			await createAsPeer(other, dest, Y, peer);
			await storage.refresh();
			const failure = new Error("move-return source writer refused");
			const errors: Error[] = [];
			scope.defer(manager.onPersistenceError(error => errors.push(error)));
			const writerSpy = spyOn(storage, "openWriter").mockImplementation(() => {
				throw failure;
			});
			scope.defer(() => writerSpy.mockRestore());
			manager.appendMessage({ role: "user", content: "source-could-not-store", timestamp: 3 });
			manager.flushSync();
			resume.resolve();
			expect(await move).toBeInstanceOf(SessionMoveRefusedError);
			expect(errors).toEqual([failure]);
			expect(manager.getSessionFile()).toBe(source);
			expect((await raw(source))?.includes("source-could-not-store")).toBe(false);
			expect(await raw(dest)).toBe(peer);
			await expect(manager.flush()).rejects.toBe(failure);
		},
		60_000,
	);
}
