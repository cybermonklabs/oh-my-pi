/** Session close is the last chance to persist queued transcript writes or report their failure before exit. */
import { describe, expect, it, vi } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionCloseNotDrainedError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { assistant, nextTurn, until } from "../helpers/refusing-session-stores";

/** An in-memory backend with gates for open and append, and a path whose writes it refuses. */
class GatedBackend implements SessionStorageBackend {
	failing: string | undefined;
	/** Writes it refused. */
	refused = 0;
	/** Set before the first use to hold the deferred open until it resolves. */
	openHold: PromiseWithResolvers<void> | undefined;
	readonly files = new Map<string, string>();
	#appendHold: { path: string; started: () => void; released: Promise<void> } | undefined;

	holdAppend(path: string): { started: Promise<void>; release: () => void } {
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		this.#appendHold = { path, started: started.resolve, released: released.promise };
		return { started: started.promise, release: released.resolve };
	}

	#write(path: string): void {
		if (path !== this.failing) return;
		this.refused++;
		throw new Error(`the store refused a write to ${path}`);
	}

	async init(): Promise<void> {
		if (this.openHold) await this.openHold.promise;
	}

	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Promise.resolve([]);
	}

	readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return Promise.resolve(text === undefined ? null : { text, title: undefined });
	}

	readSlices(): Promise<[string, string, undefined]> {
		return Promise.resolve(["", "", undefined]);
	}

	async writeFull(path: string, content: string): Promise<void> {
		this.#write(path);
		this.files.set(path, content);
	}

	async append(path: string, line: string): Promise<void> {
		const hold = this.#appendHold;
		if (hold?.path === path) {
			hold.started();
			await hold.released;
		}
		this.#write(path);
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}

	updateSessionTitle(): Promise<void> {
		return Promise.resolve();
	}

	truncate(): Promise<void> {
		return Promise.resolve();
	}

	remove(): Promise<void> {
		return Promise.resolve();
	}

	move(): Promise<void> {
		return Promise.resolve();
	}
}

async function storeWithoutDrainSessions(): Promise<{
	backend: GatedBackend;
	storage: IndexedSessionStorage;
	manager: SessionManager;
}> {
	const backend = new GatedBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	Object.defineProperty(storage, "drainSessions", { value: undefined, configurable: true });
	const manager = SessionManager.create("/cwd", "/sessions/main", storage);
	manager.appendMessage(assistant("the session's answer"));
	await manager.flush();
	return { backend, storage, manager };
}

async function openSession() {
	const backend = new GatedBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const file = "/sessions/a.jsonl";
	const manager = await SessionManager.open(file, "/sessions", storage, {
		initialCwd: "/cwd",
		suppressBreadcrumb: true,
	});
	manager.appendMessage(assistant("the session's answer"));
	await manager.flush();
	return { backend, storage, manager, file };
}

const WORKER_LINE = "the subagent's last line\n";

function workerOf(backend: GatedBackend, storage: IndexedSessionStorage, file: string) {
	const path = `${file.slice(0, -".jsonl".length)}/Worker.jsonl`;
	const hold = backend.holdAppend(path);
	storage.openWriter(path).appendSync?.(WORKER_LINE);
	return { path, ...hold };
}

function closing(manager: SessionManager) {
	let settled = false;
	const done = manager.close().finally(() => {
		settled = true;
	});
	void done.catch(() => {});
	return { done, settled: () => settled };
}

