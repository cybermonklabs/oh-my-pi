/**
 * A close names every write failure it takes out of the session store, under the path that was refused, and no
 * store wait goes unsaid or is said twice.
 *
 * Ported from the cross-model review's probe of the composed drain-close head (its cells "a recorded lease refusal
 * consumed inside close must be reported", "a store-wide hint must be reported under the failed key" and "the
 * whole-store fallback must report each failed key"), adapted to this store's `refusedWritePaths`. The rest are
 * this member's own: the control for whose a lease refusal is, the store that says its own waits, and the switch.
 */
import { expect, test, vi } from "bun:test";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	SESSION_WAIT,
	SessionCloseNotDrainedError,
	SessionManager,
	setSessionCloseDrainBoundMs,
	setSessionWaitSaysAfterMs,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { until } from "../helpers/refusing-session-stores";
import { HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const ownerId = "01a1f000-0000-7000-8000-0000000000c1";
const otherId = "01a1f000-0000-7000-8000-0000000000c2";
const root = "/close-review/owner.jsonl";
const sibling = "/close-review/other.jsonl";
const child = "/close-review/owner/child.jsonl";
/** The line a close writes for each failure it took, one per failure and path. */
const REFUSED = "The session store refused a write, maybe another session's, before a session closed";

async function fixture(file = root) {
	const backend = new HeldBackend(() => false);
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(file, transcript(ownerId, "original"));
	const manager = await SessionManager.open(file, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	return { backend, storage, manager };
}

function capture() {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const error = vi.spyOn(logger, "error").mockImplementation(() => {});
	return {
		rows: () => [...warn.mock.calls, ...error.mock.calls] as unknown[][],
		restore() {
			warn.mockRestore();
			error.mockRestore();
		},
	};
}

/** The close's refusal lines that carry `message`, with the path each names. */
function refusedLines(rows: unknown[][], message: string): { path?: string; error?: string }[] {
	return rows
		.filter(([line, fields]) => line === REFUSED && JSON.stringify(fields).includes(message))
		.map(([, fields]) => fields as { path?: string; error?: string });
}

test("a recorded lease refusal consumed inside close is reported", async () => {
	const { backend, storage, manager } = await fixture();
	const fence = new SessionLeaseLostError(root, ownerId);
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === root && body.includes("fence-write")) throw fence;
		await write(file, body);
	};
	// A raw write nobody confirms: its fence refusal has no owner, so it stays for the drains.
	storage.writeTextSync(root, "fence-write\n");
	await until(() => storage.refusedWritePaths().includes(root), "an accepted raw write was fenced");
	const logs = capture();
	try {
		// The close's first drain of the file it closes runs in the manager's disk-work queue, which resolves a
		// lease fence's refusal as nothing. The drain has TAKEN it out of the store by then, so it is named here
		// or nowhere.
		await manager.close().catch(() => undefined);
		const named = refusedLines(logs.rows(), fence.message);
		console.log(JSON.stringify({ after: storage.refusedWritePaths(), named }));
		expect(named.map(line => line.path)).toEqual([root]);
	} finally {
		logs.restore();
	}
});

test("a lease refusal a confirmWrites caller took stays with that caller", async () => {
	const { backend, storage, manager } = await fixture();
	const unowned = new SessionLeaseLostError(sibling, otherId);
	const owned = new SessionLeaseLostError(root, ownerId);
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === sibling && body.includes("fence-unowned")) throw unowned;
		if (file === root && body.includes("fence-owned")) throw owned;
		await write(file, body);
	};
	try {
		// The control: a raw write nobody confirms keeps its refusal for the drains.
		storage.writeTextSync(sibling, "fence-unowned\n");
		// A raw write its caller confirms: the caller hears the refusal, and it is that caller's, as a writer's
		// own refusal is the writer's. Recorded for the drains as well, the close of the session that owns the
		// file would report a refusal its caller already handled.
		storage.writeTextSync(root, "fence-owned\n");
		const heard = await storage.confirmWrites(root).then(
			() => undefined,
			(error: unknown) => error,
		);
		await until(() => storage.refusedWritePaths().length > 0, "the unowned refusal was recorded");
		expect({ heard: heard === owned, recorded: storage.refusedWritePaths() }).toEqual({
			heard: true,
			recorded: [sibling],
		});
	} finally {
		await manager.close().catch(() => undefined);
	}
});

