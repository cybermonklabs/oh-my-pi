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

async function fixture() {
	const backend = new HeldBackend(() => false);
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	await storage.writeText(root, transcript(ownerId, "original"));
	const manager = await SessionManager.open(root, undefined, storage, {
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
