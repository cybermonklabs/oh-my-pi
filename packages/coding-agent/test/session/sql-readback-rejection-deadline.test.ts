import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionWriteOutcomeUnknownError,
	setReadBackDeadline,
	withinReadBackDeadline,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";

for (const late of [false, true]) {
	it(`${late ? "late" : "prompt"} read-back refusal keeps the right write outcome`, async () => {
		const writeFailure = new Error("lost COMMIT reply");
		const readFailure = new Error("verification query disconnected");
		const deadline = performance.now() + 50;
		let now = deadline - 50;
		let readStarted = false;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			setReadBackDeadline(writeFailure, deadline);
			const result = await withinReadBackDeadline("/probe/session.jsonl", writeFailure, async () => {
				readStarted = true;
				// Deliver the driver error in this turn before the timer callback can run.
				now = deadline + (late ? 1 : -1);
				throw readFailure;
			}).catch((error: unknown) => error);
			if (!readStarted) throw new Error("UNKNOWN: the verification query never ran");
			if (late) expect(result).toBeInstanceOf(SessionWriteOutcomeUnknownError);
			else expect(result).toBe(readFailure);
		} finally {
			clock.mockRestore();
		}
	});
}

for (const late of [false, true]) {
	it(`a committed batch whose read-back refuses ${late ? "after" : "before"} the deadline`, async () => {
		await using cleanup = new AsyncDisposableStack();
		const db = cleanup.use(await openLeaseDb("sqlite", "sqlite"));
		useAgentDir(cleanup, db.dir.join("agent"));
		const cwd = db.dir.join("project");
		fs.mkdirSync(cwd);
		const store = await db.open({ claims: false });
		const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
			suppressBreadcrumb: true,
		});
		cleanup.defer(() => manager.close().catch(() => undefined));
		await manager.ensureOnDisk();
		manager.appendCustomEntry("before-the-batch", {});
		await manager.flush();
		await store.drain();
		const file = manager.getSessionFile();
		if (!file || !(await db.row(file))) throw new Error("UNKNOWN: the journal was never created");
		const originalWrite = store.writeLinesAtomic?.bind(store);
		const originalRead = store.readChunks?.bind(store);
		if (!originalWrite || !originalRead)
			throw new Error("UNKNOWN: the store did not expose the write and read seams");
		const marker = "committed before its reply was lost";
		const writeFailure = new Error("lost COMMIT reply");
		let deadline: number | undefined;
		let now = performance.now();
		let committed = false;
		let readRefused = false;
		let repairWrites = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		const write = spyOn(store, "writeLinesAtomic").mockImplementation(async (...args) => {
			if (committed) {
				repairWrites++;
				throw new Error("probe stopped the attempted repair write");
			}
			await originalWrite(...args);
			await store.confirmWrites?.(file);
			committed = (await db.row(file))?.content.includes(marker) ?? false;
			deadline = now + 50;
			setReadBackDeadline(writeFailure, deadline);
			throw writeFailure;
		});
		const read = spyOn(store, "readChunks").mockImplementation(async function* (
			path: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (deadline !== undefined && !readRefused) {
				readRefused = true;
				now = deadline + (late ? 1 : -1);
				throw new Error("verification query disconnected");
			}
			yield* (originalRead as (p: string, f?: number, v?: "stored", m?: number) => AsyncIterable<Uint8Array>)(
				path,
				fromByte,
				view,
				maxBytes,
			);
		} as NonNullable<typeof store.readChunks>);
		try {
			const result = await manager
				.appendEntriesAtomically(() => manager.appendCustomEntry(marker, {}))
				.catch((error: unknown) => error);
			if (!committed || !readRefused) {
				throw new Error(`UNKNOWN: COMMIT observed=${committed}, verification refusal observed=${readRefused}`);
			}
			// The batch fails as indeterminate either way: its repair is refused, or past the deadline never sent; the
			// failure says which (repairAttempted).
			const reportedRepair = result instanceof SessionPersistenceIndeterminateError ? result.repairAttempted : null;
			expect({ repairSent: repairWrites > 0, reportedRepair }).toEqual({ repairSent: !late, reportedRepair: !late });
		} finally {
			read.mockRestore();
			write.mockRestore();
			clock.mockRestore();
		}
	});
}

