/**
 * The round-2 cross-model review's own probe of the composed drain-close head 33add084, kept as the regression
 * set for the ten findings it measured there. Every case fails on 33add084 and passes here; the review's two
 * other cases live with the repairs that own them (the SQL claim-release wait in sql-session-storage.ts and the
 * artifact copy's rename race in session-transcript-tree.ts).
 *
 * Verbatim from the review except for the two cases above and formatting: a probe rewritten by the lane it
 * judges stops being an independent instrument.
 */
import { expect, test, vi } from "bun:test";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager, setSessionWaitSaysAfterMs } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { copyTranscript } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { logger } from "@oh-my-pi/pi-utils";
import { heldClient, HeldBackend } from "./held-session-backend";
import { openLeaseDb, transcript } from "./sql-session-lease-fixture";
import { assistant, fsError, nextTurn, until } from "../helpers/refusing-session-stores";

const ownerId = "01a1f000-0000-7000-8000-0000000000c1";
const otherId = "01a1f000-0000-7000-8000-0000000000c2";
const root = "/close-review/owner.jsonl";
const sibling = "/close-review/other.jsonl";
const child = "/close-review/owner/child.jsonl";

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
		rows: () => [...warn.mock.calls, ...error.mock.calls],
		restore() {
			warn.mockRestore();
			error.mockRestore();
		},
	};
}

function rowPaths(rows: unknown[][], message: string) {
	return rows.filter(row => JSON.stringify(row).includes(message));
}

test("a recorded lease refusal consumed inside close must be reported", async () => {
	const { backend, storage, manager } = await fixture();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === root && body.includes("fence-write")) throw new SessionLeaseLostError(file, ownerId);
		await write(file, body);
	};
	storage.writeTextSync(root, "fence-write\n");
	await until(() => storage.refusedWrites().length === 1, "an accepted raw write was fenced");
	const saved = storage.refusedWrites()[0];
	const logs = capture();
	try {
		await manager.close();
		const named = rowPaths(logs.rows(), saved.error.message);
		console.log(
			JSON.stringify({
				pendingBefore: saved.path,
				pendingAfter: storage.refusedWritePaths(),
				bytesLanded: backend.files.get(root)?.includes("fence-write"),
				named,
			}),
		);
		expect(named.length).toBeGreaterThan(0);
	} finally {
		logs.restore();
	}
});

test("a store-wide hint must be reported under the failed key", async () => {
	const { backend, storage, manager } = await fixture();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === child) throw new Error("unique-off-root-refusal");
		await write(file, body);
	};
	storage.writeTextSync(child, "child raw write\n");
	await until(() => storage.refusedWrites().length === 1, "child raw write refused");
	const logs = capture();
	try {
		await manager.close();
		const named = rowPaths(logs.rows(), "unique-off-root-refusal").filter(
			([msg]) => msg !== "Session persistence error.",
		);
		console.log(JSON.stringify({ storedPath: storage.refusedWritePaths(), named }));
		expect(named).toHaveLength(1);
		expect((named[0][1] as { path?: string }).path).toBe(child);
	} finally {
		logs.restore();
	}
});

test("the whole-store fallback must report each failed key", async () => {
	const { backend, storage, manager } = await fixture();
	const failA = "/close-review/a/child.jsonl";
	const failB = "/close-review/b/child.jsonl";
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === failA || file === failB) throw new Error(`failure for ${file}`);
		await write(file, body);
	};
	Object.defineProperty(storage, "drainSessions", { value: undefined });
	storage.writeTextSync(failA, "accepted A\n");
	storage.writeTextSync(failB, "accepted B\n");
	await until(() => storage.refusedWrites().length === 2, "two accepted writes failed");
	const before = storage.refusedWritePaths();
	const logs = capture();
	try {
		await manager.close();
		const bLogs = rowPaths(logs.rows(), `failure for ${failB}`);
		console.log(
			JSON.stringify({
				before,
				after: storage.refusedWritePaths(),
				namesA: rowPaths(logs.rows(), `failure for ${failA}`).length,
				namesB: bLogs.length,
			}),
		);
		expect(bLogs.length).toBeGreaterThan(0);
	} finally {
		logs.restore();
	}
});

