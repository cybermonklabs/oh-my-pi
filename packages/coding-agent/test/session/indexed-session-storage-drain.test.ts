/**
 * Which failed queued writes a drain of an indexed session store (the base of the Redis and SQL stores)
 * reports. A failure is reported only to its own path's drain, also while no write has landed on the store
 * since it: a subagent's failed append on a store its parent shares does not fail the parent's flush or
 * close, and a session whose own writes all landed has lost nothing. A drain with no path reports every failure:
 * a single one as itself, several each with its path. The store names the path a failure was recorded under
 * (`refusalPath`); a close names each failure its drains took, with that path; a refusal that the drain of a session
 * the manager left takes reaches the manager's persistence observers as that transcript's (`LeftTranscriptWriteError`).
 * Also which queued writes a drain of one path and a session manager's close wait for. Last, what
 * `SessionManager.flushSyncThenConfirm()` promises a host that must know its entries are stored before it goes on.
 */
import { describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
// Namespace imports for what this change adds (`LeftTranscriptWriteError`, `SessionWriteRefusalsError`): on a tree
// without them the file still loads, so its rows read red one by one beside the rows that pass there.
import * as sessionManagerModule from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sessionStorageModule from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { nextTurn, until } from "../helpers/refusing-session-stores";

/**
 * An in-memory backend whose writes to `failing` fail while it is set, and whose appends to `held` wait for
 * `release()`. {@link hold} holds the appends and whole writes of further paths, each with a release of its own.
 */
class PathFailingBackend implements SessionStorageBackend {
	failing: string | undefined;
	/** Writes it failed. */
	refused = 0;
	/** Appends to this path wait until {@link release}. */
	held: string | undefined;
	/** Appends to `held` waiting now. */
	holding = 0;
	readonly #gate = Promise.withResolvers<void>();
	readonly #holds = new Map<string, { gate: PromiseWithResolvers<void>; waiting: number }>();
	readonly files = new Map<string, string>();

	#write(path: string): void {
		if (path !== this.failing) return;
		this.refused++;
		throw new Error(`the store refused a write to ${path}`);
	}

	/** Let the held appends land. */
	release(): void {
		this.held = undefined;
		this.#gate.resolve();
	}

	/** Hold the appends and whole writes of `path` until the returned `release()`; `waiting()` counts those that wait now. */
	hold(path: string): { waiting: () => number; release: () => void } {
		const hold = { gate: Promise.withResolvers<void>(), waiting: 0 };
		this.#holds.set(path, hold);
		return {
			waiting: () => hold.waiting,
			release: () => {
				this.#holds.delete(path);
				hold.gate.resolve();
			},
		};
	}

	init(): Promise<void> {
		return Promise.resolve();
	}

	loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		const mtimeMs = Date.now();
		return Promise.resolve(
			Array.from(this.files, ([path, text]) => ({ path, size: Buffer.byteLength(text), mtimeMs })),
		);
	}

	readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return Promise.resolve(text === undefined ? null : { text, title: undefined });
	}

	readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.files.get(path) ?? "");
		const suffix = suffixBytes > 0 ? bytes.subarray(-suffixBytes).toString() : "";
		return Promise.resolve([bytes.subarray(0, prefixBytes).toString(), suffix, undefined]);
	}

	async writeFull(path: string, content: string): Promise<void> {
		const held = this.#held(path);
		if (held) await held;
		this.#write(path);
		this.files.set(path, content);
	}

	async append(path: string, line: string): Promise<void> {
		if (path === this.held) {
			this.holding++;
			await this.#gate.promise;
			this.holding--;
		}
		const held = this.#held(path);
		if (held) await held;
		this.#write(path);
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}

	/** The wait of a write to `path` while {@link hold} holds it; `undefined` while it does not. */
	#held(path: string): Promise<void> | undefined {
		const hold = this.#holds.get(path);
		if (!hold) return undefined;
		hold.waiting++;
		return hold.gate.promise.then(() => {
			hold.waiting--;
		});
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

/**
 * An indexed store whose next drain of `refuseDrainOf` that runs while `refuseWhen()` holds rejects with `refusal` once
 * its own wait has ended, and, with `holdRefusal` set, once that has settled too (`refusalHeld` says it waits).
 */
class RefusingDrainStorage extends IndexedSessionStorage {
	refuseDrainOf: string | undefined;
	refusal: Error | undefined;
	refuseWhen: () => boolean = () => true;
	holdRefusal: Promise<void> | undefined;
	refusalHeld = false;

	override async drain(path?: string): Promise<void> {
		await super.drain(path);
		if (path === undefined || path !== this.refuseDrainOf || !this.refusal || !this.refuseWhen()) return;
		const refusal = this.refusal;
		this.refusal = undefined;
		if (this.holdRefusal) {
			this.refusalHeld = true;
			await this.holdRefusal;
		}
		throw refusal;
	}
}

