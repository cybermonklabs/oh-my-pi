/**
 * Which failed queued writes a drain of an indexed session store (the base of the Redis and SQL stores)
 * reports. A failure on one path is reported to the drain of every path while no write has landed on the
 * store since it: the store may be refusing every write (session-manager-close-drain-latch.test.ts holds a
 * session to that). Once a later write lands the store accepts writes, and the failure is reported only to
 * its own path's drain: a subagent's failed append on a store its parent shares does not fail the parent's
 * flush or close. A drain with no path reports every failure, each with its path. The store names the path a
 * failure was recorded under (`refusalPath`), and a close names each failure its drains took, with that path.
 */
import { describe, expect, it, type Mock, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { LeftTranscriptWriteError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { nextTurn, until } from "../helpers/refusing-session-stores";

/** An in-memory backend whose writes to `failing` fail while it is set. */
class PathFailingBackend implements SessionStorageBackend {
	failing: string | undefined;
	/** Writes it failed. */
	refused = 0;
	readonly files = new Map<string, string>();

	#write(path: string): void {
		if (path !== this.failing) return;
		this.refused++;
		throw new Error(`the store refused a write to ${path}`);
	}

	init(): Promise<void> {
		return Promise.resolve();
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

/** An in-memory backend whose writes to `holding` wait for `gate` while it is set. */
class PathHoldingBackend extends PathFailingBackend {
	holding: string | undefined;
	readonly gate = Promise.withResolvers<void>();
	/** Writes it held. */
	held = 0;

	async #hold(path: string): Promise<void> {
		if (path !== this.holding) return;
		this.held++;
		await this.gate.promise;
	}

	override async writeFull(path: string, content: string): Promise<void> {
		await this.#hold(path);
		return super.writeFull(path, content);
	}

	override async append(path: string, line: string): Promise<void> {
		await this.#hold(path);
		return super.append(path, line);
	}
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text", text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function indexedStore(): Promise<{ backend: PathFailingBackend; storage: IndexedSessionStorage }> {
	const backend = new PathFailingBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { backend, storage };
}

/** An indexed store whose next drain of `refuseDrainOf` rejects with `refusal` once its own wait has ended. */
class RefusingDrainStorage extends IndexedSessionStorage {
	refuseDrainOf: string | undefined;
	refusal: Error | undefined;

	override async drain(path?: string): Promise<void> {
		await super.drain(path);
		if (path === undefined || path !== this.refuseDrainOf || !this.refusal) return;
		const refusal = this.refusal;
		this.refusal = undefined;
		throw refusal;
	}
}

/** The line a close writes for each failure its drains took (`SessionManager.close`). */
const CLOSE_REFUSAL_LINE = "The session store refused a write, maybe another session's, before a session closed";

/** The close's refusal lines `warn` saw: the path each names, whether it is the refused path, and the error. */
function closeRefusalLines(warn: Mock<typeof logger.warn>): Array<{ path?: string; pathIs?: string; error?: string }> {
	return warn.mock.calls
		.filter(([message]) => message === CLOSE_REFUSAL_LINE)
		.map(([, details]) => {
			const { path, pathIs, error } = (details ?? {}) as { path?: string; pathIs?: string; error?: string };
			return { path, pathIs, error };
		});
}

/** A store holding `a` and `b`, after an append to `a` the store refused. */
async function storeWithRefusedAppend(): Promise<{
	backend: PathFailingBackend;
	storage: IndexedSessionStorage;
	a: string;
	b: string;
}> {
	const { backend, storage } = await indexedStore();
	const a = "/sessions/a.jsonl";
	const b = "/sessions/b.jsonl";
	await storage.writeTextAtomic(a, "a\n");
	await storage.writeTextAtomic(b, "b\n");
	backend.failing = a;
	const writer = storage.openWriter(a);
	writer.appendSync?.("refused\n");
	await writer.flush().catch(() => undefined);
	backend.failing = undefined;
	expect(backend.refused).toBe(1);
	return { backend, storage, a, b };
}

type Leave = "switch" | "fork" | "newSession";

/** A stored session other than the manager's, closed, for a switch to move to. */
async function storedSession(storage: IndexedSessionStorage): Promise<string> {
	const target = SessionManager.create("/cwd", "/sessions/target", storage);
	target.appendMessage({ role: "user", content: "the target's question", timestamp: Date.now() });
	target.appendMessage(assistant("the target's answer"));
	await target.close();
	return target.getSessionFile() as string;
}

/** Move `manager` off its session the way `operation` does; a switch moves to `target`. */
async function leave(manager: SessionManager, operation: Leave, target: string): Promise<void> {
	if (operation === "switch") await manager.setSessionFile(target);
	else if (operation === "fork") await manager.fork();
	else await manager.newSession();
}

/** `value[key]` when `value` is an object that has it. */
function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

/** The refused writes to a transcript it left that `manager` reports from now on, and the error lines it logs. */
function watchLeftReports(manager: SessionManager): {
	reported: () => Array<{ sessionFile: string; unwritten: number | undefined; cause: unknown }>;
	logged: () => unknown[];
	stop: () => void;
} {
	const reports: LeftTranscriptWriteError[] = [];
	const unsubscribe = manager.onPersistenceError(error => {
		if (error instanceof LeftTranscriptWriteError) reports.push(error);
	});
	const error = vi.spyOn(logger, "error");
	return {
		reported: () =>
			reports.map(report => ({
				sessionFile: report.sessionFile,
				unwritten: report.unwritten,
				cause: field(report.cause, "message"),
			})),
		logged: () =>
			error.mock.calls
				.filter(([message]) => message === "Session persistence error.")
				.map(([, details]) => field(details, "sessionFile")),
		stop: () => {
			unsubscribe();
			error.mockRestore();
		},
	};
}

describe("IndexedSessionStorage.drain", () => {
	it("while no write has landed since a failure, reports it to the drain of every path, once each", async () => {
		const { storage, a, b } = await storeWithRefusedAppend();

		await expect(storage.drain(b)).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain(b)).resolves.toBeUndefined();
		await expect(storage.drain(a)).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain(a)).resolves.toBeUndefined();
	});

	it("once a later write lands, reports a failure only to its own path's drain", async () => {
		const { storage, a, b } = await storeWithRefusedAppend();
		await storage.writeTextAtomic(b, "b, later\n");

		await expect(storage.drain(b)).resolves.toBeUndefined();
		await expect(storage.drain(a)).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain(a)).resolves.toBeUndefined();
	});

	it("a drain with no path reports a single failure as itself, once", async () => {
		const { storage, a, b } = await storeWithRefusedAppend();
		await storage.writeTextAtomic(b, "b, later\n");

		await expect(storage.drain()).rejects.toThrow(`the store refused a write to ${a}`);
		await expect(storage.drain()).resolves.toBeUndefined();
		await expect(storage.drain(a)).resolves.toBeUndefined();
	});

	// A review finding (a whole-store drain kept the first failure and cleared the rest): before the fix
	// this row failed, the drain rejecting with a's failure alone and b's reported nowhere.
	it("a drain with no path reports every failure, each with its path, once", async () => {
		const { backend, storage, a, b } = await storeWithRefusedAppend();
		backend.failing = b;
		const writer = storage.openWriter(b);
		writer.appendSync?.("refused too\n");
		await writer.flush().catch(() => undefined);
		backend.failing = undefined;

		const error = await storage.drain().then(
			() => undefined,
			(err: unknown) => err,
		);
		const failures = (error as { failures?: Array<{ path: string; error: Error }> } | undefined)?.failures;
		expect({
			refused: backend.refused,
			named: failures?.map(failure => ({ path: failure.path, error: failure.error.message })),
			again: await storage.drain().then(
				() => "resolved",
				() => "rejected",
			),
		}).toEqual({
			refused: 2,
			named: [
				{ path: a, error: `the store refused a write to ${a}` },
				{ path: b, error: `the store refused a write to ${b}` },
			],
			again: "resolved",
		});
	});

	it("names the path a failure was recorded under, for the drain of another path that reports it", async () => {
		const { storage, a, b } = await storeWithRefusedAppend();

		const error = await storage.drain(b).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect({
			reported: (error as Error | undefined)?.message,
			refusedOn: storage.refusalPath?.(error),
			neverRecorded: storage.refusalPath?.(new Error("never recorded")),
		}).toEqual({ reported: `the store refused a write to ${a}`, refusedOn: a, neverRecorded: undefined });
	});

	// Review findings on this member's copy of the close: a drain inside the close's disk-work queue
	// TAKES the failure it reports, and the queue resolves a lease-fence refusal as nothing failed, so before the
	// fix the close named it nowhere. Its store cannot say whose refusal it was, so the line says the path is
	// the one drained.
	it("a close names a lease-fence refusal its drain took inside the disk-work queue, as the path it drained", async () => {
		const storage = new RefusingDrainStorage(new PathFailingBackend());
		await storage.initialize();
		const session = SessionManager.create("/cwd", "/sessions/main", storage);
		session.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
		session.appendMessage(assistant("the answer"));
		await session.flush();
		const file = session.getSessionFile() as string;
		const refusal = new SessionLeaseLostError(file, session.getSessionId());
		storage.refuseDrainOf = file;
		storage.refusal = refusal;
		const warn = vi.spyOn(logger, "warn");
		try {
			await session.close().catch(() => undefined);
			expect({ taken: storage.refusal === undefined, named: closeRefusalLines(warn) }).toEqual({
				taken: true,
				named: [{ path: file, pathIs: "drained", error: refusal.message }],
			});
		} finally {
			warn.mockRestore();
		}
	});

	// The store-wide hint: with no write landed since a subagent's refusal, the parent's close drains its own key
	// and the store reports the subagent's failure there. Before the fix the close named it under nobody (the
	// latch logged it as the parent's own persistence error); now under the subagent's path, as refused there.
	it("a close names another session's refusal its drain took under the session that was refused", async () => {
		const { backend, storage } = await indexedStore();
		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		await parent.flush();
		const child = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		child.appendMessage(assistant("the child's first answer"));
		await child.flush();
		const childFile = child.getSessionFile() as string;
		backend.failing = childFile;
		child.appendMessage(assistant("the child's refused answer"));
		await until(() => backend.refused > 0, "the child's refused append");
		await nextTurn();
		backend.failing = undefined;
		const warn = vi.spyOn(logger, "warn");
		try {
			await parent.close().catch(() => undefined);
			expect(closeRefusalLines(warn)).toEqual([
				{ path: childFile, pathIs: "refused", error: `the store refused a write to ${childFile}` },
			]);
		} finally {
			warn.mockRestore();
		}
		await child.close().catch(() => undefined);
	});

	it("a parent's close lands when its own write landed after a subagent's refused append, and the subagent's own close still reports it", async () => {
		const { backend, storage } = await indexedStore();
		const child = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		child.appendMessage(assistant("the child's first answer"));
		await child.flush();
		backend.failing = child.getSessionFile();
		child.appendMessage(assistant("the child's refused answer"));
		// Let the refusal settle without any drain, which could take the child's failure: one event-loop
		// turn after the backend refused runs the store's handler for it.
		for (let turn = 0; turn < 1000 && backend.refused === 0; turn++)
			await new Promise(resolve => setImmediate(resolve));
		await new Promise(resolve => setImmediate(resolve));
		expect(backend.refused).toBeGreaterThan(0);

		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		await expect(parent.close()).resolves.toBeUndefined();
		expect(backend.files.has(parent.getSessionFile() as string)).toBe(true);

		await expect(child.close()).rejects.toThrow("the store refused a write");
		backend.failing = undefined;
	});

	it("a parent's exit wait after a size conflict leaves a subagent's refused append to the subagent's own drain", async () => {
		// If this regresses, the exit wait of a parent whose rewrite met another writer (flushSyncThenConfirm,
		// as a signalled exit records it) takes the failure of a subagent sharing the store: the subagent's
		// own drain no longer reports that its append failed.
		const { backend, storage } = await indexedStore();
		const child = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		child.appendMessage(assistant("the child's first answer"));
		await child.flush();
		const childFile = child.getSessionFile() as string;
		backend.failing = childFile;
		child.appendMessage(assistant("the child's refused answer"));
		// Let the refusal settle without any drain, which could take the child's failure: one event-loop
		// turn after the backend refused runs the store's handler for it.
		await until(() => backend.refused > 0, "the child's refused append");
		await nextTurn();

		// Another writer's body lands at the parent's path first, so the parent's own rewrite fails the
		// store's size check, and the child's failure counts only against the child's path from here on.
		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		await storage.writeTextAtomic(parent.getSessionFile() as string, "another writer's line\n");
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		await parent.flushSyncThenConfirm()?.catch(() => undefined);

		await expect(storage.drain(childFile)).rejects.toThrow(`the store refused a write to ${childFile}`);
		backend.failing = undefined;
	});

	// A drain of one path waits for that path alone, so the flush of the new file no longer covers the writes still
	// on their way to the session a fork or a new session left, as the store-wide drain before it did. Before the
	// fix the flush returned with the session's first write held, and a reader of the session left found nothing.
	for (const operation of ["fork", "newSession"] as const) {
		it(`after a ${operation}, a flush returns once the writes to the session it left have landed`, async () => {
			const backend = new PathHoldingBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const session = SessionManager.create("/cwd", "/sessions/main", storage);
			const file = session.getSessionFile() as string;
			backend.holding = file;
			session.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
			session.appendMessage(assistant("the held answer"));
			const moving = operation === "fork" ? session.fork() : session.newSession();
			await until(() => backend.held > 0, "the held write");
			// The write is let go 200 ms on, whatever the call and the flush do by then.
			const release = setTimeout(() => backend.gate.resolve(), 200);
			try {
				await moving;
				await session.flush();
				expect({
					moved: session.getSessionFile() !== file,
					stored: backend.files.get(file)?.includes("the held answer") ?? false,
				}).toEqual({ moved: true, stored: true });
			} finally {
				clearTimeout(release);
				backend.gate.resolve();
			}
			await session.close().catch(() => undefined);
		});
	}

	// A drain takes the refusal it reports out of the store's record, so the drain of the session a call left is the
	// one place that refusal can be said. Before the fix the switch drained it under `.catch(() => undefined)`, and
	// nothing said the left transcript lacks the write.
	for (const operation of ["switch", "fork", "newSession"] as const) {
		it(`after a ${operation}, a refusal the drain of the session it left takes is reported as that transcript's, with no count, and the call stands`, async () => {
			const storage = new RefusingDrainStorage(new PathFailingBackend());
			await storage.initialize();
			const target = await storedSession(storage);
			const manager = SessionManager.create("/cwd", "/sessions/main", storage);
			manager.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
			manager.appendMessage(assistant("the answer"));
			await manager.flush();
			const left = manager.getSessionFile() as string;
			const refusal = new Error(`the store refused a write to ${left}`);
			storage.refuseDrainOf = left;
			storage.refusal = refusal;
			const reports = watchLeftReports(manager);
			try {
				await leave(manager, operation, target);
				// A fork and a new session do not wait for the drain; a flush does.
				await manager.flush();
				expect({
					moved: manager.getSessionFile() !== left,
					taken: storage.refusal === undefined,
					reported: reports.reported(),
					logged: reports.logged(),
				}).toEqual({
					moved: true,
					taken: true,
					reported: [{ sessionFile: left, unwritten: undefined, cause: refusal.message }],
					logged: [left],
				});
			} finally {
				reports.stop();
			}
			await manager.close();
		});

		// A reader's probe (KN): nobody may go untold. A write still queued when the call starts can refuse inside the
		// call, which then rejects with the refusal; one that refuses after the call has left reaches the drain of
		// the session left, which reports it (the row above).
		it(`a write to the session a ${operation} leaves that the store refuses is told, by the call or by a report naming that transcript`, async () => {
			const { backend, storage } = await indexedStore();
			const target = await storedSession(storage);
			const manager = SessionManager.create("/cwd", "/sessions/main", storage);
			manager.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
			manager.appendMessage(assistant("the answer"));
			await manager.flush();
			const left = manager.getSessionFile() as string;
			const refusal = `the store refused a write to ${left}`;
			const reports = watchLeftReports(manager);
			try {
				backend.failing = left;
				manager.appendMessage(assistant("the refused answer"));
				const callError = await leave(manager, operation, target).then(
					() => undefined,
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
				await until(() => backend.refused > 0, "the refused write to the session left");
				// A refusal after the call stays in the store's record until the drain of the session left takes it.
				await manager.flush().catch(() => undefined);
				backend.failing = undefined;
				const refusals = reports.reported().filter(report => report.sessionFile === left);
				expect({
					stored: backend.files.get(left)?.includes("the refused answer") ?? false,
					told: (callError?.includes(refusal) ?? false) || refusals.some(report => report.cause === refusal),
				}).toEqual({ stored: false, told: true });
			} finally {
				reports.stop();
				backend.failing = undefined;
			}
			await manager.close().catch(() => undefined);
		});
	}

	// The store names the path of a refusal by the error it recorded. A backend that throws one error object for
	// writes to two paths records it under each, so each session's close must still name its own path.
	for (const shared of [false, true]) {
		it(`a close names its own refused path when the backend refused two sessions' writes with ${shared ? "one reused error object" : "two error objects"}`, async () => {
			const sharedFailure = new Error("the backend refused both writes");
			class Backend extends PathFailingBackend {
				readonly denied = new Set<string>();
				override async append(file: string, line: string): Promise<void> {
					if (this.denied.has(file)) throw shared ? sharedFailure : new Error("the backend refused both writes");
					return super.append(file, line);
				}
			}
			const backend = new Backend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const managers: SessionManager[] = [];
			for (const name of ["one", "two"]) {
				const manager = SessionManager.create("/cwd", `/sessions/${name}`, storage);
				manager.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
				manager.appendMessage(assistant("the answer"));
				await manager.flush();
				managers.push(manager);
			}
			const paths = managers.map(manager => manager.getSessionFile() as string);
			for (const file of paths) {
				backend.denied.add(file);
				const writer = storage.openWriter(file);
				writer.appendSync?.("refused\n");
				await writer.flush().catch(() => undefined);
				backend.denied.delete(file);
			}
			// A write that lands: each refusal now counts against its own path alone.
			await storage.writeTextAtomic("/sessions/healthy.jsonl", "healthy\n");
			const warn = vi.spyOn(logger, "warn");
			try {
				for (const manager of managers) await manager.close().catch(() => undefined);
				const lines = warn.mock.calls
					.filter(([message]) => message === CLOSE_REFUSAL_LINE)
					.map(([, details]) => ({ path: field(details, "path"), pathIs: field(details, "pathIs") }));
				expect(lines).toEqual(paths.map(path => ({ path, pathIs: "refused" })));
			} finally {
				warn.mockRestore();
			}
		});
	}
});
