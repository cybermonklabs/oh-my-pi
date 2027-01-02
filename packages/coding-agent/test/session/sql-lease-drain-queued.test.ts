/**
 * A drain of a path returns only once no write of that path's row is queued or running. Two schedules: a write
 * queued on the path while the drain waits for the path's lease release (its `DELETE` held at a gate), which
 * is still running when that release ends; and, on MySQL and MariaDB, a drain named by another spelling of
 * the same row (`utf8mb4_bin` is PAD SPACE, so a trailing space names the row the path names). A spelling that
 * names another row (a dot segment) is the control: its drain does not wait for the path's write.
 *
 * A drain also reports a synchronous write queued on its path while it waits for the lease release, which has
 * failed by the time that release ends: it is no longer queued, and only a drain reports its failure, so the
 * drain must not return success past it. It rejects with that write's own error. The control is the same write
 * landing, which the drain waits for. The same holds for such a write whose answer was lost and whose settle cannot
 * run: its outcome is still unknown when the release ends, and the drain rejects with
 * `SessionWriteOutcomeUnknownError`.
 */
import { expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionWriteOutcomeUnknownError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageTransaction } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { FILE, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import {
	type GatedClient,
	gatedClient,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	transcript,
} from "./sql-session-lease-fixture";
import { lostReplyClient, lostReplyFault, WRITES } from "./sql-lost-reply-fault";

const sessionTable = (table: string): RegExp => new RegExp(`[\`"]?${table}[\`"]?(?=\\s|\\()`, "i");

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: a drain waits for a write queued on its path while the path's lease release runs`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let release: GatedClient | undefined;
			let write: GatedClient | undefined;
			const storage = await db.open({
				wrap(client) {
					release = gatedClient(client, new RegExp(`DELETE FROM\\s+\\S*${db.leaseTable}`, "i"), "before");
					write = gatedClient(release.client, sessionTable(db.table), "before");
					return write.client;
				},
			});
			if (!release || !write) throw new Error("UNKNOWN: no statement gates");
			const closeLease = await storage.acquireSessionClaim?.(ID, FILE, { waitMs: 2_000 });
			if (!closeLease) throw new Error("UNKNOWN: no confirmed lease");
			await storage.writeText(FILE, HEADER);
			const late = transcript(ID, "queued while the release ran");
			release.close();
			closeLease();
			let drain: Promise<string> | undefined;
			let queued: Promise<string> | undefined;
			try {
				await mustObserve(release.paused(), "the lease release's DELETE");
				drain = storage.drain(FILE).then(
					() => "drained",
					(error: Error) => error.message,
				);
				write.close();
				queued = storage.writeText(FILE, late).then(
					() => "written",
					(error: Error) => error.message,
				);
				await mustObserve(write.paused(), "the queued write's statement");
				release.open();
				const released = performance.now() + 4_000;
				while ((await db.leases(ID)).length > 0) {
					if (performance.now() >= released) throw new Error("UNKNOWN: the lease release never ran");
					await Bun.sleep(20);
				}
				// The release ended and the write is still held: a drain that returns now misses it.
				const early = await Promise.race([drain.then(() => "returned"), Bun.sleep(400).then(() => "pending")]);
				const landed = (await db.row(FILE))?.content === late;
				console.log("DRAIN-RELEASE-PHASE", JSON.stringify({ adapter, server: db.server, early, landed }));
				expect({ early, landed }).toEqual({ early: "pending", landed: false });
			} finally {
				release.open();
				write.open();
				await queued;
				await drain;
			}
			expect(await queued).toBe("written");
			expect((await db.row(FILE))?.content).toBe(late);
		},
		25_000,
	);
}

