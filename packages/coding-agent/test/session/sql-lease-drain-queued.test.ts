/**
 * A drain of a path returns only once no write of that path's row is queued or running. Two schedules: a write
 * queued on the path while the drain waits for the path's lease release (its `DELETE` held at a gate), which
 * is still running when that release ends; and, on MySQL and MariaDB, a drain named by another spelling of
 * the same row (`utf8mb4_bin` is PAD SPACE, so a trailing space names the row the path names). A spelling that
 * names another row (a dot segment) is the control: its drain does not wait for the path's write.
 */
import { expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { FILE, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import {
	type GatedClient,
	gatedClient,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	transcript,
} from "./sql-session-lease-fixture";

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