test("a store-wide hint is reported under the failed key", async () => {
	const { backend, storage, manager } = await fixture();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === child) throw new Error("unique-off-root-refusal");
		await write(file, body);
	};
	storage.writeTextSync(child, "child raw write\n");
	await until(() => storage.refusedWritePaths().length === 1, "child raw write refused");
	const logs = capture();
	try {
		// The close's drain of its own file reports the child's failure as the store-wide hint. Reported under
		// the key the close drained, it named a session that had refused nothing.
		await manager.close().catch(() => undefined);
		const named = refusedLines(logs.rows(), "unique-off-root-refusal");
		console.log(JSON.stringify({ storedPath: storage.refusedWritePaths(), named }));
		expect(named.map(line => line.path)).toEqual([child]);
	} finally {
		logs.restore();
	}
});

test("the whole-store fallback reports each failed key", async () => {
	const { backend, storage, manager } = await fixture();
	const failA = "/close-review/a/child.jsonl";
	const failB = "/close-review/b/child.jsonl";
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === failA || file === failB) throw new Error(`failure for ${file}`);
		await write(file, body);
	};
	// No session scan: the close drains the whole store, and that drain clears the store's record.
	Object.defineProperty(storage, "drainSessions", { value: undefined });
	storage.writeTextSync(failA, "accepted A\n");
	storage.writeTextSync(failB, "accepted B\n");
	await until(() => storage.refusedWritePaths().length === 2, "two accepted writes failed");
	const logs = capture();
	try {
		await manager.close().catch(() => undefined);
		const namesA = refusedLines(logs.rows(), `failure for ${failA}`).map(line => line.path);
		const namesB = refusedLines(logs.rows(), `failure for ${failB}`).map(line => line.path);
		console.log(JSON.stringify({ after: storage.refusedWritePaths(), namesA, namesB }));
		expect({ namesA, namesB }).toEqual({ namesA: [failA], namesB: [failB] });
		// Taken, so the store holds neither any more: the close's lines are the only record.
		expect(storage.refusedWritePaths()).toEqual([]);
	} finally {
		logs.restore();
	}
});

test("the whole-store drain reports a second failure on a path that already held one", async () => {
	const backend = new HeldBackend(() => false);
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const held = "/close-review/held/child.jsonl";
	const landing = "/close-review/landing.jsonl";
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === held && body.includes("first")) throw new Error("the first refusal on the held path");
		if (file === held && body.includes("second")) throw new Error("the second refusal on the held path");
		await write(file, body);
	};
	storage.writeTextSync(held, "first\n");
	await until(() => storage.refusedWritePaths().includes(held), "the first write was refused");
	// A write that lands: the store accepts writes again, so the next failure is a hint of its own.
	storage.writeTextSync(landing, "lands\n");
	await storage.confirmWrites(landing);
	// The path's record still holds the first failure, so the second is kept only as the store-wide hint.
	storage.writeTextSync(held, "second\n");
	await storage.confirmWrites(held).catch(() => undefined);
	const outcome = await storage.drain().then(
		() => "clean",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	console.log(JSON.stringify({ outcome, after: storage.refusedWritePaths() }));
	// The drain clears the record: a failure it does not report here is reported nowhere.
	expect(outcome).toContain("the first refusal on the held path");
	expect(outcome).toContain("the second refusal on the held path");
});