for (const past of [false, true]) {
	it(`the read-back's own setup ${past ? "past" : "short of"} its deadline does not move the deadline`, async () => {
		// If this regresses, the timer is armed for the time left before `read` ran: the read's synchronous setup
		// (hashing the body it compares) is added to the deadline, and a read that does not answer holds the caller
		// that much longer.
		const writeFailure = new Error("lost COMMIT reply");
		const start = performance.now();
		const deadline = start + 60_000;
		let now = start;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		const timers = spyOn(globalThis, "setTimeout");
		const answer = Promise.withResolvers<string>();
		try {
			setReadBackDeadline(writeFailure, deadline);
			const settled = withinReadBackDeadline("/probe/session.jsonl", writeFailure, () => {
				now = past ? deadline + 1 : deadline - 20;
				return answer.promise;
			}).catch((error: unknown) => error);
			// The deadline's timer, when there is one, is armed before the call returns: its delay is read here.
			const delays = timers.mock.calls.map(call => call[1]);
			answer.resolve("answered");
			const result = await settled;
			expect({ delays, result: result instanceof SessionWriteOutcomeUnknownError ? "unknown" : result }).toEqual(
				past ? { delays: [], result: "unknown" } : { delays: [20], result: "answered" },
			);
		} finally {
			timers.mockRestore();
			clock.mockRestore();
		}
	});
}

it("a repair whose outcome is unknown is neither read back nor waited for in the store's drain", async () => {
	// If this regresses, the repair after a failed batch waits for the store's drain of the session before it sees
	// that the repair's own outcome is unknown: on a SQL store that drain can wait past the store's bound.
	await using cleanup = new AsyncDisposableStack();
	const db = cleanup.use(await openLeaseDb("sqlite", "sqlite"));
	useAgentDir(cleanup, db.dir.join("agent"));
	const cwd = db.dir.join("project");
	fs.mkdirSync(cwd);
	const store = await db.open({ claims: false });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	await manager.ensureOnDisk();
	manager.appendCustomEntry("before-the-batch", {});
	await manager.flush();
	await store.drain();
	const file = manager.getSessionFile();
	if (!file || !(await db.row(file))) throw new Error("UNKNOWN: the journal was never created");
	const originalDrain = store.drain.bind(store);
	let writes = 0;
	let repairFailed = false;
	const drainEntered = Promise.withResolvers<"the repair waited for the drain">();
	const drainHeld = Promise.withResolvers<void>();
	const write = spyOn(store, "writeLinesAtomic").mockImplementation(async path => {
		// The batch's write fails with no deadline and leaves nothing; the repair's outcome is unknown.
		if (writes++ === 0) throw new Error("the batch's write failed");
		repairFailed = true;
		throw new SessionWriteOutcomeUnknownError(path, new Error("lost COMMIT reply"));
	});
	const drain = spyOn(store, "drain").mockImplementation(async (...args) => {
		if (!repairFailed) return originalDrain(...args);
		drainEntered.resolve("the repair waited for the drain");
		await drainHeld.promise;
	});
	const batch = manager
		.appendEntriesAtomically(() => manager.appendCustomEntry("in-the-batch", {}))
		.then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
	try {
		const first = await Promise.race([batch, drainEntered.promise]);
		if (!repairFailed) throw new Error(`UNKNOWN: no repair was sent (${first})`);
		expect(first).toBe("SessionPersistenceIndeterminateError");
	} finally {
		drainHeld.resolve();
		drain.mockRestore();
		write.mockRestore();
		await batch;
	}
});