const FAILED_WRITE = "SQL-LEASE-DRAIN injected transcript write failure";
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const outcome of ["failed", "landed"] as const) {
		it.skipIf(!url)(
			outcome === "failed"
				? `${adapter}: a drain reports a synchronous write queued on its path that failed while the path's lease release ran`
				: `${adapter}: control: a drain waits for a synchronous write queued on its path while the path's lease release ran`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				let armed = false;
				let release: GatedClient | undefined;
				// While armed, a write of the session table fails in the client, before the server sees it.
				const failing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					unsafe(query, values) {
						if (armed && /\b(?:INSERT|UPDATE)\b/i.test(query) && sessionTable(db.table).test(query)) {
							return Promise.reject(new Error(FAILED_WRITE));
						}
						return executor.unsafe(query, values);
					},
				});
				const storage = await db.open({
					wrap(client) {
						release = gatedClient(client, new RegExp(`DELETE FROM\\s+\\S*${db.leaseTable}`, "i"), "before");
						const gated = release.client;
						return {
							...gated,
							...failing(gated),
							...reserveWrapped(gated, failing),
							transaction: work => gated.transaction(transaction => work(failing(transaction))),
						};
					},
				});
				if (!release) throw new Error("UNKNOWN: no statement gate");
				const gate = release;
				const closeLease = await storage.acquireSessionClaim?.(ID, FILE, { waitMs: 2_000 });
				if (!closeLease) throw new Error("UNKNOWN: no confirmed lease");
				const old = transcript(ID, "drain failure original");
				const late = transcript(ID, "drain failure queued while the release ran");
				await storage.writeText(FILE, old);
				gate.close();
				closeLease();
				let drain: Promise<string> | undefined;
				try {
					await mustObserve(gate.paused(), "the lease release's DELETE");
					drain = storage.drain(FILE).then(
						() => "drained",
						(error: Error) => error.message,
					);
					const early = await Promise.race([drain, Bun.sleep(50).then(() => "pending")]);
					expect(early, "UNKNOWN: the drain did not wait for the lease release").toBe("pending");
					armed = outcome === "failed";
					storage.writeTextSync(FILE, late);
					const write = await storage.confirmWrites(FILE).then(
						() => "landed",
						(error: Error) => error.message,
					);
					armed = false;
					expect(write.includes(FAILED_WRITE) ? "failed" : write, "UNKNOWN: the queued write's outcome").toBe(
						outcome,
					);
					expect((await db.leases(ID)).length, "UNKNOWN: the lease release ended before the write settled").toBe(
						1,
					);
					gate.open();
					const first = await drain;
					const second = await storage.drain(FILE).then(
						() => "drained",
						(failure: Error) => failure.message,
					);
					// The drain's rejection is the write's own error.
					const report = {
						adapter,
						server: db.server,
						outcome,
						first: first.includes(FAILED_WRITE) ? "failed" : first,
						second: second.includes(FAILED_WRITE) ? "failed" : second,
					};
					console.log("DRAIN-FAILED-WRITE", JSON.stringify(report));
					expect({ first: report.first, second: report.second }).toEqual({
						first: outcome === "failed" ? "failed" : "drained",
						second: "drained",
					});
				} finally {
					armed = false;
					gate.open();
					await drain;
				}
				expect((await db.row(FILE))?.content).toBe(outcome === "failed" ? old : late);
				expect(await db.leases(ID)).toEqual([]);
			},
			25_000,
		);
	}
}

