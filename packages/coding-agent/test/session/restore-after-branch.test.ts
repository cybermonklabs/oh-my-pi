import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SessionStorage, sessionLeaseId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { endsMeanwhile, HeldBackend, heldClient, holdOn } from "./held-session-backend";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript } from "./sql-session-lease-fixture";

const SESSION_ID = "01a1f000-0000-7000-8000-0000000000c3";
const WORKER_ID = "01a1f000-0000-7000-8000-0000000000c4";
const COPIED_LINE = "the user turn copied into the new branch";
const WORKER_LINE = "the source's subagent finished during the restore";

/**
 * Which write is held while the manager branches off `source.jsonl` and the restore brings it back.
 *
 * `branch`: the branch's own journal. Production names the branch `<stamp>_<new id>.jsonl`, and that name carries a
 * lease key (`sessionLeaseId`), so this arm cannot see a drain that waits only for writes whose filename has one.
 * No test can rename what production generates.
 * `source subagent`: a subagent of the source appends to `source/Worker.jsonl`, a write the manager does not make
 * itself, so only the store's drain reaches it. No path in this arm carries a key, so a drain keyed on filenames
 * misses it. A write of the manager's own would not do: close queues behind it on the manager's disk queue whatever
 * the drain does.
 */
const ARMS = [
	{ held: "branch", line: COPIED_LINE, name: "the manager's branch journal" },
	{ held: "source subagent", line: WORKER_LINE, name: "a subagent write under the id-less source" },
] as const;
type Arm = (typeof ARMS)[number];

function workerLine(text: string): string {
	const timestamp = Date.now();
	const entry = {
		type: "message",
		id: "w2",
		parentId: "w1",
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: text, timestamp },
	};
	return `${JSON.stringify(entry)}\n`;
}

async function checkClose(
	storage: SessionStorage,
	dir: string,
	arm: Arm,
	gate: { entered: Promise<void>; hold(file: string): void; release(): void },
	readStored: (file: string) => Promise<string | undefined>,
): Promise<void> {
	const original = path.join(dir, "source.jsonl");
	const worker = path.join(dir, "source", "Worker.jsonl");
	await storage.writeText(original, transcript(SESSION_ID, COPIED_LINE, dir));
	await storage.writeText(worker, transcript(WORKER_ID, "the subagent started", dir));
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
	const held = arm.held === "branch" ? branch : worker;
	// The branch has queued its publish. The backend send runs after this synchronous turn.
	gate.hold(held);
	const writer = arm.held === "source subagent" ? storage.openWriter(worker) : undefined;
	const writing = writer?.append(workerLine(WORKER_LINE));
	// Which arm can see a drain keyed on filenames: the branch's name carries a key, the source's subtree does not.
	expect({ source: sessionLeaseId(original) ?? null, heldHasKey: sessionLeaseId(held) !== undefined }).toEqual({
		source: null,
		heldHasKey: arm.held === "branch",
	});

	let closing: Promise<void> | undefined;
	let storedAtClose: Promise<boolean> | undefined;
	let closeReturnedWhileHeld: boolean;
	try {
		await Promise.race([
			gate.entered,
			writing?.then(() => {
				throw new Error("The subagent append bypassed the backend gate");
			}),
		]);
		expect((await readStored(held)) ?? "").not.toContain(arm.line);
		manager.restoreState(snapshot);
		expect(manager.getSessionFile()).toBe(original);
		closing = manager.close();
		storedAtClose = closing.then(async () => (await readStored(held))?.includes(arm.line) ?? false);
		closeReturnedWhileHeld = await endsMeanwhile(closing);
	} finally {
		gate.release();
		await Promise.allSettled([writing, closing, storedAtClose]);
		await writer?.close();
		await storage.drain(held);
	}

	expect({ closeReturnedWhileHeld, heldStoredAtClose: await storedAtClose }).toEqual({
		closeReturnedWhileHeld: false,
		heldStoredAtClose: true,
	});
	expect(await readStored(held)).toContain(arm.line);
}

for (const arm of ARMS) {
	test(`close waits for ${arm.name} after restoring the source snapshot (map-backed)`, async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "restore-after-branch-"));
		let held: string | undefined;
		const backend = new HeldBackend((file, body) => file === held && body.includes(arm.line));
		try {
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await checkClose(
				storage,
				dir,
				arm,
				{
					entered: backend.issued.promise,
					hold: file => {
						held = file;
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
			`close waits for ${arm.name} after restoring the source snapshot (PostgreSQL)`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const hold = holdOn(arm.line);
				let held: string | undefined;
				try {
					const storage = await db.open({
						claims: false,
						lease: STILL,
						wrap: client =>
							heldClient(client, {
								...hold,
								async pass(values) {
									const target = held;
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
						arm,
						{
							entered: hold.met,
							hold: file => {
								held = file;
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
}