test("a close whose session scan outlives the close's bound names the covered path still being written", async () => {
	const held = "a worker write that is never let go";
	const backend = new HeldBackend(held);
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(root, transcript(ownerId, "original"));
	const manager = await SessionManager.open(root, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	const worker = "/close-review/owner/Busy.jsonl";
	// A scan of another store's making may ignore the bound it is given: the close's own race is what ends it, and
	// it is the close, not the scan, that names what was still being written.
	const scan = storage.drainSessions.bind(storage);
	storage.drainSessions = (files, options) => scan(files, { ...options, boundMs: undefined });
	const pending = storage.writeText(worker, `${held}\n`).catch(() => undefined);
	await backend.issued.promise;
	setSessionCloseDrainBoundMs(300);
	try {
		const failure = await manager.close().then(
			() => undefined,
			(error: unknown) => error,
		);
		const paths = failure instanceof SessionCloseNotDrainedError ? failure.paths : [];
		console.log(JSON.stringify({ failure: String(failure), paths }));
		expect(failure).toBeInstanceOf(SessionCloseNotDrainedError);
		expect(paths).toContain(worker);
	} finally {
		setSessionCloseDrainBoundMs(undefined);
		backend.release();
		await pending;
	}
});

for (const declares of [true, false]) {
	test(`a close waiting in a store's session scan is logged ${declares ? "by the store alone" : "by the close"} and told to the user`, async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		class ScanningStore extends MemorySessionStorage {
			readonly saysOwnWaits = declares ? ({ drainSessions: true } as const) : undefined;
			async drainSessions(): Promise<readonly string[]> {
				entered.resolve();
				await gate.promise;
				return [];
			}
		}
		const store = new ScanningStore();
		await store.writeText(root, transcript(ownerId, "original"));
		const manager = await SessionManager.open(root, undefined, store, {
			initialCwd: "/project",
			suppressBreadcrumb: true,
		});
		const notices: string[] = [];
		manager.onWaitNotice(line => notices.push(line));
		setSessionWaitSaysAfterMs(20);
		const logs = capture();
		const closing = manager.close().catch(() => undefined);
		try {
			await entered.promise;
			const told = notices.length;
			const logged = logs.rows().length;
			// Real time: the close says its waits on a timer.
			const deadline = Date.now() + 3_000;
			while (notices.length <= told + 1 && Date.now() < deadline) await Bun.sleep(10);
			const scanLines = logs
				.rows()
				.slice(logged)
				.filter(
					([line, fields]) =>
						line === "A session is still waiting for the session store" &&
						String((fields as { wait?: unknown } | undefined)?.wait).startsWith(SESSION_WAIT.sessionScan),
				);
			console.log(JSON.stringify({ declares, toldInScan: notices.length - told, scanLines: scanLines.length }));
			// The user hears the wait either way: no store line reaches the user.
			expect(notices.length).toBeGreaterThan(told);
			// The log has it once: from the store when the store says that operation, else from the close.
			expect(scanLines.length > 0).toBe(!declares);
		} finally {
			gate.resolve();
			await closing;
			logs.restore();
			setSessionWaitSaysAfterMs(undefined);
		}
	}, 10_000);
}

test("a switch names a write failure it took from the session it left", async () => {
	const { backend, storage, manager } = await fixture();
	await storage.writeText(sibling, transcript(otherId, "other"));
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === root && body.includes("left-raw")) throw new Error("left-session-refusal");
		await write(file, body);
	};
	storage.writeTextSync(root, "left-raw\n");
	await until(() => storage.refusedWritePaths().includes(root), "a raw write to the session left was refused");
	const logs = capture();
	try {
		// The switch drains the file it leaves, and that drain TAKES the failure: this manager has gone on in
		// another session and latches nothing of the one it left, so the line is the failure's only record.
		await manager.setSessionFile(sibling);
		const named = logs
			.rows()
			.filter(
				([line, fields]) =>
					line === "A switch took a write failure out of the session store for a session it left" &&
					JSON.stringify(fields).includes("left-session-refusal"),
			)
			.map(([, fields]) => (fields as { path?: string }).path);
		console.log(JSON.stringify({ after: storage.refusedWritePaths(), named }));
		expect(named).toEqual([root]);
	} finally {
		logs.restore();
		await manager.close().catch(() => undefined);
	}
});

/** The first write of `target` waits at the backend until the row lands or refuses it; later writes go through. */
function holdFirstWrite(backend: HeldBackend, target: string) {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	gate.promise.catch(() => undefined);
	let first = true;
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === target && first) {
			first = false;
			entered.resolve();
			await gate.promise;
		}
		await write(file, body);
	};
	return { entered: entered.promise, land: () => gate.resolve(), refuse: (failure: Error) => gate.reject(failure) };
}