test("a slow hold read after a refused close needs a wait line", async () => {
	const { backend, storage, manager } = await fixture();
	const write = backend.writeFull.bind(backend);
	const append = backend.append.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === root) throw fsError("ENOSPC", "full on whole publish");
		await write(file, body);
	};
	backend.append = async (file, line) => {
		if (file === root) throw fsError("ENOSPC", "full on append");
		await append(file, line);
	};
	manager.appendMessage(assistant("unpublished reply"));
	await expect(manager.flush()).rejects.toThrow();
	const read = storage.readText.bind(storage);
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const stack: string[] = [];
	storage.readText = async file => {
		const trace = new Error().stack ?? "";
		if (file === root && trace.includes("#hold")) {
			stack.push(...trace.split("\n").filter(line => line.includes("#hold")));
			const stop = process.env.OMP_TEST_CLOSE_REVIEW_CONTROL
				? storage._sayWhileWaiting("control: read the held transcript", file)
				: undefined;
			entered.resolve();
			try {
				await gate.promise;
			} finally {
				stop?.();
			}
		}
		return await read(file);
	};
	const logs = capture();
	setSessionWaitSaysAfterMs(20);
	vi.useFakeTimers();
	let settled = false;
	const closing = manager
		.close()
		.then(
			() => undefined,
			error => error,
		)
		.finally(() => {
			settled = true;
		});
	try {
		await entered.promise;
		vi.advanceTimersByTime(120);
		vi.useRealTimers();
		const waits = rowPaths(logs.rows(), "still waiting for the session store");
		console.log(JSON.stringify({ settled, waits, stack }));
		expect(settled).toBe(false);
		expect(waits.length).toBeGreaterThan(0);
	} finally {
		vi.useRealTimers();
		gate.resolve();
		await closing;
		setSessionWaitSaysAfterMs(undefined);
		logs.restore();
	}
});

test("the early drain should retain the path across a rollback to another file", async () => {
	const { backend, storage, manager } = await fixture();
	await storage.writeText(sibling, transcript(otherId, "destination"));
	const other = await SessionManager.open(sibling, undefined, storage, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	const snapshot = other.captureState();
	const write = backend.writeFull.bind(backend);
	const writing = Promise.withResolvers<void>();
	const writeGate = Promise.withResolvers<void>();
	backend.writeFull = async (file, body) => {
		if (file === root && body.includes("racing-write")) {
			writing.resolve();
			await writeGate.promise;
			throw new Error("refusal-at-old-path");
		}
		await write(file, body);
	};
	storage.writeTextSync(root, "racing-write\n");
	await writing.promise;
	const draining = Promise.withResolvers<void>();
	const drain = storage.drain.bind(storage);
	storage.drain = async file => {
		if (file === root) draining.resolve();
		await drain(file);
	};
	const logs = capture();
	const closing = manager.close();
	try {
		await draining.promise;
		manager.restoreState(snapshot);
		expect(manager.getSessionFile()).toBe(sibling);
		writeGate.resolve();
		await closing;
		await nextTurn();
		const named = rowPaths(logs.rows(), "refusal-at-old-path").filter(([msg]) =>
			String(msg).includes("refused a write, maybe"),
		);
		console.log(
			JSON.stringify({ managerFile: manager.getSessionFile(), pending: storage.refusedWritePaths(), named }),
		);
		const paths = named.flatMap(([, ctx]) => (ctx && typeof ctx === "object" && "path" in ctx ? [ctx.path] : []));
		expect(paths).toEqual([root]);
	} finally {
		writeGate.resolve();
		await closing.catch(() => {});
		logs.restore();
	}
}, 4000);

test("one error object shared by two child writes must name both paths", async () => {
	const { backend, storage, manager } = await fixture();
	const second = "/close-review/owner/second.jsonl";
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const sharedError = new Error("single-error-object-for-two-failed-paths");
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === child || file === second) {
			started.resolve();
			await gate.promise;
			throw sharedError;
		}
		await write(file, body);
	};
	storage.writeTextSync(child, "first child accepted\n");
	storage.writeTextSync(second, "second child accepted\n");
	await started.promise;
	const scan = storage.drainSessions.bind(storage);
	storage.drainSessions = async files => {
		const scanning = scan(files);
		gate.resolve();
		await scanning;
	};
	const logs = capture();
	try {
		await manager.close();
		const named = rowPaths(logs.rows(), sharedError.message);
		console.log(JSON.stringify({ named, remaining: storage.refusedWritePaths() }));
		expect(named).toHaveLength(2);
	} finally {
		gate.resolve();
		logs.restore();
	}
});

test("a successful second close does not report a previously taken refusal", async () => {
	const { backend, storage, manager } = await fixture();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === root && body.includes("sequential-close-write")) throw new Error("sequential-close-refusal");
		await write(file, body);
	};
	storage.writeTextSync(root, "sequential-close-write\n");
	await until(() => storage.refusedWrites().length === 1, "accepted raw write refused");
	const logs = capture();
	const count = () =>
		logs
			.rows()
			.filter(
				([message, ctx]) =>
					String(message).includes("refused a write, maybe") &&
					JSON.stringify(ctx).includes("sequential-close-refusal"),
			).length;
	try {
		await manager.close();
		expect(count()).toBe(1);
		await manager.close();
		expect(count()).toBe(1);
		expect(storage.refusedWritePaths()).toEqual([]);
	} finally {
		logs.restore();
	}
});

