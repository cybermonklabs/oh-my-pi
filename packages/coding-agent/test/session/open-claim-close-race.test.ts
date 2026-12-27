/**
 * A manager closed while `claimOpenedSession` is still waiting for the store must leave the session's lease free:
 * the next process the launcher starts takes it. Both races are the same shape — the decision runs after an
 * `await`, and the close landed inside that `await`:
 * - file storage under `OMP_SESSION_EXCLUSIVE=1`: the wait takes the lock, then rereads the session; a close
 *   inside that reread releases the claim, and nothing may take it again.
 * - a store that answers a claim (SQLite here): the acquire resolves after the close, and the claim it carries
 *   goes back rather than outliving the manager that asked for it. The release is watched directly: SQLite's
 *   per-process lock counts holders, so asking for the claim again in this process would answer "held" either way.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { openLeaseDb, transcript } from "./sql-session-lease-fixture";

setDefaultTimeout(30_000);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function scratch(): TempDir {
	const dir = TempDir.createSync("@omp-open-claim-close-");
	cleanups.push(() => dir.remove());
	return dir;
}

/** Session `id` stored at a file of `dir`, as another process left it. */
async function stored(storage: SessionStorage, dir: TempDir): Promise<{ id: string; file: string }> {
	const id = Bun.randomUUIDv7();
	const file = path.join(dir.join("sessions"), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	storage.ensureDirSync(path.dirname(file));
	await storage.writeText(file, transcript(id, "stored", dir.path()));
	await storage.drain();
	return { id, file };
}

describe("a close while the open's claim is still waiting", () => {
	it("leaves the file lease free when the close lands in the reread after the lock was taken", async () => {
		const dir = scratch();
		const exclusiveBefore = process.env.OMP_SESSION_EXCLUSIVE;
		process.env.OMP_SESSION_EXCLUSIVE = "1";
		cleanups.push(() => {
			if (exclusiveBefore === undefined) delete process.env.OMP_SESSION_EXCLUSIVE;
			else process.env.OMP_SESSION_EXCLUSIVE = exclusiveBefore;
		});
		const file = new FileSessionStorage();
		const { id, file: sessionFile } = await stored(file, dir);
		// The wait takes the lock on its first try (nobody holds it), then rereads the session to see what a
		// holder wrote before it let go. The close lands inside that reread, the one `await` after the loop's
		// own guard has run for the last time.
		const reread = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		let armed = false;
		let rereads = 0;
		const storage = new Proxy(file, {
			get(store, property) {
				const value = Reflect.get(store, property, store);
				if (typeof value !== "function") return value;
				if (property !== "readTextFrom") return value.bind(store);
				return async (...args: unknown[]) => {
					const read = await (value as (...rest: unknown[]) => Promise<unknown>).apply(store, args);
					if (armed) {
						armed = false;
						rereads++;
						reached.resolve();
						await reread.promise;
					}
					return read;
				};
			},
		}) as FileSessionStorage;
		const manager = await SessionManager.open(sessionFile, path.dirname(sessionFile), storage, {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		armed = true;
		const claiming = manager.claimOpenedSession({ waitMs: 5000 });
		// The reread itself is the signal: no guessed delay decides when the close lands inside it.
		await reached.promise;
		// The claim the wait took, before the close: without it the case would prove nothing.
		expect({ rereads, heldWhileWaiting: isSessionLeaseHeld(id) }).toEqual({ rereads: 1, heldWhileWaiting: true });
		await manager.close();
		expect(isSessionLeaseHeld(id)).toBe(false);
		reread.resolve();
		await claiming;

		expect(isSessionLeaseHeld(id)).toBe(false);
	});

	it("gives a claim back when the store answers the acquire after the close", async () => {
		const dir = scratch();
		await using db = await openLeaseDb("sqlite", "sqlite");
		const store = await db.open({ claims: true });
		const { id, file: sessionFile } = await stored(store, dir);
		const acquire = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		let acquires = 0;
		let released = false;
		const storage = new Proxy(store, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				if (property !== "acquireSessionClaim") return value.bind(target);
				return async (...args: unknown[]) => {
					const release = (await (value as (...rest: unknown[]) => Promise<(() => void) | null>).apply(
						target,
						args,
					)) as (() => void) | null;
					acquires++;
					reached.resolve();
					await acquire.promise;
					return (
						release &&
						(() => {
							released = true;
							release();
						})
					);
				};
			},
		}) as typeof store;
		const manager = await SessionManager.open(sessionFile, path.dirname(sessionFile), storage, {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		const claiming = manager.claimOpenedSession();
		// The acquire's own answer is the signal: the close lands while the store holds it, not after a guess.
		await reached.promise;
		expect(acquires).toBe(1);
		await manager.close();
		acquire.resolve();
		await claiming;

		// A closed manager holds nothing: the claim the store answered with went straight back.
		expect(released).toBe(true);
	});
});

describe("a close after a write reclaimed the session", () => {
	it("frees the lease the reclaim took, rather than answering with the first close's result", async () => {
		const dir = scratch();
		const file = new FileSessionStorage();
		const { id, file: sessionFile } = await stored(file, dir);
		const manager = await SessionManager.open(sessionFile, path.dirname(sessionFile), file, {
			suppressBreadcrumb: true,
		});
		cleanups.push(() => manager.close());
		manager.claimForWriting();
		expect(isSessionLeaseHeld(id)).toBe(true);

		await manager.close();
		// The control for the readings below: a close really does free this lease, so "held" and "free" are
		// states this check can tell apart on this session.
		expect(isSessionLeaseHeld(id)).toBe(false);
		// A bare close does not seal the manager, so this write is allowed, and it claims the session again.
		manager.appendMessage({ role: "user", content: "a write after the close", timestamp: Date.now() });
		await manager.flush();
		expect({ id: manager.getSessionId(), held: isSessionLeaseHeld(id) }).toEqual({ id, held: true });

		await manager.close();

		expect(isSessionLeaseHeld(id)).toBe(false);
	});
});