describe("a close on a store that refuses a write", () => {
	it("logs a refusal on another session's path, on a store without drainSessions, and the close refuses with it", async () => {
		// If this regresses, a session on a user's storage module whose drain of a path waits for that path alone
		// loses the only report that another session's write was refused. The whole-store drain takes the failure
		// out of the store's record, so no other session's drain can report it: the close holds it.
		const { backend, storage, manager } = await storeWithoutDrainSessions();
		const other = "/sessions/other.jsonl";
		backend.failing = other;
		storage.openWriter(other).appendSync?.("refused\n");
		await until(() => backend.refused > 0, "the refused append");
		await nextTurn();
		backend.failing = undefined;
		const warn = vi.spyOn(logger, "warn");
		try {
			const closed = await manager.close().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(warn.mock.calls.map(([, context]) => (context as { error?: string } | undefined)?.error)).toEqual([
				`the store refused a write to ${other}`,
			]);
			expect(closed).toBeInstanceOf(SessionCloseNotDrainedError);
			if (!(closed instanceof SessionCloseNotDrainedError)) throw new Error("the close did not refuse");
			const cause = closed.cause instanceof Error ? closed.cause.message : undefined;
			expect({ refused: closed.refused?.paths, cause }).toEqual({
				refused: [other],
				cause: `the store refused a write to ${other}`,
			});
		} finally {
			warn.mockRestore();
		}
	});

	it("reports a refusal on its own path to the session's persistence observers, and the close refuses with it", async () => {
		// A drain inside the close takes that refusal from the store before the close's whole-store drain can log
		// it. It is not lost: the disk-failure latch holds it, and the close keeps it under its own path. If this
		// regresses, the only report of a refused write to the session's own file is gone, or the close answers
		// success on a line the store does not hold.
		const { backend, storage, manager } = await storeWithoutDrainSessions();
		const own = manager.getSessionFile() as string;
		expect(own).toBeTruthy();
		backend.failing = own;
		storage.openWriter(own).appendSync?.("refused\n");
		await until(() => backend.refused > 0, "the refused append");
		await nextTurn();
		backend.failing = undefined;
		const seen: string[] = [];
		manager.onPersistenceError(error => seen.push(error.message));
		const closed = await manager.close().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(seen).toEqual([`the store refused a write to ${own}`]);
		expect(closed).toBeInstanceOf(SessionCloseNotDrainedError);
		if (!(closed instanceof SessionCloseNotDrainedError)) throw new Error("the close did not refuse");
		const cause = closed.cause instanceof Error ? closed.cause.message : undefined;
		expect({ refused: closed.refused?.paths, cause }).toEqual({
			refused: [own],
			cause: `the store refused a write to ${own}`,
		});
	});

	it("logs a store whose drainSessions refuses, and still returns", async () => {
		// If this regresses, a storage module whose scan of the closing session's files fails rejects the close
		// from its own `finally`, which drops whatever the close was already reporting and leaves the caller with
		// the scan's error in its place.
		const { storage, manager } = await storeWithoutDrainSessions();
		const refusal = new Error("the store refused the scan");
		Object.defineProperty(storage, "drainSessions", {
			value: () => Promise.reject(refusal),
			configurable: true,
		});
		const warn = vi.spyOn(logger, "warn");
		try {
			await expect(manager.close()).resolves.toBeUndefined();
			expect(warn.mock.calls.map(([, context]) => (context as { error?: string } | undefined)?.error)).toEqual([
				refusal.message,
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("waits for a subagent's append when the session scan rejects", async () => {
		const { backend, storage, manager, file } = await openSession();
		const worker = workerOf(backend, storage, file);
		await worker.started;
		const refusal = new Error("the store refused the scan");
		const scan = vi.spyOn(storage, "drainSessions").mockRejectedValue(refusal);
		const warn = vi.spyOn(logger, "warn");
		try {
			const close = closing(manager);
			try {
				await until(() => scan.mock.calls.length > 0, "the close reaching the refused scan");
				await nextTurn();
				expect(close.settled()).toBe(false);
			} finally {
				worker.release();
				await close.done;
			}
			expect(backend.files.get(worker.path)).toBe(WORKER_LINE);
			expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: refusal.message }));
		} finally {
			warn.mockRestore();
		}
	});

	it("logs a subagent's append refusal during the session scan", async () => {
		// The store refused the subagent's line while the close covered it, and the close holds the store's only
		// report of it, so the close may not end as if the line were saved. It rejects with the refusal: the refused
		// path, the store's error as its cause, at once. It once rejected with "gave up after 30000 ms" and the
		// parent's file, a deadline that never ran out on a path that refused nothing.
		const { backend, storage, manager, file } = await openSession();
		const worker = workerOf(backend, storage, file);
		await worker.started;
		const scan = vi.spyOn(storage, "drainSessions");
		const warn = vi.spyOn(logger, "warn");
		try {
			const close = closing(manager);
			let outcome: unknown;
			let tookMs = Number.NaN;
			try {
				// The close has finished draining its own file before it enters the scan.
				await until(() => scan.mock.calls.length > 0, "the close scanning the held append");
				expect(close.settled()).toBe(false);
				backend.failing = worker.path;
			} finally {
				const released = performance.now();
				worker.release();
				outcome = await close.done.then(
					() => "ended",
					(error: unknown) => error,
				);
				tookMs = performance.now() - released;
			}
			const refusal = outcome instanceof SessionCloseNotDrainedError ? outcome : undefined;
			expect(backend.refused).toBe(1);
			expect(warn).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ error: `the store refused a write to ${worker.path}` }),
			);
			expect({
				rejected: refusal !== undefined,
				refusedPaths: refusal?.refused?.paths ?? [],
				cause: refusal?.cause instanceof Error ? refusal.cause.message : undefined,
				gaveUp: refusal?.message.includes("gave up after") ?? true,
				inTime: tookMs < 5_000,
			}).toEqual({
				rejected: true,
				refusedPaths: [worker.path],
				cause: `the store refused a write to ${worker.path}`,
				gaveUp: false,
				inTime: true,
			});
		} finally {
			warn.mockRestore();
		}
	});
});