/** Each write of the `targets` waits at the backend until the row lets it go. */
function holdWrites(backend: HeldBackend, targets: readonly string[]) {
	const pending = new Map(targets.map(target => [target, Promise.withResolvers<void>()]));
	const entered = new Map(targets.map(target => [target, Promise.withResolvers<void>()]));
	for (const gate of pending.values()) gate.promise.catch(() => undefined);
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		entered.get(file)?.resolve();
		await pending.get(file)?.promise;
		await write(file, body);
	};
	const gateOf = (target: string) => {
		const gate = pending.get(target);
		if (!gate) throw new Error(`no gate on ${target}`);
		return gate;
	};
	return {
		entered: (target: string) => entered.get(target)?.promise ?? Promise.reject(new Error(`no gate on ${target}`)),
		land: (target: string) => gateOf(target).resolve(),
		refuse: (target: string, failure: Error) => gateOf(target).reject(failure),
		landAll: () => {
			for (const gate of pending.values()) gate.resolve();
		},
	};
}

/**
 * The store's session scan, watched: `entered` resolves once a close calls it, and with `unbounded` the scan ignores
 * the bound it is given, so it outlives the close that started it, as a scan of another store's making may.
 */
function watchScan(storage: IndexedSessionStorage, unbounded: boolean) {
	const entered = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<unknown>();
	const scan = storage.drainSessions.bind(storage);
	storage.drainSessions = (files, options) => {
		entered.resolve();
		const result = scan(files, unbounded ? { ...options, boundMs: undefined } : options);
		void result.then(finished.resolve, finished.resolve);
		return result;
	};
	return { entered: entered.promise, finished: finished.promise };
}

function outcomeOf(work: Promise<void>): Promise<unknown> {
	return work.then(
		() => "ended",
		(error: unknown) => error,
	);
}

/**
 * What a close's or a flush's rejection says, read by field: a row reads no export a store before this change
 * lacked, so it runs, and fails, there too.
 */
function said(error: unknown): {
	kind: string;
	paths?: string[];
	refusedPaths?: string[];
	timedOut?: boolean;
	cause?: string;
	message?: string;
} {
	if (!(error instanceof Error)) return { kind: String(error) };
	const refused: object =
		"refused" in error && error.refused !== null && typeof error.refused === "object" ? error.refused : {};
	return {
		kind: error.constructor.name,
		paths: "paths" in error ? namesIn(error.paths) : [],
		refusedPaths: "paths" in refused ? namesIn(refused.paths) : [],
		timedOut: error.message.includes("gave up after"),
		cause: error.cause instanceof Error ? error.cause.message : undefined,
		message: error.message,
	};
}

/** The paths `value` lists, when it is a list. */
function namesIn(value: unknown): string[] {
	return Array.isArray(value) ? value.map(String) : [];
}

const worker = "/close-review/owner/Worker.jsonl";
const REFUSED_LINE = "the worker's line the store refuses\n";

/** A manager whose first close took the store's refusal of the worker's line in time: the scan let it go. */
async function refusedInTime() {
	const made = await fixture();
	const gate = holdFirstWrite(made.backend, worker);
	const scan = watchScan(made.storage, false);
	const failure = new Error("the store refused the worker's line");
	made.storage.writeTextSync(worker, REFUSED_LINE);
	await gate.entered;
	const closing = outcomeOf(made.manager.close());
	await scan.entered;
	gate.refuse(failure);
	const first = said(await closing);
	return { ...made, failure, first };
}

