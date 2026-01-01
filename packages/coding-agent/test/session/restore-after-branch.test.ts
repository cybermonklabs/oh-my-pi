import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { endsMeanwhile, HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript } from "./sql-session-lease-fixture";

const SESSION_ID = "01a1f000-0000-7000-8000-0000000000c3";
const COPIED_LINE = "the user turn copied into the new branch";

async function checkClose(
	storage: SessionStorage,
	dir: string,
	gate: { entered: Promise<void>; holdBranch(file: string): void; release(): void },
	readStored: (file: string) => Promise<string | undefined>,
): Promise<void> {
	const original = path.join(dir, "source.jsonl");
	await storage.writeText(original, transcript(SESSION_ID, COPIED_LINE, dir));
	const manager = await SessionManager.open(original, undefined, storage, {
		initialCwd: dir,
		suppressBreadcrumb: true,
	});
	await manager.flush();
	const snapshot = manager.captureState();
	const leaf = manager.getLeafId();
	if (!leaf) throw new Error("The source transcript has no turn to branch from");
	const branch = manager.createBranchedSession(leaf);
	if (!branch || branch === original) throw new Error("The manager did not create a distinct branch path");
	// The branch has queued its publish. The backend send runs after this synchronous turn.
	gate.holdBranch(branch);

	let closing: Promise<void> | undefined;
	let storedAtClose: Promise<boolean> | undefined;
	let closeReturnedWhileHeld: boolean;
	try {
		await gate.entered;
		expect(await readStored(branch)).toBeUndefined();
		manager.restoreState(snapshot);
		expect(manager.getSessionFile()).toBe(original);
		closing = manager.close();
		storedAtClose = closing.then(async () => (await readStored(branch))?.includes(COPIED_LINE) ?? false);
		closeReturnedWhileHeld = await endsMeanwhile(closing);
	} finally {
		gate.release();
		await Promise.allSettled([closing, storedAtClose]);
		await storage.drain(branch);
	}

	expect({ closeReturnedWhileHeld, branchStoredAtClose: await storedAtClose }).toEqual({
		closeReturnedWhileHeld: false,
		branchStoredAtClose: true,
	});
	expect(await readStored(branch)).toContain(COPIED_LINE);
}

test("close waits for the manager's branch journal after restoring the source snapshot (map-backed)", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "restore-after-branch-"));
	let branch: string | undefined;
	const backend = new HeldBackend((file, body) => file === branch && body.includes(COPIED_LINE));
	try {
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await checkClose(
			storage,
			dir,
			{
				entered: backend.issued.promise,
				holdBranch: file => {
					branch = file;
				},
				release: () => backend.release(),
			},
			async file => backend.files.get(file),
		);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 15_000);

for (const { adapter, url } of ROW_LEASE_BACKENDS.filter(({ adapter }) => adapter === "postgres")) {
	test.skipIf(!url)(
		"close waits for the manager's branch journal after restoring the source snapshot (PostgreSQL)",
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holdOn(COPIED_LINE);
			let branch: string | undefined;
			try {
				const storage = await db.open({
					claims: false,
					lease: STILL,
					wrap: client =>
						heldClient(client, {
							...hold,
							async pass(values) {
								const target = branch;
								if (
									target &&
									values?.some(
										value =>
											value === target ||
											(typeof value === "string" && value.startsWith(`${target}#staging-`)),
									)
								) {
									await hold.pass(values);
								}
							},
						}),
				});
				await checkClose(
					storage,
					db.dir.path(),
					{
						entered: hold.met,
						holdBranch: file => {
							branch = file;
						},
						release: () => hold.open(),
					},
					async file => (await db.row(file))?.content,
				);
			} finally {
				hold.open();
			}
		},
		30_000,
	);
}
