import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { endsMeanwhile, HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript } from "./sql-session-lease-fixture";

const PARENT_ID = "01a1f000-0000-7000-8000-0000000000a1";
const WORKER_ID = "01a1f000-0000-7000-8000-0000000000b2";
const HELD_LINE = "the worker finished after the parent switched files";

async function checkClose(
	storage: SessionStorage,
	dir: string,
	gate: { entered: Promise<void>; release(): void },
	readStored: (file: string) => Promise<string | undefined>,
): Promise<void> {
	// The header UUID identifies the same session. Neither filename can give close that information.
	const first = path.join(dir, "current.jsonl");
	const second = path.join(dir, "alternate.jsonl");
	const workerFile = path.join(dir, "current", "Worker.jsonl");
	await storage.writeText(first, transcript(PARENT_ID, "first file", dir));
	await storage.writeText(second, transcript(PARENT_ID, "alternate file", dir));
	await storage.writeText(workerFile, transcript(WORKER_ID, "worker already started", dir));
	const owner = await SessionManager.open(first, undefined, storage, { initialCwd: dir, suppressBreadcrumb: true });
	expect(owner.getSessionFile()).toBe(first);
	// Finish the switch before starting the held write, so the pristine store-wide switch can finish too.
	await owner.setSessionFile(second);
	expect(owner.getSessionFile()).toBe(second);
	expect(owner.getSessionId()).toBe(PARENT_ID);
	const writer = storage.openWriter(workerFile);
	const timestamp = Date.now();
	const line = JSON.stringify({
		type: "message",
		id: "m2",
		parentId: "m1",
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: HELD_LINE, timestamp },
	});
	const writing = writer.append(`${line}\n`);
	let closing: Promise<void> | undefined;
	let closeReturnedWhileHeld: boolean;
	try {
		await Promise.race([
			gate.entered,
			writing.then(() => {
				throw new Error("The worker append bypassed the backend gate");
			}),
		]);
		expect(await readStored(workerFile)).toContain("worker already started");
		expect(await readStored(workerFile)).not.toContain(HELD_LINE);
		closing = owner.close();
		closeReturnedWhileHeld = await endsMeanwhile(closing);
	} finally {
		gate.release();
		await Promise.allSettled([writing, closing]);
		await writer.close();
	}
	await closing;
	expect({ closeReturnedWhileHeld, workerLineStored: (await readStored(workerFile))?.includes(HELD_LINE) }).toEqual({
		closeReturnedWhileHeld: false,
		workerLineStored: true,
	});
}

test("close waits for the old worker after a same-ID switch between filenames without the ID (map-backed)", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "same-id-switch-idless-"));
	const backend = new HeldBackend(HELD_LINE);
	try {
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await checkClose(
			storage,
			dir,
			{ entered: backend.issued.promise, release: () => backend.release() },
			async file => backend.files.get(file),
		);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 15_000);

for (const { adapter, url } of ROW_LEASE_BACKENDS.filter(({ adapter }) => adapter === "postgres")) {
	test.skipIf(!url)(
		"close waits for the old worker after a same-ID switch between filenames without the ID (PostgreSQL)",
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(HELD_LINE);
			try {
				// Use the same switching semantics as the map case. Lease refusal could move the manager to an entirely new ID.
				const storage = await db.open({ claims: false, lease: STILL, wrap: client => heldClient(client, hold) });
				await checkClose(
					storage,
					db.dir.path(),
					{ entered: hold.met, release: () => hold.open() },
					async file => (await db.row(file))?.content,
				);
			} finally {
				hold.open();
			}
		},
		30_000,
	);
}

/** The one held line a worker appends, as `SessionManager.appendMessage` would write it. */
function workerLine(text: string): string {
	const timestamp = Date.now();
	return `${JSON.stringify({
		type: "message",
		id: "m2",
		parentId: "m1",
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: text, timestamp },
	})}\n`;
}

/**
 * What a held subagent write of a session named `firstName` does on a store that claims: whether a
 * takeover of the session's lease row is refused while the write is in flight, whether the switch to
 * `secondName` returned while it was held, and whether the line landed in the end.
 *
 * A store that claims fences every write under the session the path belongs to, and a fenced write
 * holds that session's lease row until it ends, so `FOR UPDATE NOWAIT` from another connection is
 * refused while it runs. `sessionLeaseId` reads the session from the filename, which an id-less name
 * does not carry; the only other name for it is the one the manager declared when it claimed the
 * session's own file.
 */