// A refusal is not a wait that ran out, and a close or a flush that answered success after one said the line was
// saved while the store held it nowhere. The store reports a failure once, to the scan that takes it, so the
// manager keeps it and refuses with it until that write lands.
test("a refusal a close's scan takes in time is said as the store's refusal, and every later close and flush refuses with it", async () => {
	setSessionCloseDrainBoundMs(5_000);
	const logs = capture();
	try {
		const { backend, storage, manager, failure, first } = await refusedInTime();
		// An unrelated write lands between: it clears the store-wide hint, so only the manager's record can refuse.
		await storage.writeText(sibling, transcript(otherId, "lands between"));
		const second = said(await outcomeOf(manager.close()));
		const third = said(await outcomeOf(manager.close()));
		const flushed = said(await outcomeOf(manager.flush()));
		console.log(JSON.stringify({ first, second, third, flushed }));
		expect(backend.files.has(worker)).toBe(false);
		expect(first).toMatchObject({
			kind: "SessionCloseNotDrainedError",
			refusedPaths: [worker],
			timedOut: false,
			cause: failure.message,
		});
		expect(first.paths).toContain(worker);
		expect(first.message).toContain(`refused a write on ${worker}: ${failure.message}`);
		for (const later of [second, third]) {
			expect(later).toMatchObject({
				kind: "SessionCloseNotDrainedError",
				refusedPaths: [worker],
				timedOut: false,
				cause: failure.message,
			});
		}
		expect(flushed).toMatchObject({
			kind: "SessionFlushNotDrainedError",
			refusedPaths: [worker],
			timedOut: false,
			cause: failure.message,
		});
	} finally {
		logs.restore();
		setSessionCloseDrainBoundMs(undefined);
	}
});

test("control: a write still held at the close's bound is said as a wait that ran out, and once it lands a close and a flush end", async () => {
	const { backend, storage, manager } = await fixture();
	const gate = holdFirstWrite(backend, worker);
	setSessionCloseDrainBoundMs(300);
	const logs = capture();
	try {
		storage.writeTextSync(worker, REFUSED_LINE);
		await gate.entered;
		const first = said(await outcomeOf(manager.close()));
		gate.land();
		await until(() => backend.files.has(worker), "the held line landed");
		const second = await outcomeOf(manager.close());
		const flushed = await outcomeOf(manager.flush());
		console.log(JSON.stringify({ first, second: String(second), flushed: String(flushed) }));
		expect(first).toMatchObject({ kind: "SessionCloseNotDrainedError", refusedPaths: [], timedOut: true });
		expect(first.message).toContain("gave up after 300 ms");
		expect({ second, flushed }).toEqual({ second: "ended", flushed: "ended" });
	} finally {
		gate.land();
		logs.restore();
		setSessionCloseDrainBoundMs(undefined);
	}
});

// The refused write is made good only by a write that carries what it carried: its own lines appended again, or
// the body sent whole once more with them. A later append of OTHER lines lands on the same path and holds none of
// them, and a close that took that landing for the refused write's answered success on a line stored nowhere.
for (const resend of ["append", "whole"] as const) {
	test(`a refused write is made good only by a write that carries it (${resend === "append" ? "an append of another line lands: still refused" : "control: the body with the refused line, sent whole again, lands"})`, async () => {
		setSessionCloseDrainBoundMs(5_000);
		const logs = capture();
		try {
			const { backend, storage, manager, first } = await refusedInTime();
			const later = "a later line of the worker\n";
			if (resend === "append") {
				const writer = storage.openWriter(worker, { flags: "a" });
				await writer.append(later);
				await writer.flush();
				await writer.close();
			} else {
				storage.writeTextSync(worker, `${REFUSED_LINE}${later}`);
				await storage.drain(worker);
			}
			const landed = backend.files.get(worker);
			const second = said(await outcomeOf(manager.close()));
			const flushed = said(await outcomeOf(manager.flush()));
			console.log(JSON.stringify({ resend, first, landed, second, flushed }));
			expect(first).toMatchObject({ kind: "SessionCloseNotDrainedError", refusedPaths: [worker] });
			if (resend === "append") {
				expect(landed).toBe(later);
				expect(second).toMatchObject({ kind: "SessionCloseNotDrainedError", refusedPaths: [worker] });
				expect(flushed).toMatchObject({ kind: "SessionFlushNotDrainedError", refusedPaths: [worker] });
			} else {
				expect(landed).toBe(`${REFUSED_LINE}${later}`);
				expect({ second, flushed }).toEqual({ second: { kind: "ended" }, flushed: { kind: "ended" } });
			}
		} finally {
			logs.restore();
			setSessionCloseDrainBoundMs(undefined);
		}
	});
}