/** `value[key]` when `value` is an object that has it. */
function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

/** The line a close writes for each failure its drains took (`SessionManager.close`). */
const CLOSE_REFUSAL_LINE = "The session store refused a write, maybe another session's, before a session closed";

/** The close's refusal lines `warn` saw: the path each names, whether it is the refused path, and the error. */
function closeRefusalLines(warn: Mock<typeof logger.warn>): Array<{ path: unknown; pathIs: unknown; error: unknown }> {
	return warn.mock.calls
		.filter(([message]) => message === CLOSE_REFUSAL_LINE)
		.map(([, details]) => ({
			path: field(details, "path"),
			pathIs: field(details, "pathIs"),
			error: field(details, "error"),
		}));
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

/** Whether `value` is an instance of the class `module` exports as `name` (false where the tree has no such class). */
function isExported(module: object, name: string, value: unknown): boolean {
	const exported = Reflect.get(module, name);
	return typeof exported === "function" && value instanceof exported;
}

/** The refused writes to a transcript it left that `manager` reports from now on, and the error lines it logs. */
function watchLeftReports(manager: SessionManager): {
	reported: () => Array<{ sessionFile: unknown; cause: unknown }>;
	logged: () => unknown[];
	stop: () => void;
} {
	const reports: Error[] = [];
	const unsubscribe = manager.onPersistenceError(error => {
		if (isExported(sessionManagerModule, "LeftTranscriptWriteError", error)) reports.push(error);
	});
	const error = vi.spyOn(logger, "error");
	return {
		reported: () =>
			reports.map(report => ({ sessionFile: field(report, "sessionFile"), cause: field(report.cause, "message") })),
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
	it("while no write has landed since a failure, still reports it only to its own path's drain", async () => {
		// If this regresses, the drain of every path reports another path's refused write while no write has landed
		// since it, so a session whose own writes all landed fails its flush or close with another session's failure.
		const { storage, a, b } = await storeWithRefusedAppend();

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

	// A review finding on E9 (a whole-store drain kept the first failure and cleared the rest): before the fix this
	// row failed, the drain rejecting with a's failure alone and b's reported nowhere.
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
		const failures = isExported(sessionStorageModule, "SessionWriteRefusalsError", error)
			? field(error, "failures")
			: undefined;
		expect({
			refused: backend.refused,
			named: Array.isArray(failures)
				? failures.map(failure => ({
						path: field(failure, "path"),
						error: field(field(failure, "error"), "message"),
					}))
				: undefined,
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

	it("names the path a failure was recorded under, for a drain with no path that reports it as itself", async () => {
		const { storage, a } = await storeWithRefusedAppend();

		const error = await storage.drain().then(
			() => undefined,
			(err: unknown) => err,
		);
		expect({
			reported: field(error, "message"),
			refusedOn: storage.refusalPath(error),
			neverRecorded: storage.refusalPath(new Error("never recorded")),
		}).toEqual({ reported: `the store refused a write to ${a}`, refusedOn: a, neverRecorded: undefined });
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

	// A drain inside the close's disk-work queue TAKES the failure it reports, and the queue resolves a lease-fence
	// refusal as nothing failed, so before the fix the close named it nowhere (the join's close drained under
	// `.catch(() => undefined)`). Its store cannot say whose refusal it was, so the line says the path is the one drained.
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

	// A store with no drainSessions: the parent's close drains the whole store, which takes the subagent's failure.
	// Before the fix the close named it under nobody; now under the subagent's path, as refused there.
	it("a close names another session's refusal its drain took under the session that was refused", async () => {
		const { backend, storage } = await indexedStore();
		Object.defineProperty(storage, "drainSessions", { value: undefined });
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

	// A fork and a new session drain the session they leave before they move, so a flush of the new file, which waits
	// for no write of a session left, still finds the writes the session made before the call landed. Green at the base
	// too: it guards that drain, which the per-path drain of a flush no longer stands in for.
	for (const operation of ["fork", "newSession"] as const) {
		it(`after a ${operation}, a flush returns once the writes to the session it left have landed`, async () => {
			const { backend, storage } = await indexedStore();
			const session = SessionManager.create("/cwd", "/sessions/main", storage);
			session.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
			session.appendMessage(assistant("the answer"));
			await session.flush();
			const file = session.getSessionFile() as string;
			// An append to the stored transcript: the first write of a session writes its whole body instead.
			const hold = backend.hold(file);
			session.appendMessage(assistant("the held answer"));
			const moving = operation === "fork" ? session.fork() : session.newSession();
			await until(() => hold.waiting() > 0, "the held write");
			// The write is let go 200 ms on, whatever the call and the flush do by then.
			const release = setTimeout(() => hold.release(), 200);
			try {
				await moving;
				await session.flush();
				expect({
					moved: session.getSessionFile() !== file,
					stored: backend.files.get(file)?.includes("the held answer") ?? false,
				}).toEqual({ moved: true, stored: true });
			} finally {
				clearTimeout(release);
				hold.release();
			}
			await session.close().catch(() => undefined);
		});
	}

	// A drain takes the refusal it reports out of the store's record, so the drain of the session a call left is the one
	// place that refusal can be said. Before the fix the switch drained it under `.catch(() => undefined)`, and nothing
	// said the left transcript lacks the write.
	for (const operation of ["switch", "fork", "newSession"] as const) {
		it(`after a ${operation}, a refusal the drain of the session it left takes is reported as that transcript's, and the call stands`, async () => {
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
			// Only a drain once the manager is in its new file: the join's switch and fork drain the session first, and a
			// refusal there is the call's (the call rejects, or the session's own persistence error reports it).
			storage.refuseWhen = () => manager.getSessionFile() !== left;
			const reports = watchLeftReports(manager);
			try {
				await leave(manager, operation, target);
				// A fork and a new session do not wait for the drain, and a flush waits for no write of a session left; a
				// close does.
				await manager.close();
				expect({
					moved: manager.getSessionFile() !== left,
					taken: storage.refusal === undefined,
					reported: reports.reported(),
					logged: reports.logged(),
				}).toEqual({
					moved: true,
					taken: true,
					reported: [{ sessionFile: left, cause: refusal.message }],
					logged: [left],
				});
			} finally {
				reports.stop();
			}
		});

		// Nobody may go untold: a write still queued when the call starts can refuse inside the call, which then
		// rejects with the refusal; one that refuses after the call has left reaches the drain of the session left,
		// which reports it (the row above).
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
				// A refusal after the call stays in the store's record until the drain of the session left takes it, which
				// a close waits for.
				await manager.close().catch(() => undefined);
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
		});
	}

	// A fork and a new session do not wait for the drain of the session they left, and a flush waits for no write of a
	// session left, so a close does: the refusal that drain takes is the last word on the left transcript, and a caller
	// that closed has heard it. Without that wait the close returned before the drain reported.
	for (const operation of ["fork", "newSession"] as const) {
		it(`after a ${operation}, a close returns once the drain of the session it left has reported its refusal`, async () => {
			const storage = new RefusingDrainStorage(new PathFailingBackend());
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage);
			manager.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
			manager.appendMessage(assistant("the answer"));
			await manager.flush();
			const left = manager.getSessionFile() as string;
			const refusal = new Error(`the store refused a write to ${left}`);
			const hold = Promise.withResolvers<void>();
			storage.refuseDrainOf = left;
			storage.refusal = refusal;
			storage.refuseWhen = () => manager.getSessionFile() !== left;
			storage.holdRefusal = hold.promise;
			const reports = watchLeftReports(manager);
			try {
				await leave(manager, operation, left);
				await until(() => storage.refusalHeld, "the held drain of the session left");
				let returned = false;
				const settling = manager.close().then(
					() => {
						returned = true;
					},
					() => {
						returned = true;
					},
				);
				// More turns than a call that waits for nothing takes.
				for (let turn = 0; turn < 200; turn++) await nextTurn();
				const returnedWhileHeld = returned;
				hold.resolve();
				await settling;
				expect({ returnedWhileHeld, reported: reports.reported() }).toEqual({
					returnedWhileHeld: false,
					reported: [{ sessionFile: left, cause: refusal.message }],
				});
			} finally {
				hold.resolve();
				reports.stop();
			}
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
				const lines = closeRefusalLines(warn).map(({ path, pathIs }) => ({ path, pathIs }));
				expect(lines).toEqual(paths.map(path => ({ path, pathIs: "refused" })));
			} finally {
				warn.mockRestore();
			}
		});
	}
});

describe("IndexedSessionStorage.drain of one path", () => {
	it("waits for that path's writes only, never for another path's write still on the wire", async () => {
		// If this regresses, a drain of one session waits until no session of the store has a write in flight. With
		// many sessions writing to one store, each write retried after the server ended it for idleness, that moment
		// need not come, and a read or an open that drains its own session never returns.
		const { backend, storage } = await indexedStore();
		const a = "/sessions/a.jsonl";
		const b = "/sessions/b.jsonl";
		await storage.writeTextAtomic(a, "a\n");
		await storage.writeTextAtomic(b, "b\n");
		backend.held = b;
		storage.openWriter(b).appendSync?.("b, held\n");
		await until(() => backend.holding > 0, "the append to b reaching the backend");
		await storage.openWriter(a).append("a, later\n");

		const settled = new Set<string>();
		const drainA = storage.drain(a).then(() => settled.add("a"));
		const drainB = storage.drain(b).then(() => settled.add("b"));
		const drainAll = storage.drain().then(() => settled.add("all"));
		try {
			await until(() => settled.has("a"), "the drain of a while b's append is on the wire");
			// b's own drain, and a drain of every path, still wait for b's append.
			await nextTurn();
			expect([...settled]).toEqual(["a"]);
		} finally {
			backend.release();
			await Promise.all([drainA, drainB, drainAll]);
		}
		expect([...settled].sort()).toEqual(["a", "all", "b"]);
		expect(backend.files.get(a)).toBe("a\na, later\n");
		expect(backend.files.get(b)).toBe("b\nb, held\n");
	});

	it("a session's flush returns while another session of the store has an append on the wire", async () => {
		// If this regresses, a session's flush waits until no session of the store has a write in flight. A
		// compaction awaits one (its entry patch flushes): on 2026-12-28 a compaction on a busy host waited 48
		// minutes for that moment among about 70 sessions writing to one SQL store.
		const { backend, storage } = await indexedStore();
		const child = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		child.appendMessage(assistant("the child's first answer"));
		await child.flush();
		const childFile = child.getSessionFile() as string;
		backend.held = childFile;
		child.appendMessage(assistant("the child's answer still on the wire"));
		await until(() => backend.holding > 0, "the child's append reaching the backend");

		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		let flushed = false;
		const flush = parent.flush().then(() => {
			flushed = true;
		});
		try {
			await until(() => flushed, "the parent's flush while the child's append is on the wire");
			expect(backend.holding).toBe(1);
		} finally {
			backend.release();
			await flush;
			await child.flush();
		}
		expect(backend.files.get(parent.getSessionFile() as string)).toContain("the parent's answer");
		expect(backend.files.get(childFile)).toContain("the child's answer still on the wire");
	});

	it("a session's close waits for its subagent's append on the wire", async () => {
		// If this regresses, a session of a store without claims (Redis) closes while a transcript under its artifacts
		// directory is still queued, and a process that exits after the close loses that write.
		const { backend, storage } = await indexedStore();
		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent's question", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent's answer"));
		await parent.flush();
		const child = `${(parent.getSessionFile() as string).slice(0, -".jsonl".length)}/Child.jsonl`;
		await storage.writeTextAtomic(child, "child\n");
		backend.held = child;
		storage.openWriter(child).appendSync?.("child, held\n");
		await until(() => backend.holding > 0, "the subagent's append reaching the backend");
		const atClose: (string | undefined)[] = [];
		const close = parent.close().then(() => atClose.push(backend.files.get(child)));
		// More turns than a close that waits for nothing takes.
		for (let turn = 0; turn < 200; turn++) await nextTurn();
		backend.release();
		await close;
		expect(atClose).toEqual(["child\nchild, held\n"]);
	});

	it("a close after dropSession returns while another session of the store has an append on the wire", async () => {
		// If this regresses, a manager whose current file dropSession deleted drains the whole store when it closes, and
		// waits for every other session's writes as the drain of every path does.
		const { backend, storage } = await indexedStore();
		const other = "/sessions/other.jsonl";
		await storage.writeTextAtomic(other, "other\n");
		const dropped = SessionManager.create("/cwd", "/sessions/main", storage);
		dropped.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		dropped.appendMessage(assistant("an answer"));
		await dropped.flush();
		const droppedFile = dropped.getSessionFile() as string;
		await dropped.dropSession(droppedFile);
		expect(dropped.getSessionFile()).toBeUndefined();

		backend.held = other;
		storage.openWriter(other).appendSync?.("other, held\n");
		await until(() => backend.holding > 0, "the other session's append reaching the backend");
		let closed = false;
		const close = dropped.close().then(() => {
			closed = true;
		});
		try {
			await until(() => closed, "the dropped session's close while another session's append is on the wire");
		} finally {
			backend.release();
			await close;
		}
		expect(backend.files.get(other)).toBe("other\nother, held\n");
	});

	it("an open returns while another session of the store has an append on the wire", async () => {
		// If this regresses, a subagent opens only once no session of the store has a write in flight.
		const { backend, storage } = await indexedStore();
		const other = "/sessions/other.jsonl";
		await storage.writeTextAtomic(other, "other\n");
		backend.held = other;
		storage.openWriter(other).appendSync?.("other, held\n");
		await until(() => backend.holding > 0, "the other session's append reaching the backend");
		let opened: SessionManager | undefined;
		const opening = SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		}).then(manager => {
			opened = manager;
		});
		try {
			await until(() => opened !== undefined, "the open while another session's append is on the wire");
		} finally {
			backend.release();
			await opening;
		}
		await opened?.close();
	});

	it("an open leaves another session's failed write to that session's drain", async () => {
		const { backend, storage } = await indexedStore();
		const other = "/sessions/other.jsonl";
		await storage.writeTextAtomic(other, "other\n");
		backend.failing = other;
		storage.openWriter(other).appendSync?.("other, refused\n");
		await until(() => backend.refused > 0, "the store refusing the other session's append");
		await storage.writeTextAtomic("/sessions/third.jsonl", "third\n");

		const opened = await SessionManager.open("/sessions/parent/Child.jsonl", undefined, storage, {
			initialCwd: "/cwd",
		});
		await expect(storage.drain(other)).rejects.toThrow(`the store refused a write to ${other}`);
		await opened.close();
	});

	it("a switch returns while another session of the store has an append on the wire", async () => {
		// If this regresses, a session switch waits for every path of the store before it returns, so a switch on a busy
		// store waits on writes that are not its own.
		const { backend, storage } = await indexedStore();
		const other = "/sessions/other.jsonl";
		await storage.writeTextAtomic(other, "other\n");
		const target = SessionManager.create("/cwd", "/sessions/target", storage);
		target.appendMessage({ role: "user", content: "the target's question", timestamp: Date.now() });
		target.appendMessage(assistant("the target's answer"));
		await target.flush();
		const targetFile = target.getSessionFile() as string;
		await target.close();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();

		backend.held = other;
		storage.openWriter(other).appendSync?.("other, held\n");
		await until(() => backend.holding > 0, "the other session's append reaching the backend");
		let switched = false;
		const switching = manager.setSessionFile(targetFile).then(() => {
			switched = true;
		});
		try {
			await until(() => switched, "the switch while another session's append is on the wire");
		} finally {
			backend.release();
			await switching;
		}
		expect(manager.getSessionFile()).toBe(targetFile);
		await manager.close();
	});
});

describe("SessionManager.close and the sessions its manager had", () => {
	const ANSWER = "the subagent's last line";

	/** A subagent's stored transcript whose next line, once queued, stays on the wire until `release()`. */
	interface HeldWorker {
		queue(): Promise<void>;
		release(): void;
		/** Whether the store has that line. */
		stored(): boolean;
	}

	/** A subagent of the session at `file`. */
	async function workerOf(
		backend: PathFailingBackend,
		storage: IndexedSessionStorage,
		file: string,
	): Promise<HeldWorker> {
		const worker = `${file.slice(0, -".jsonl".length)}/Worker.jsonl`;
		await storage.writeTextAtomic(worker, "worker\n");
		const { waiting, release } = backend.hold(worker);
		const queue = async () => {
			storage.openWriter(worker).appendSync?.(`${ANSWER}\n`);
			await until(() => waiting() > 0, "the subagent's append reaching the backend");
		};
		const stored = () => backend.files.get(worker) === `worker\n${ANSWER}\n`;
		return { queue, release, stored };
	}

	/** Give the manager's current session one turn, and wait until the store has it. */
	async function answered(manager: SessionManager): Promise<{ file: string; question: string }> {
		const question = manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
		manager.appendMessage(assistant("an answer"));
		await manager.flush();
		return { file: manager.getSessionFile() as string, question };
	}

	/** Start the manager's close. `returned()` reads whether it is over after more turns than one that waits for nothing takes. */
	function closing(manager: SessionManager) {
		let closed = false;
		const done = manager.close().then(() => {
			closed = true;
		});
		const returned = async () => {
			for (let turn = 0; turn < 400; turn++) await nextTurn();
			return closed;
		};
		return { done, returned };
	}

	const leaves: Array<{
		how: string;
		leave: (manager: SessionManager, question: string, target: string, copy: string) => unknown;
	}> = [
		{ how: "/new", leave: manager => manager.newSession() },
		{ how: "a fork", leave: manager => manager.fork() },
		{ how: "a branch", leave: (manager, question) => manager.createBranchedSession(question) },
		{ how: "a switch", leave: (manager, _question, target) => manager.setSessionFile(target) },
		{
			how: "a switch to another file of the same session",
			leave: async (manager, _question, _target, copy) => {
				const id = manager.getSessionId();
				await manager.setSessionFile(copy);
				expect(manager.getSessionId()).toBe(id);
			},
		},
	];
	for (const { how, leave } of leaves) {
		for (const when of ["open when", "queued after"] as const) {
			it(`waits for a subagent's write ${when} ${how} left its session, and a flush does not`, async () => {
				// If this regresses, a process that exits once its session closed loses the subagent's last lines: this
				// store has no claims whose release would wait for them.
				const { backend, storage } = await indexedStore();
				const other = SessionManager.create("/cwd", "/sessions/target", storage);
				const target = await answered(other);
				await other.close();
				const manager = SessionManager.create("/cwd", "/sessions/main", storage);
				const { file, question } = await answered(manager);
				const copy = "/sessions/main/copy.jsonl";
				await storage.writeTextAtomic(copy, backend.files.get(file) as string);
				const worker = await workerOf(backend, storage, file);
				let close: Promise<void> | undefined;
				try {
					if (when === "open when") await worker.queue();
					await leave(manager, question, target.file, copy);
					expect(manager.getSessionFile()).not.toBe(file);
					if (when === "queued after") await worker.queue();
					let flushed = false;
					const flush = answered(manager).then(() => {
						flushed = true;
					});
					await until(() => flushed, "the new session's flush while the left one's write is on the wire");
					await flush;
					const { done, returned } = closing(manager);
					close = done;
					expect(await returned()).toBe(false);
				} finally {
					worker.release();
					await close;
				}
				expect(worker.stored()).toBe(true);
			});
		}
	}

	const [FIRST, SECOND, CURRENT] = ["the session left first", "the session left second", "the current session"];
	for (const { held, later } of [
		{ held: CURRENT, later: FIRST },
		{ held: FIRST, later: CURRENT },
		{ held: SECOND, later: FIRST },
		{ held: FIRST, later: SECOND },
	]) {
		it(`waits for a write in ${later} that a subagent queues while the close waits for one in ${held}`, async () => {
			// If this regresses, the close looks at each session once: a subagent that still works queues a line after its
			// session's turn, and the process that exits after the close loses it.
			const { backend, storage } = await indexedStore();
			const manager = SessionManager.create("/cwd", "/sessions/main", storage);
			const workers = new Map<string, HeldWorker>();
			for (const session of [FIRST, SECOND, CURRENT]) {
				if (session !== FIRST) await manager.newSession();
				workers.set(session, await workerOf(backend, storage, (await answered(manager)).file));
			}
			const before = workers.get(held);
			const after = workers.get(later);
			if (!before || !after) throw new Error("a session has no subagent");
			let close: Promise<void> | undefined;
			try {
				await before.queue();
				const { done, returned } = closing(manager);
				close = done;
				expect(await returned()).toBe(false);
				await after.queue();
				before.release();
				expect(await returned()).toBe(false);
			} finally {
				before.release();
				after.release();
				await close;
			}
			expect([before.stored(), after.stored()]).toEqual([true, true]);
		});
	}

	for (const left of [false, true]) {
		it(`waits for a subagent's write under a session file named otherwise than by its id${left ? ", once the manager left it" : ""}`, async () => {
			// If this regresses, the subagents of a session resumed from a file such as `current.jsonl` are not found by
			// the session's id, and a process that exits after the close loses their last lines.
			const { backend, storage } = await indexedStore();
			const manager = await SessionManager.open("/sessions/current.jsonl", undefined, storage, {
				initialCwd: "/cwd",
			});
			const { file } = await answered(manager);
			expect(file).toBe("/sessions/current.jsonl");
			const worker = await workerOf(backend, storage, file);
			if (left) await manager.newSession();
			await worker.queue();
			const { done, returned } = closing(manager);
			try {
				expect(await returned()).toBe(false);
			} finally {
				worker.release();
				await done;
			}
			expect(worker.stored()).toBe(true);
		});
	}

	it("waits for a subagent's write under a branch that a restored state took back", async () => {
		// If this regresses, a branch that was rolled back is forgotten, and a process that exits after the close loses
		// what was still queued under it.
		const { backend, storage } = await indexedStore();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		const { file, question } = await answered(manager);
		const before = manager.captureState();
		const worker = await workerOf(backend, storage, manager.createBranchedSession(question) as string);
		await worker.queue();
		manager.restoreState(before);
		expect(manager.getSessionFile()).toBe(file);
		const { done, returned } = closing(manager);
		try {
			expect(await returned()).toBe(false);
		} finally {
			worker.release();
			await done;
		}
		expect(worker.stored()).toBe(true);
	});

	it("drains the whole of a store without drainSessions, and logs the failure that reports instead of failing", async () => {
		// If this regresses, a session on a user's storage module that has no `drainSessions`, and whose drain of a path
		// waits for that path alone, closes while its subagent's line is on the wire, or fails for another session's line,
		// or drops the only report that this line was refused.
		const { backend, storage } = await indexedStore();
		Object.defineProperty(storage, "drainSessions", { value: undefined });
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		const { file } = await answered(manager);
		const worker = await workerOf(backend, storage, file);
		const other = "/sessions/other.jsonl";
		backend.failing = other;
		storage.openWriter(other).appendSync?.("refused\n");
		await until(() => backend.refused > 0, "the other session's refused append");
		await nextTurn();
		backend.failing = undefined;
		// A write lands, so the failure counts against its own path alone.
		await storage.writeTextAtomic(other, "other\n");
		await worker.queue();
		const warn = vi.spyOn(logger, "warn");
		try {
			const { done, returned } = closing(manager);
			try {
				expect(await returned()).toBe(false);
			} finally {
				worker.release();
				await done;
			}
			expect(worker.stored()).toBe(true);
			expect(warn.mock.calls.map(([, context]) => context?.error)).toEqual([
				`the store refused a write to ${other}`,
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("returns while sessions it never had have writes on the wire", async () => {
		// If this regresses, a close waits for the other sessions of its store, and among many that write a moment with
		// nothing queued need not come.
		const { backend, storage } = await indexedStore();
		const manager = await SessionManager.open("/sessions/current.jsonl", undefined, storage, { initialCwd: "/cwd" });
		await answered(manager);
		await manager.newSession();
		await answered(manager);
		const other = SessionManager.create("/cwd", "/sessions/main", storage);
		const others = [
			await workerOf(backend, storage, "/sessions/current-2.jsonl"),
			await workerOf(backend, storage, (await answered(other)).file),
		];
		for (const worker of others) await worker.queue();
		const { done, returned } = closing(manager);
		try {
			expect(await returned()).toBe(true);
		} finally {
			for (const worker of others) worker.release();
			await done;
		}
		await other.close();
	});

	it("of a subagent returns while another subagent of its session has a write on the wire", async () => {
		// If this regresses, each subagent that ends waits for a moment in which its session and all its other subagents
		// write nothing, though each of them closes its own transcript.
		const { backend, storage } = await indexedStore();
		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		const { file } = await answered(parent);
		const sibling = await workerOf(backend, storage, file);
		const child = await SessionManager.open(`${file.slice(0, -".jsonl".length)}/Child.jsonl`, undefined, storage, {
			initialCwd: "/cwd",
		});
		await answered(child);
		await sibling.queue();
		const { done, returned } = closing(child);
		try {
			expect(await returned()).toBe(true);
		} finally {
			sibling.release();
			await done;
		}
		await parent.close();
	});

	it("leaves a failed write of a left session to that session's own drain", async () => {
		// If this regresses, the close takes the failure of a session that another manager has open by now, and that
		// manager's drain no longer reports that its line was refused.
		const { backend, storage } = await indexedStore();
		const manager = SessionManager.create("/cwd", "/sessions/main", storage);
		const { file } = await answered(manager);
		await manager.newSession();
		await answered(manager);
		backend.failing = file;
		storage.openWriter(file).appendSync?.("refused\n");
		await until(() => backend.refused > 0, "the refused append");
		await nextTurn();
		backend.failing = undefined;
		// A write lands, so the failure counts against its own path alone.
		await storage.writeTextAtomic("/sessions/other.jsonl", "other\n");

		await expect(manager.close()).resolves.toBeUndefined();
		await expect(storage.drain(file)).rejects.toThrow(`the store refused a write to ${file}`);
	});
});

describe("SessionManager.flushSyncThenConfirm", () => {
	/** A session on an indexed store, its first turn stored. */
	async function storedSession() {
		const { backend, storage } = await indexedStore();
		const session = SessionManager.create("/cwd", "/sessions/main", storage);
		session.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
		session.appendMessage(assistant("the first answer"));
		await session.flush();
		const file = session.getSessionFile() as string;
		return { backend, session, stored: () => backend.files.get(file) ?? "", file };
	}

	it("settles only once a store that queues its writes holds every entry", async () => {
		const { backend, session, stored, file } = await storedSession();
		const hold = backend.hold(file);
		session.appendMessage(assistant("the second answer"));
		let settled = false;
		const confirmed = session.flushSyncThenConfirm()?.then(() => {
			settled = true;
		});
		for (let turn = 0; turn < 20; turn++) await nextTurn();
		expect({ settled, stored: stored().includes("the second answer") }).toEqual({ settled: false, stored: false });

		hold.release();
		await confirmed;
		expect({ settled, stored: stored().includes("the second answer") }).toEqual({ settled: true, stored: true });
		await session.close();
	});

	it("rejects while the store lacks an entry, and settles once a later call stored it", async () => {
		const { backend, session, stored, file } = await storedSession();
		backend.failing = file;
		session.appendMessage(assistant("the refused answer"));
		await expect(Promise.try(() => session.flushSyncThenConfirm())).rejects.toThrow("the store refused a write");
		expect(stored()).not.toContain("the refused answer");

		backend.failing = undefined;
		await session.flushSyncThenConfirm();
		expect(stored()).toContain("the refused answer");
		await session.close();
	});

	for (const by of ["an append", "the session's first whole write"] as const) {
		it(`settles once ${by} stored the entries it was called with, while a later entry is still on the wire`, async () => {
			// If this regresses, the wait also covers what the session writes after the call, and a session that keeps
			// writing (a running turn, its subagents' reports) can hold it for as long as it writes.
			const { backend, storage } = await indexedStore();
			const session = SessionManager.create("/cwd", "/sessions/main", storage);
			const file = session.getSessionFile() as string;
			const stored = () => backend.files.get(file) ?? "";
			session.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
			if (by === "an append") {
				session.appendMessage(assistant("the first answer"));
				await session.flush();
			}
			let hold = backend.hold(file);
			session.appendMessage(assistant("the exit record"));
			await until(() => hold.waiting() > 0, "the exit record reaching the store");
			let settled = false;
			const confirmed = session.flushSyncThenConfirm()?.then(() => {
				settled = true;
			});
			session.appendMessage(assistant("a later report"));
			hold.release();
			hold = backend.hold(file);
			try {
				await until(() => settled || hold.waiting() > 0, "the later report reaching the store");
				for (let turn = 0; turn < 20 && !settled; turn++) await nextTurn();
				expect({
					settled,
					record: stored().includes("the exit record"),
					report: stored().includes("a later report"),
				}).toEqual({ settled: true, record: true, report: false });
			} finally {
				hold.release();
				await confirmed;
			}
			await session.close();
		});
	}

	it("rejects when the store refused an entry it was called with, though the session recorded more since", async () => {
		const { backend, session, file } = await storedSession();
		backend.failing = file;
		session.appendMessage(assistant("the refused exit record"));
		const confirmed = Promise.try(() => session.flushSyncThenConfirm());
		session.appendMessage(assistant("a later report"));
		await expect(confirmed).rejects.toThrow("the store refused a write");

		backend.failing = undefined;
		await session.close();
	});

	it("on a local file has written every entry when it returns, and gives back undefined", async () => {
		using dir = TempDir.createSync("@omp-flush-confirm-");
		const session = SessionManager.create(dir.path(), dir.join("sessions"));
		session.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
		session.appendMessage(assistant("the answer"));
		const confirmed = session.flushSyncThenConfirm();
		const stored = fs.readFileSync(session.getSessionFile() as string, "utf8");
		expect({ confirmed, question: stored.includes("the question"), answer: stored.includes("the answer") }).toEqual({
			confirmed: undefined,
			question: true,
			answer: true,
		});
		await session.close();
	});

	it("waits, also on a local file, for a copy that reads what its host wrote before it appends", async () => {
		using dir = TempDir.createSync("@omp-flush-confirm-");
		const host = SessionManager.create(dir.path(), dir.join("sessions"));
		host.appendMessage({ role: "user", content: "the question", timestamp: Date.now() });
		const answer = assistant("the answer");
		host.appendMessage(answer);
		await host.flush();
		const copy = host.cloneCurrentSession();
		answer.content = [{ type: "text", text: "the answer, edited by the host" }];
		await host.rewriteEntries();
		copy.appendMessage(assistant("the copy's late output"));
		await copy.flushSyncThenConfirm();
		const stored = fs.readFileSync(host.getSessionFile() as string, "utf8");
		expect({
			host: stored.includes("edited by the host"),
			copy: stored.includes("the copy's late output"),
		}).toEqual({
			host: true,
			copy: true,
		});
		await copy.close();
		await host.close();
	});
});

// The final whole-store drain of a close takes the refusals still on record, maybe of another session (a late write
// of a child). Each one reaches the caller through the manager's persistence observers as well as the log. The clean
// control shows the row's drain ran once and that a clean close tells the caller nothing.
for (const fails of [false, true]) {
	it(`a refusal consumed by the final close drain reaches the caller (${fails ? "refusal" : "clean control"})`, async () => {
		const { storage } = await indexedStore();
		Object.defineProperty(storage, "drainSessions", { value: undefined });
		const parent = SessionManager.create("/cwd", "/sessions/main", storage);
		parent.appendMessage({ role: "user", content: "the parent prompt", timestamp: Date.now() });
		parent.appendMessage(assistant("the parent answer"));
		await parent.flush();
		const path = "/sessions/parent/LateChild.jsonl";
		const refusal = new Error(`late write to ${path} refused`);
		const originalDrain = storage.drain.bind(storage);
		let scans = 0;
		Object.defineProperty(storage, "drain", {
			value: async (key: string | undefined) => {
				await originalDrain(key);
				if (key !== undefined) return;
				scans++;
				if (fails) throw new sessionStorageModule.SessionWriteRefusalsError([{ path, error: refusal }]);
			},
		});
		const observed: string[] = [];
		const unsubscribe = parent.onPersistenceError(error => observed.push(error.message));
		const warn = vi.spyOn(logger, "warn");
		try {
			const outcome = await parent.close().then(
				() => "clean",
				(error: Error) => error.message,
			);
			expect(scans).toBe(1);
			expect(closeRefusalLines(warn)).toEqual(fails ? [{ path, pathIs: "refused", error: refusal.message }] : []);
			expect([outcome, ...observed].some(message => message.includes(path))).toBe(fails);
		} finally {
			unsubscribe();
			warn.mockRestore();
		}
	});
}