// If this regresses, the drain returns success past a write queued on its path while the lease release ran, whose
// outcome is still unknown when the release ends.
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: a drain reports a synchronous write queued on its path whose outcome is still unknown when the path's lease release ends`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let release: GatedClient | undefined;
			// Once armed, the reply of the next write of the session table is lost after it committed.
			const fault = lostReplyFault(adapter, query => WRITES.test(query) && sessionTable(db.table).test(query));
			const storage = await db.open({
				wrap(client) {
					release = gatedClient(client, new RegExp(`DELETE FROM\\s+\\S*${db.leaseTable}`, "i"), "before");
					return lostReplyClient(release.client, adapter, fault);
				},
			});
			if (!release) throw new Error("UNKNOWN: no statement gate");
			const gate = release;
			const closeLease = await storage.acquireSessionClaim?.(ID, FILE, { waitMs: 2_000 });
			if (!closeLease) throw new Error("UNKNOWN: no confirmed lease");
			const old = transcript(ID, "drain unknown original");
			const late = transcript(ID, "drain unknown queued while the release ran");
			await storage.writeText(FILE, old);
			gate.close();
			closeLease();
			const named = (error: Error): string =>
				error instanceof SessionWriteOutcomeUnknownError ? "unknown" : error.message;
			let drain: Promise<string> | undefined;
			try {
				await mustObserve(gate.paused(), "the lease release's DELETE");
				drain = storage.drain(FILE).then(() => "drained", named);
				const early = await Promise.race([drain, Bun.sleep(50).then(() => "pending")]);
				expect(early, "UNKNOWN: the drain did not wait for the lease release").toBe("pending");
				// The settle cannot run, so the write's outcome stays unknown.
				fault.blockSettle = true;
				fault.armed = true;
				storage.writeTextSync(FILE, late);
				const write = await storage.confirmWrites(FILE).then(() => "landed", named);
				expect({ write, lost: fault.lost }, "UNKNOWN: the queued write's outcome").toEqual({
					write: "unknown",
					lost: 1,
				});
				expect((await db.leases(ID)).length, "UNKNOWN: the lease release ended before the write settled").toBe(1);
				gate.open();
				expect(await drain).toBe("unknown");
			} finally {
				fault.armed = false;
				fault.blockSettle = false;
				gate.open();
				await drain;
			}
		},
		25_000,
	);
}

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
for (const spelling of ["exact", "trailing space", "dot segment"] as const) {
	it.skipIf(!mysql?.url)(
		`mysql: a drain ${spelling === "dot segment" ? "of another row (control) does not wait" : `under the ${spelling} spelling waits`} for the path's queued write`,
		async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			let gate: GatedClient | undefined;
			const storage = await db.open({
				wrap(client) {
					gate = gatedClient(client, sessionTable(db.table), "before");
					return gate.client;
				},
			});
			if (!gate) throw new Error("UNKNOWN: no statement gate");
			const old = transcript(ID, "drain spelling original");
			const changed = transcript(ID, "drain spelling changed");
			const target =
				spelling === "trailing space"
					? `${FILE} `
					: spelling === "dot segment"
						? FILE.replace(/\/([^/]+)$/, "/./$1")
						: FILE;
			await storage.writeText(FILE, old);
			const sameRow = (await db.row(target))?.content === old;
			expect(sameRow, "UNKNOWN: the server's own read decides which spellings name the row").toBe(
				spelling !== "dot segment",
			);
			gate.close();
			const written = storage.writeText(FILE, changed);
			let drain: Promise<void> | undefined;
			try {
				await mustObserve(gate.paused(), "the queued transcript write");
				drain = storage.drain(target);
				const early = await Promise.race([drain.then(() => "returned"), Bun.sleep(250).then(() => "pending")]);
				const landed = (await db.row(FILE))?.content === changed;
				console.log("DRAIN-SPELLING", JSON.stringify({ server: db.server, spelling, sameRow, early, landed }));
				expect({ early, landed }).toEqual({ early: sameRow ? "pending" : "returned", landed: false });
			} finally {
				gate.open();
				await written;
				await drain;
			}
			expect((await db.row(FILE))?.content).toBe(changed);
		},
		20_000,
	);
}

it("a drain waits again for a write queued on its path while it waited", async () => {
	const first = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	const enteredFirst = Promise.withResolvers<void>();
	const enteredSecond = Promise.withResolvers<void>();
	const files = new Map<string, string>();
	const backend: SessionStorageBackend = {
		init: async () => {},
		loadIndex: async (): Promise<SessionStorageIndexEntry[]> => [],
		async readFull(path): Promise<SessionStorageFullRead | null> {
			const text = files.get(path);
			return text === undefined ? null : { text, title: undefined };
		},
		readSlices: async () => ["", "", undefined],
		async writeFull(path, content) {
			const isFirst = content === "first\n";
			(isFirst ? enteredFirst : enteredSecond).resolve();
			await (isFirst ? first.promise : second.promise);
			files.set(path, content);
		},
		async append() {},
		async updateSessionTitle() {},
		async truncate() {},
		async remove() {},
		async move() {},
	};
	const store = new IndexedSessionStorage(backend);
	await store.initialize();
	const a = store.writeText(FILE, "first\n");
	await mustObserve(enteredFirst.promise, "the first backend write");
	const drain = store.drain(FILE);
	const b = store.writeText(FILE, "second\n");
	try {
		first.resolve();
		await mustObserve(enteredSecond.promise, "the second backend write while the drain waits");
		const early = await Promise.race([drain.then(() => "returned"), Bun.sleep(200).then(() => "pending")]);
		expect({ early, current: files.get(FILE) }).toEqual({ early: "pending", current: "first\n" });
	} finally {
		first.resolve();
		second.resolve();
		await Promise.all([a, b, drain]);
	}
	expect(files.get(FILE)).toBe("second\n");
});