describe("a close while the store is still opening", () => {
	it("waits for a write that has not reserved its place yet, because it waits for the open", async () => {
		// If this regresses, a write called while a deferred store opens is invisible to the close's scan: the
		// scan reads every path as quiet, the close returns, and the line lands after it.
		const backend = new GatedBackend();
		backend.openHold = Promise.withResolvers<void>();
		const storage = new IndexedSessionStorage(backend);
		storage.openOnFirstUse();
		const file = "/sessions/opening.jsonl";
		const write = storage.writeTextAtomic(file, "a line nobody waits for\n");
		await nextTurn();
		let drained = false;
		const scan = storage
			.drainSessions?.(() => [file])
			.then(() => {
				drained = true;
			});
		expect(scan).toBeDefined();
		for (let turn = 0; turn < 10; turn++) await nextTurn();
		expect({ drained, stored: backend.files.has(file) }).toEqual({ drained: false, stored: false });
		backend.openHold.resolve();
		await write;
		await scan;
		expect({ drained, stored: backend.files.get(file) }).toEqual({
			drained: true,
			stored: "a line nobody waits for\n",
		});
	});

	it("waits for a session delete that has not reserved its places yet, because it waits for the open", async () => {
		// deleteSessionWithArtifacts must open before it can name the artifact keys it reserves, so it is the one
		// write path that still waits for the open first. If this regresses, a delete called while a deferred
		// store opens is invisible to the close's scan, and the session's rows go after the close returned.
		const backend = new GatedBackend();
		const file = "/sessions/deleted.jsonl";
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeTextAtomic(file, "a session to delete\n");
		expect(backend.files.has(file)).toBe(true);
		backend.openHold = Promise.withResolvers<void>();
		storage.openOnFirstUse();
		let deleted = false;
		const settled = (): void => {
			deleted = true;
		};
		// The re-open reloads an empty index, so the delete itself ends in ENOENT. What is under test is whether
		// the scan can return while the delete is in flight, so either outcome counts as settled.
		const remove = storage.deleteSessionWithArtifacts(file).then(settled, settled);
		await nextTurn();
		let drained = false;
		const scan = storage
			.drainSessions?.(() => [file])
			.then(() => {
				drained = true;
			});
		expect(scan).toBeDefined();
		for (let turn = 0; turn < 10; turn++) await nextTurn();
		expect({ drained, deleted }).toEqual({ drained: false, deleted: false });
		backend.openHold.resolve();
		await remove;
		await scan;
		expect({ drained, deleted }).toEqual({ drained: true, deleted: true });
	});
});

it("handles a queued append's open rejection while a rename waits for the same open", async () => {
	const source = `
		import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";

		const open = Promise.withResolvers();
		const started = Promise.withResolvers();
		const storage = new IndexedSessionStorage({
			init() {
				started.resolve();
				return open.promise;
			},
		});
		storage.openOnFirstUse();
		const a = "/sessions/a.jsonl";
		storage.openWriter(a).appendSync("queued before rename\\n");
		await started.promise;
		const rename = storage.rename(a, "/sessions/b.jsonl").catch(error => error);
		const drain = storage.drain().catch(error => error);
		const refusal = new Error("open refused");
		open.reject(refusal);
		const [renameError, drainError] = await Promise.all([rename, drain]);
		process.stdout.write(JSON.stringify({ rename: renameError?.message, drain: drainError?.message }));
	`;
	const child = Bun.spawn([process.execPath, "--eval", source], {
		cwd: `${import.meta.dir}/../..`,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(exit, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ rename: "open refused", drain: "open refused" });
});

it("waits for a subagent's append to the session left by a failed switch", async () => {
	const { backend, storage, manager, file } = await openSession();
	const target = "/sessions/b.jsonl";
	backend.failing = target;
	await expect(manager.setSessionFile(target)).rejects.toThrow(`the store refused a write to ${target}`);
	expect(manager.getSessionFile()).toBe(target);
	expect(backend.refused).toBe(1);
	expect(backend.files.has(target)).toBe(false);
	backend.failing = undefined;
	await manager.ensureOnDisk();
	const records = Bun.JSONL.parse(backend.files.get(target) ?? "");
	expect(records).toContainEqual(expect.objectContaining({ type: "session" }));

	const worker = workerOf(backend, storage, file);
	await worker.started;
	const scan = vi.spyOn(storage, "drainSessions");
	const close = closing(manager);
	try {
		await until(() => scan.mock.calls.length > 0, "the close reaching the session scan after a failed switch");
		await nextTurn();
		expect(close.settled()).toBe(false);
	} finally {
		worker.release();
		await close.done;
	}
	expect(backend.files.get(worker.path)).toBe(WORKER_LINE);
});