const workerA = "/close-review/owner/worker-a.jsonl";
const workerB = "/close-review/owner/worker-b.jsonl";
const unrelated = "/close-review/other/worker.jsonl";

// A refusal the scan takes AFTER the close that started it returned: the close's bound ran out first and the scan
// went on. The close can tell nobody now and the store no longer holds the failure, so the manager keeps it, and
// every later close and flush refuses with it, also after an unrelated write lands. The control lets the write land.
for (const refuses of [false, true]) {
	test(`a raw subagent write that ${refuses ? "the store refuses after the close's bound is kept: later closes and the flush refuse" : "lands after the close's bound lets the next close end (control)"}`, async () => {
		const { backend, storage, manager } = await fixture();
		const gates = holdWrites(backend, [workerA]);
		const scan = watchScan(storage, true);
		const failure = new Error("a raw worker write refused after the close's bound");
		const logs = capture();
		setSessionCloseDrainBoundMs(300);
		try {
			storage.writeTextSync(workerA, "raw worker body\n");
			await gates.entered(workerA);
			const closing = outcomeOf(manager.close());
			await scan.entered;
			const first = said(await closing);
			expect(first.kind).toBe("SessionCloseNotDrainedError");
			expect(backend.files.has(workerA)).toBe(false);
			if (refuses) gates.refuse(workerA, failure);
			else gates.land(workerA);
			const scanned = await scan.finished;
			await storage.writeText(unrelated, "an independent write that lands\n");
			expect(backend.files.get(unrelated)).toBe("an independent write that lands\n");
			expect(storage.refusedWritePaths()).toEqual([]);
			const second = said(await outcomeOf(manager.close()));
			// A third close only after a refusing second one: after a close that ended, the manager is closed.
			const third = refuses ? said(await outcomeOf(manager.close())) : { kind: "not run" };
			const flushed = said(await outcomeOf(manager.flush()));
			const heard = logs.rows().some(row => JSON.stringify(row).includes(failure.message));
			console.log(JSON.stringify({ refuses, first, scanned: String(scanned), second, third, flushed, heard }));
			if (refuses) {
				expect(String(scanned)).toContain(failure.message);
				expect(backend.files.has(workerA)).toBe(false);
				for (const later of [second, third]) {
					expect(later).toMatchObject({ kind: "SessionCloseNotDrainedError", cause: failure.message });
					expect(later.paths).toContain(workerA);
				}
				expect(flushed).toMatchObject({ kind: "SessionFlushNotDrainedError", cause: failure.message });
				expect(flushed.paths).toContain(workerA);
				expect(heard).toBe(true);
			} else {
				expect(scanned).toEqual([]);
				expect(backend.files.get(workerA)).toBe("raw worker body\n");
				expect({ second, third, flushed, heard }).toEqual({
					second: { kind: "ended" },
					third: { kind: "not run" },
					flushed: { kind: "ended" },
					heard: false,
				});
			}
		} finally {
			gates.landAll();
			await storage.drain().catch(() => undefined);
			logs.restore();
			setSessionCloseDrainBoundMs(undefined);
		}
	});
}

