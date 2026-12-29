import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
