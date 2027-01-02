import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionWriteOutcomeUnknownError,
	setReadBackDeadline,
	withinReadBackDeadline,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useAgentDir } from "../helpers/settings-test-state";
import { journalWrite } from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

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

<<<<<<< composed(CHAIN9+fd1)
||||||| fd1bd26d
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
			// The batch fails as indeterminate either way: its repair is refused, or past the deadline never sent.
			const indeterminate = result instanceof SessionPersistenceIndeterminateError;
			expect({ repairSent: repairWrites > 0, indeterminate }).toEqual({ repairSent: !late, indeterminate: true });
		} finally {
			read.mockRestore();
			write.mockRestore();
			clock.mockRestore();
		}
	});
}

=======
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

>>>>>>> d989209a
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

<<<<<<< composed(CHAIN9+fd1)
||||||| fd1bd26d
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
		} finally {
			drainHeld.resolve();
			read.mockRestore();
			drain.mockRestore();
			write.mockRestore();
			await batch;
		}
	});
}

=======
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

>>>>>>> d989209a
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

/**
 * An atomic batch whose COMMIT answer is lost. A store that keeps receipts settles the batch by the request's receipt
 * at once, within its deadline, and reads no bytes back: no read-back of the transcript, no repair of the batch, no
 * wait for a drain. These rows replace the ones that read a lost batch back (refused before or after the deadline) and
 * the ones whose repair waited for a held drain: the client loses the batch's COMMIT answer, and
 * - the settle runs: the batch answers as the receipt says (stored), sends no second write, reads no transcript;
 * - the settle cannot run: the batch fails as indeterminate, sends no repair, reads no transcript;
 * - the settle is held past the store's deadline: the batch fails as indeterminate by the deadline, and reads nothing
 *   and sends nothing once the hold ends.
 * Each on SQLite, PostgreSQL and MySQL (MariaDB where the MySQL URL names it).
 */
/** The store's wait for a lost write (`LEASE_CLAIM_LOCK_BOUND_MS`), and slack for the batch to settle. */
const SETTLE_BY_MS = 5_650;

type Settle = "runs" | "cannot run" | "held past the deadline";

for (const { adapter, url } of LEASE_BACKENDS) {
	for (const settle of ["runs", "cannot run", "held past the deadline"] as const satisfies readonly Settle[]) {
		it.skipIf(!url)(
			`an atomic batch whose COMMIT answer is lost while its settle ${settle} reads no transcript back (${adapter})`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				const db = cleanup.use(await openLeaseDb(adapter, url ?? ""));
				useAgentDir(cleanup, db.dir.join("agent"));
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd);
				let target = "";
				const fault = lostReplyFault(
					adapter,
					(query, values) => target !== "" && journalWrite(target)(query, values),
					{
						sqliteAfterCommit: true,
					},
				);
				// Where in `fault.sent` the batch's COMMIT answer was lost: a read of the transcript after it is a read-back.
				let lossAt: number | undefined;
				const seeLoss = <T>(reply: Promise<T>): Promise<T> =>
					reply.catch((error: unknown) => {
						if (lossAt === undefined && fault.lost > 0) lossAt = fault.sent.length;
						throw error;
					});
				const store = await db.open({
					claims: false,
					wrap: client => {
						const faulty = lostReplyClient(client, adapter, fault);
						const reserve = faulty.reserve?.bind(faulty);
						return {
							...faulty,
							unsafe: (query, values) => seeLoss(faulty.unsafe(query, values)),
							transaction: work => seeLoss(faulty.transaction(work)),
							...(reserve && {
								reserve: async () => {
									const connection = await reserve();
									return {
										...connection,
										unsafe: (query, values) => seeLoss(connection.unsafe(query, values)),
									};
								},
							}),
						};
					},
				});
				const manager = SessionManager.create(
					cwd,
					SessionManager.getDefaultSessionDir(cwd, undefined, store),
					store,
					{
						suppressBreadcrumb: true,
					},
				);
				cleanup.defer(() => manager.close().catch(() => undefined));
				await manager.ensureOnDisk();
				manager.appendCustomEntry("before-the-batch", {});
				await manager.flush();
				await store.drain();
				const file = manager.getSessionFile();
				if (!file || !(await db.row(file))) throw new Error("UNKNOWN: the journal was never created");
				const marker = "committed before its reply was lost";
				let reads = 0;
				const originalRead = store.readChunks?.bind(store);
				if (!originalRead) throw new Error("UNKNOWN: the store did not expose the read seam");
				const read = spyOn(store, "readChunks").mockImplementation(async function* (
					path: string,
					fromByte?: number,
					view?: "stored",
					maxBytes?: number,
				) {
					if (fault.lost > 0 && path === file) reads++;
					yield* (originalRead as (p: string, f?: number, v?: "stored", m?: number) => AsyncIterable<Uint8Array>)(
						path,
						fromByte,
						view,
						maxBytes,
					);
				} as NonNullable<typeof store.readChunks>);
				const hold = Promise.withResolvers<void>();
				if (settle === "cannot run") fault.blockSettle = true;
				if (settle === "held past the deadline") fault.holdSettle = () => hold.promise;
				target = file;
				const from = fault.sent.length;
				fault.armed = true;
				const startedAt = performance.now();
				try {
					const outcome = await manager
						.appendEntriesAtomically(() => manager.appendCustomEntry(marker, {}))
						.then(
							() => "resolved",
							(error: unknown) => (error instanceof Error ? error.name : String(error)),
						);
					const byDeadline = performance.now() - startedAt <= SETTLE_BY_MS;
					if (fault.lost !== 1) throw new Error(`UNKNOWN: the batch's COMMIT answer was not lost (${fault.lost})`);
					// The held settle ends now, past the deadline: a read or a repair that waited for it would go here.
					hold.resolve();
					fault.blockSettle = false;
					await store.drain().catch(() => undefined);
					const stored = ((await db.row(file))?.content ?? "").split(marker).length - 1;
					// One write of the session's own row per attempt: the batch's; a repair or a retry adds one.
					const rowWrite = new RegExp(`^(INSERT INTO|UPDATE) (\\S+\\.)?${db.table} `, "i");
					const rowWritesSent = fault.sent
						.slice(from)
						.filter(({ query, values }) => rowWrite.test(query) && journalWrite(file)(query, values)).length;
					// The store's own byte read-back: a SELECT of the session's content after the lost answer.
					const sqlReadBacks = fault.sent
						.slice(lossAt ?? fault.sent.length)
						.filter(
							({ query, values }) =>
								/^\s*SELECT\b/i.test(query) && /\bcontent\b/i.test(query) && values.includes(file),
						).length;
					expect({
						outcome,
						byDeadline,
						rowWritesSent,
						transcriptReads: reads,
						sqlReadBacks,
						lossSeen: lossAt !== undefined,
						stored,
					}).toEqual({
						outcome: settle === "runs" ? "resolved" : "SessionPersistenceIndeterminateError",
						byDeadline: true,
						rowWritesSent: 1,
						transcriptReads: 0,
						sqlReadBacks: 0,
						lossSeen: true,
						stored: fault.committed ? 1 : 0,
					});
				} finally {
					hold.resolve();
					read.mockRestore();
				}
			},
			30_000,
		);
	}
}