for (const held of [false, true]) {
	const what = held
		? "waits for a held drain only until its read-back deadline, and reads nothing once the drain ends"
		: "is read back after a drain that ends within its read-back deadline";
	it(`a repair whose settled write failed ${what}`, async () => {
		// If this regresses, a repair whose lost write the store settled (so its error carries the read-back deadline,
		// and its read-back was refused or found other bytes) waits for the store's drain of the session before the
		// deadline applies, or reads the session back once a drain held past the deadline ends: on a SQL store that
		// drain can wait for other work on the path past the store's bound. The drain that ends in time is the control
		// that the read-back is seen: it finds the repair's body (the batch's write left nothing), so the repair is
		// verified and the batch fails with its own write's error.
		await using cleanup = new AsyncDisposableStack();
		const db = cleanup.use(await openLeaseDb("sqlite", "sqlite"));
		useAgentDir(cleanup, db.dir.join("agent"));
		const cwd = db.dir.join("project");
		fs.mkdirSync(cwd);
		const store = await db.open({ claims: false });
		const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
			suppressBreadcrumb: true,
		});
		cleanup.defer(() => manager.close().catch(() => undefined));
		await manager.ensureOnDisk();
		manager.appendCustomEntry("before-the-batch", {});
		await manager.flush();
		await store.drain();
		const file = manager.getSessionFile();
		if (!file || !(await db.row(file))) throw new Error("UNKNOWN: the journal was never created");
		const originalDrain = store.drain.bind(store);
		const originalRead = store.readChunks?.bind(store);
		if (!originalRead) throw new Error("UNKNOWN: the store did not expose the read seam");
		let writes = 0;
		let repairFailed = false;
		let drainEntered = false;
		let reads = 0;
		const drainHeld = Promise.withResolvers<void>();
		const write = spyOn(store, "writeLinesAtomic").mockImplementation(async () => {
			// The batch's write fails with no deadline and leaves nothing; the repair's write was settled by the store.
			if (writes++ === 0) throw new Error("the batch's write failed");
			repairFailed = true;
			const lost = new Error("lost COMMIT reply");
			setReadBackDeadline(lost, performance.now() + 1_000);
			throw lost;
		});
		const drain = spyOn(store, "drain").mockImplementation(async (...args) => {
			if (!repairFailed) return originalDrain(...args);
			drainEntered = true;
			if (held) await drainHeld.promise;
		});
		const read = spyOn(store, "readChunks").mockImplementation(async function* (
			path: string,
			fromByte?: number,
			view?: "stored",
			maxBytes?: number,
		) {
			if (repairFailed && path === file) reads++;
			yield* (originalRead as (p: string, f?: number, v?: "stored", m?: number) => AsyncIterable<Uint8Array>)(
				path,
				fromByte,
				view,
				maxBytes,
			);
		} as NonNullable<typeof store.readChunks>);
		const batch = manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("in-the-batch", {}))
			.then(
				() => "resolved",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
		try {
			const first = await Promise.race([
				batch,
				Bun.sleep(5_000).then(() => "the repair waited for the drain past its deadline"),
			]);
			if (!repairFailed || !drainEntered) {
				throw new Error(`UNKNOWN: repair sent=${repairFailed}, drain entered=${drainEntered} (${first})`);
			}
			// The held drain ends now, past the deadline: a read-back that waited for it would start here.
			drainHeld.resolve();
			await Bun.sleep(200);
			expect({ first, readBack: reads > 0 }).toEqual(
				held
					? { first: "SessionPersistenceIndeterminateError", readBack: false }
					: { first: "Error", readBack: true },
			);
			if (held) {
				// If this regresses, the failure latched at the drain's deadline has lost its batch: a surface wired
				// later says the batch's entries stay in memory and are retried, while the batch was rolled back.
				let rolledBack: boolean | undefined;
				manager.onPersistenceError((_, record) => {
					rolledBack = record?.rolledBack;
				})();
				expect({ lateRecordRolledBack: rolledBack }).toEqual({ lateRecordRolledBack: true });
			}
		} finally {
			drainHeld.resolve();
			read.mockRestore();
			drain.mockRestore();
			write.mockRestore();
			await batch;
		}
	});
}

it("a batch whose opening write's outcome is unknown, after an earlier one latched, sends no repair", async () => {
	// If this regresses, the opening's flush throws the failure latched before, which hides that the write it just
	// sent may still commit: the batch repairs the session at once, and on a SQL server that repair waits for the row
	// lock of that write, past the store's bound.
	await using cleanup = new AsyncDisposableStack();
	const db = cleanup.use(await openLeaseDb("sqlite", "sqlite"));
	useAgentDir(cleanup, db.dir.join("agent"));
	const cwd = db.dir.join("project");
	fs.mkdirSync(cwd);
	const store = await db.open({ claims: false });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	let writes = 0;
	const lines = spyOn(store, "writeLinesAtomic").mockImplementation(async path => {
		writes++;
		throw new SessionWriteOutcomeUnknownError(path, new Error("lost COMMIT reply"));
	});
	const text = spyOn(store, "writeTextAtomic").mockImplementation(async path => {
		writes++;
		throw new SessionWriteOutcomeUnknownError(path, new Error("lost COMMIT reply"));
	});
	try {
		const first = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("first", {}))
			.then(
				() => "resolved",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
		if (first !== "SessionPersistenceIndeterminateError" || writes === 0) {
			throw new Error(`UNKNOWN: the first batch's opening did not latch an indeterminate failure (${first})`);
		}
		const before = writes;
		const second = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("second", {}))
			.then(
				() => "resolved",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
		const sent = writes - before;
		if (sent === 0) throw new Error(`UNKNOWN: the second batch's opening sent no write (${second})`);
		expect({ second, sent }).toEqual({ second: "SessionPersistenceIndeterminateError", sent: 1 });
	} finally {
		text.mockRestore();
		lines.mockRestore();
	}
});