// A second close names what holds the session NOW. The first close's write landed since; a new one holds it, and a
// refusal that named the first close's paths sent an operator to a file whose writes had all landed.
for (const landsDuringScan of [true, false]) {
	test(`a second close ${landsDuringScan ? "ends once the write its rescan found lands (control)" : "names the path that holds it now, not the first close's"}`, async () => {
		const { backend, storage, manager } = await fixture();
		const gates = holdWrites(backend, [workerA, workerB]);
		const firstWrite = storage.writeText(workerA, "first worker body\n");
		setSessionCloseDrainBoundMs(300);
		try {
			await gates.entered(workerA);
			const first = said(await outcomeOf(manager.close()));
			expect(first.kind).toBe("SessionCloseNotDrainedError");
			expect(first.paths).toContain(workerA);
			gates.land(workerA);
			await firstWrite;
			const secondWrite = storage.writeText(workerB, "second worker body\n");
			await gates.entered(workerB);
			const scan = watchScan(storage, false);
			const closing = outcomeOf(manager.close());
			await scan.entered;
			if (landsDuringScan) gates.land(workerB);
			const second = said(await closing);
			console.log(JSON.stringify({ landsDuringScan, first: first.paths, second }));
			if (landsDuringScan) {
				expect(second).toEqual({ kind: "ended" });
				expect(backend.files.get(workerB)).toBe("second worker body\n");
			} else {
				expect(second.kind).toBe("SessionCloseNotDrainedError");
				expect(second.paths).toContain(workerB);
				expect(second.paths).not.toContain(workerA);
				gates.land(workerB);
				await secondWrite;
				expect(await outcomeOf(manager.close())).toBe("ended");
			}
		} finally {
			gates.landAll();
			await storage.drain().catch(() => undefined);
			setSessionCloseDrainBoundMs(undefined);
		}
	});
}

// A close whose bound ran out before its scan answered names the covered paths still being written, found by the
// scan's own rule: two held subagent transcripts are named, and an unrelated held write is not.
test("a close that ran out before its scan answered names each held subagent path and no unrelated one", async () => {
	const { backend, storage, manager } = await fixture();
	const gates = holdWrites(backend, [workerA, workerB, unrelated]);
	const scan = watchScan(storage, true);
	const writes = [workerA, workerB, unrelated].map(file => storage.writeText(file, `${file}\n`));
	setSessionCloseDrainBoundMs(300);
	try {
		await Promise.all([workerA, workerB, unrelated].map(gates.entered));
		const closing = outcomeOf(manager.close());
		await scan.entered;
		const first = said(await closing);
		gates.land(workerA);
		gates.land(workerB);
		await Promise.all(writes.slice(0, 2));
		expect(await scan.finished).toEqual([]);
		const retry = await outcomeOf(manager.close());
		console.log(JSON.stringify({ first: first.paths, retry: String(retry) }));
		expect(first.kind).toBe("SessionCloseNotDrainedError");
		expect(first.paths).toEqual(expect.arrayContaining([workerA, workerB]));
		expect(first.paths).not.toContain(unrelated);
		expect(backend.files.has(unrelated)).toBe(false);
		expect(retry).toBe("ended");
	} finally {
		gates.landAll();
		await Promise.allSettled(writes);
		setSessionCloseDrainBoundMs(undefined);
	}
});

// The same, with the subagent's path spelled another way: the session's lease takes every file of its tree however it
// is spelled, and a literal prefix of the session's directory missed a path with a `.` segment.
for (const alias of [false, true]) {
	test(`a close that ran out names a held subagent path spelled ${alias ? "with a dot segment" : "under the session's own directory (control)"}`, async () => {
		const file = `/close-review/2000-01-01T00-00-00-000Z_${ownerId}.jsonl`;
		const childPath = `${file.slice(0, -".jsonl".length)}/worker.jsonl`;
		const heldPath = alias ? childPath.replace("/close-review/", "/close-review/./") : childPath;
		const { backend, storage, manager } = await fixture(file);
		const gates = holdWrites(backend, [heldPath]);
		const scan = watchScan(storage, true);
		const write = storage.writeText(heldPath, "lease-covered worker body\n");
		setSessionCloseDrainBoundMs(300);
		try {
			await gates.entered(heldPath);
			const closing = outcomeOf(manager.close());
			await scan.entered;
			const result = said(await closing);
			expect(storage.pendingWritePaths()).toContain(heldPath);
			gates.land(heldPath);
			await write;
			expect(await scan.finished).toEqual([]);
			console.log(JSON.stringify({ alias, heldPath, named: result.paths }));
			expect(result.kind).toBe("SessionCloseNotDrainedError");
			expect(result.paths).toContain(heldPath);
		} finally {
			gates.landAll();
			await write.catch(() => undefined);
			setSessionCloseDrainBoundMs(undefined);
		}
	});
}