async function heldSubagentWrite(
	adapter: SqlSessionStorageAdapter,
	url: string,
	firstName: string,
	secondName: string,
): Promise<{ takeover: string; switchReturnedWhileHeld: boolean; workerLineStored: boolean }> {
	await using db = await openLeaseDb(adapter, url);
	const dir = db.dir.path();
	const first = path.join(dir, firstName);
	const second = path.join(dir, secondName);
	const workerFile = path.join(first.slice(0, -".jsonl".length), "Worker.jsonl");
	// An earlier process left the three files behind, as the store that claims them finds them: the
	// claiming store writes nothing here before it takes the session over.
	const seed = await db.open({ claims: false, lease: STILL });
	await seed.writeText(first, transcript(PARENT_ID, "first file", dir));
	await seed.writeText(second, transcript(PARENT_ID, "alternate file", dir));
	await seed.writeText(workerFile, transcript(WORKER_ID, "worker already started", dir));
	await seed.drain();
	const hold = holdOn(HELD_LINE);
	const storage = await db.open({ claims: true, lease: STILL, wrap: client => heldClient(client, hold) });
	const owner = await SessionManager.open(first, undefined, storage, { initialCwd: dir, suppressBreadcrumb: true });
	const writer = storage.openWriter(workerFile);
	let writing: Promise<void> | undefined;
	let switching: Promise<void> | undefined;
	try {
		await owner.claimOpenedSession();
		// The lease the manager declared. Without this row the takeover below reads an empty table and
		// could refuse nothing, whatever the write does.
		expect((await db.leases(PARENT_ID)).length).toBe(1);
		writing = writer.append(workerLine(HELD_LINE));
		void writing.catch(() => undefined);
		await Promise.race([
			hold.met,
			writing.then(() => {
				throw new Error("the worker append was not held");
			}),
		]);
		const takeover = await db
			.sql(`SELECT holder FROM ${db.leaseTable} WHERE session_id = @1 FOR UPDATE NOWAIT`, [PARENT_ID])
			.then(
				() => "taken",
				() => "refused",
			);
		switching = owner.setSessionFile(second);
		void switching.catch(() => undefined);
		const switchReturnedWhileHeld = await endsMeanwhile(switching);
		hold.open();
		await writing;
		await switching;
		return {
			takeover,
			switchReturnedWhileHeld,
			workerLineStored: (await db.row(workerFile))?.content.includes(HELD_LINE) ?? false,
		};
	} finally {
		hold.open();
		await Promise.allSettled([writing, switching]);
		await writer.close().catch(() => undefined);
		await owner.close().catch(() => undefined);
	}
}

for (const { adapter, url } of ROW_LEASE_BACKENDS.filter(({ adapter }) => adapter === "postgres")) {
	test.skipIf(!url)(
		"a held subagent write of an id-less session runs under the lease its manager declared, as one of a named session does (PostgreSQL)",
		async () => {
			// The stem arm is the control and the measure: the same scenario under a name `sessionLeaseId`
			// can read, where the lease already holds. The id-less arm must do what it does, step for step.
			// How long the switch waits is the drain's answer, not the lease's, and it differs between the
			// trees this row runs on, so it is compared rather than fixed; the lease facts are absolute.
			const stem = await heldSubagentWrite(
				adapter,
				url ?? "",
				`2026-11-17T00-00-00-000Z_${PARENT_ID}.jsonl`,
				`2026-11-17T00-00-00-001Z_${PARENT_ID}.jsonl`,
			);
			const idless = await heldSubagentWrite(adapter, url ?? "", "current.jsonl", "alternate.jsonl");
			console.log("IDLESS_LEASE", JSON.stringify({ stem, idless }));
			expect({ stem, idless }).toEqual({
				stem: {
					takeover: "refused",
					switchReturnedWhileHeld: stem.switchReturnedWhileHeld,
					workerLineStored: true,
				},
				idless: {
					takeover: "refused",
					switchReturnedWhileHeld: stem.switchReturnedWhileHeld,
					workerLineStored: true,
				},
			});
		},
		60_000,
	);

	test.skipIf(!url)(
		"a store that claims says which writes it ran under no lease, and says nothing of one its claim covers (PostgreSQL)",
		async () => {
			// The other half of the same rule: a write no lease of this store covers runs outside every fence,
			// and nothing but this line can show it. A write the manager's declared lease covers is the control
			// in the same run: it is fenced, so it is not reported, and a line for everything would say nothing.
			await using db = await openLeaseDb(adapter, url ?? "");
			const dir = db.dir.path();
			const owned = path.join(dir, "current.jsonl");
			const ownedWorker = path.join(dir, "current", "Worker.jsonl");
			const orphan = path.join(dir, "orphan", "Worker.jsonl");
			const storage = await db.open({ claims: true, lease: STILL });
			const release = await storage.acquireSessionClaim?.(PARENT_ID, owned);
			expect(release).toBeFunction();
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			const reported = (file: string): number =>
				warn.mock.calls.filter(call => {
					const details: unknown = call[1];
					return !!details && typeof details === "object" && "path" in details && details.path === file;
				}).length;
			try {
				await storage.writeText(ownedWorker, transcript(WORKER_ID, "under the declared lease", dir));
				await storage.writeText(orphan, transcript(WORKER_ID, "under no lease", dir));
				await storage.writeText(orphan, transcript(WORKER_ID, "under no lease, again", dir));
				await storage.drain();
				expect({
					unleased: reported(orphan),
					underTheClaim: reported(ownedWorker),
					orphanStored: (await db.row(orphan))?.content.includes("under no lease, again") ?? false,
					workerStored: (await db.row(ownedWorker))?.content.includes("under the declared lease") ?? false,
				}).toEqual({ unleased: 2, underTheClaim: 0, orphanStored: true, workerStored: true });
			} finally {
				warn.mockRestore();
				release?.();
			}
		},
		30_000,
	);
}