test("an earlier named refusal cannot hide a different refusal on the same path", async () => {
	const { backend, storage, manager } = await fixture();
	const write = backend.writeFull.bind(backend);
	backend.writeFull = async (file, body) => {
		if (file === root && body.includes("raw refused write")) throw new Error(body.trim());
		await write(file, body);
	};
	storage.writeTextSync(root, "raw refused write one\n");
	await until(() => storage.refusedWrites().length === 1, "first raw write refused");
	const drain = storage.drain.bind(storage);
	let calls = 0;
	storage.drain = async file => {
		await drain(file);
		if (file === root && ++calls === 1) {
			storage.writeTextSync(root, "raw refused write two\n");
			await storage.confirmWrites(root).catch(() => {});
		}
	};
	const logs = capture();
	try {
		await manager.close();
		const beforeNamed = rowPaths(logs.rows(), "raw refused write one").length;
		const afterNamed = rowPaths(logs.rows(), "raw refused write two").length;
		console.log(
			JSON.stringify({
				beforeNamed,
				afterNamed,
				retainedErrors: storage.refusedWrites().map(row => row.error.message),
			}),
		);
		expect(beforeNamed).toBeGreaterThan(0);
		expect(afterNamed).toBeGreaterThan(0);
	} finally {
		logs.restore();
	}
});

test("final drain of a supported custom store needs a wait line", async () => {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	class PlainStore extends MemorySessionStorage {
		calls = 0;
		override async drain(file?: string): Promise<void> {
			if (file === root && ++this.calls === 2) {
				entered.resolve();
				await gate.promise;
			}
		}
	}
	const store = new PlainStore();
	await store.writeText(root, transcript(ownerId, "original"));
	const manager = await SessionManager.open(root, undefined, store, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	const logs = capture();
	setSessionWaitSaysAfterMs(20);
	vi.useFakeTimers();
	let settled = false;
	const closing = manager.close().finally(() => {
		settled = true;
	});
	try {
		await entered.promise;
		vi.advanceTimersByTime(120);
		vi.useRealTimers();
		const waits = rowPaths(logs.rows(), "still waiting for the session store");
		console.log(JSON.stringify({ settled, drains: store.calls, waits }));
		expect(settled).toBe(false);
		expect(waits.length).toBeGreaterThan(0);
	} finally {
		vi.useRealTimers();
		gate.resolve();
		await closing;
		logs.restore();
		setSessionWaitSaysAfterMs(undefined);
	}
}, 4000);

test("a later resend must report a distinct refusal its own drain consumes", async () => {
	const { backend, storage, manager } = await fixture();
	const write = backend.writeFull.bind(backend);
	const append = backend.append.bind(backend);
	let refuseOriginal = true;
	backend.writeFull = async (file, body) => {
		if (file === root && refuseOriginal) throw fsError("ENOSPC", "initial held publish refusal");
		if (file === root && body.includes("resend concurrent raw write")) {
			throw fsError("ENOSPC", "new refusal from a raw write during resend");
		}
		await write(file, body);
	};
	backend.append = async (file, line) => {
		if (file === root && refuseOriginal) throw fsError("ENOSPC", "initial held append refusal");
		await append(file, line);
	};
	manager.appendMessage(assistant("send this after recovery"));
	await expect(manager.flush()).rejects.toThrow();
	await expect(manager.close()).rejects.toThrow();
	expect(manager.holdsTranscript()).toBe(true);

	const drain = storage.drain.bind(storage);
	let sideWriteTried = false;
	storage.drain = async file => {
		if (file === root && !sideWriteTried && new Error().stack?.includes("#sendHeld")) {
			sideWriteTried = true;
			storage.writeTextSync(root, "resend concurrent raw write\n");
		}
		await drain(file);
	};
	const logs = capture();
	try {
		refuseOriginal = false;
		const other = SessionManager.create("/project", "/close-review", storage, { suppressBreadcrumb: true });
		other.appendMessage(assistant("a new write triggers recovery"));
		await other.flush();
		await other.close();
		expect(sideWriteTried).toBe(true);
		expect(backend.files.get(root)).toContain("send this after recovery");
		const named = rowPaths(logs.rows(), "new refusal from a raw write during resend").length;
		console.log(
			JSON.stringify({
				sideWriteTried,
				named,
				remained: storage.refusedWritePaths(),
				stillHeld: manager.holdsTranscript(),
			}),
		);
		expect(named).toBeGreaterThan(0);
	} finally {
		logs.restore();
	}
});
