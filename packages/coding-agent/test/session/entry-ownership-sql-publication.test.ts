import * as path from "node:path";
import { expect, it, spyOn } from "bun:test";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { SessionLeaseLostError } from "../../src/session/session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";

const sqlTestUrl = process.env.LEGION_TEST_PG_DSN ?? process.env.OMP_TEST_SQL_POSTGRES_URL;
const lease = { heartbeatMs: 75, expiryMs: 5_000 };

for (const alreadyLost of [false, true]) {
	it.skipIf(!sqlTestUrl)(
		`A${alreadyLost ? "68" : "67"} fences a ${alreadyLost ? "new callback on an already-lost" : "current lost"} SQL lease before batch observers run`,
		async () => {
			await using db = await openLeaseDb("postgres", sqlTestUrl!);
			const storage = await db.open({ lease });
			const initialStorage = alreadyLost ? await db.open({ lease }) : storage;
			const creator = SessionManager.create(db.dir.path(), db.dir.path(), initialStorage);
			const root = creator.appendMessage({ role: "user", content: "durable root", timestamp: 1 });
			await creator.ensureOnDisk();
			const source = creator.getSessionFile()!;
			const id = creator.getSessionId();
			if (alreadyLost) await creator.close();

			const loss = Promise.withResolvers<void>();
			const release = await storage.acquireSessionClaim!(id, source, { onLost: () => loss.resolve() });
			expect(release).toBeFunction();
			const [originalLease] = await db.leases(id);
			expect(originalLease).toBeDefined();
			const replacementHolder = Bun.randomUUIDv7();
			const takeLease = () =>
				db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, [replacementHolder, id]);
			let releaseLate: (() => void) | null | undefined;
			if (alreadyLost) {
				await takeLease();
				await withTimeout(loss.promise, 5_000, "first SQL lease-loss broadcast did not arrive");
				expect(storage.sessionClaimLost!(id)).toBe(true);
				const late = Promise.withResolvers<void>();
				releaseLate = storage.claimSession!(id, source, { onLost: () => late.resolve() });
				expect(releaseLate).toBeFunction();
				await withTimeout(late.promise, 5_000, "already-lost SQL enrollment ran no callback");
			}

			const manager = alreadyLost
				? await SessionManager.open(source, db.dir.path(), storage, { suppressBreadcrumb: true })
				: creator;
			expect(manager.getSessionFile()).toBe(source);
			expect(manager.getLeafId()).toBe(root);
			const entered = Promise.withResolvers<string>();
			const resume = Promise.withResolvers<void>();
			const write = storage.writeLinesAtomic!.bind(storage);
			let first = true;
			const spy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				if (first) {
					sourceWritePending = true;
					first = false;
					entered.resolve(file);
					try {
						await resume.promise;
					} finally {
						sourceWritePending = false;
					}
				}
				return write(file, lines, options);
			});
			const notices: unknown[][] = [];
			const files: unknown[][] = [];
			const stopNotice = manager.onPersistenceNotice(notice =>
				notices.push([notice.from, notice.to, manager.getLeafId()]),
			);
			const stopFile = manager.onSessionFileChanged(() =>
				files.push([manager.getSessionFile(), manager.getLeafId()]),
			);
			let staged!: string;
			let settled = false;
			let sourceWritePending = false;
			const enrollments: unknown[][] = [];
			const accepted: unknown[][] = [];
			const claim = storage.claimSession!.bind(storage);
			const observeClaim = alreadyLost
				? spyOn(storage, "claimSession").mockImplementation((sessionId, file, options) => {
						if (sessionId !== id || file !== source || !options?.onLost) {
							return claim(sessionId, file, options);
						}
						const onLost = options.onLost;
						const enrolled = claim(sessionId, file, {
							...options,
							onLost: () => {
								const before = manager.getSessionFile();
								const pending = sourceWritePending && !settled;
								try {
									onLost();
								} finally {
									accepted.push([sessionId, before, manager.getSessionFile(), pending, staged]);
								}
							},
						});
						enrollments.push([sessionId, file, storage.sessionClaimLost!(id), !!enrolled, staged]);
						return enrolled;
					})
				: undefined;
			const batch = manager
				.appendEntriesAtomically(() => {
					staged = manager.appendCustomEntry("staged under SQL lease");
				})
				.finally(() => {
					settled = true;
				});
			void batch.catch(() => undefined);
			try {
				expect(await withTimeout(entered.promise, 5_000, "SQL replacement did not pause")).toBe(source);
				if (!alreadyLost) {
					await takeLease();
					await withTimeout(loss.promise, 5_000, "current SQL lease-loss broadcast did not arrive");
				}
				// Give an already-lost registration's queued callback its own turn.
				await Promise.resolve();
				const destination = manager.getSessionFile()!;
				expect(destination).not.toBe(source);
				if (alreadyLost) {
					expect(enrollments).toEqual([[id, source, true, true, staged]]);
					expect(accepted).toEqual([[id, source, destination, true, staged]]);
					console.info("A68 manager enrollment", JSON.stringify({ enrollments, accepted }));
				}
				expect(storage.sessionClaimLost!(id)).toBe(true);
				expect(settled).toBe(false);
				expect(manager.getEntry(staged)).toBeDefined();
				expect(notices).toEqual([]);
				expect(files).toEqual([]);
				// A fresh write on the abandoned source must still refuse the real lease.
				await expect(write(source, ["unpublished source write\n"])).rejects.toBeInstanceOf(SessionLeaseLostError);
				expect((await db.row(source))?.content).not.toContain("unpublished source write");
				resume.resolve();
				await batch;
				expect(notices).toEqual([[source, destination, staged]]);
				expect(files).toEqual([[destination, staged]]);
				expect((await db.row(destination))?.content).toContain(staged);
			} finally {
				resume.resolve();
				stopNotice();
				stopFile();
				await batch.catch(() => undefined);
				spy.mockRestore();
				observeClaim?.mockRestore();
				releaseLate?.();
				release?.();
				await manager.close();
			}
		},
	);
}

it.skipIf(!sqlTestUrl)(
	"A44 admits a SQL child rewrite at the parent sibling before notifying about the move",
	async () => {
		await using db = await openLeaseDb("postgres", sqlTestUrl!);
		const storage = await db.open({ lease });
		const parent = SessionManager.create(db.dir.path(), db.dir.path(), storage);
		parent.appendMessage({ role: "user", content: "parent root", timestamp: 1 });
		await parent.ensureOnDisk();
		const parentId = parent.getSessionId();
		const oldParent = parent.getSessionFile()!;
		const childName = "Worker.jsonl";
		const childFile = path.join(oldParent.slice(0, -".jsonl".length), childName);
		await storage.writeText(
			childFile,
			`${JSON.stringify({
				type: "session",
				version: 3,
				cwd: db.dir.path(),
				id: "Worker",
				timestamp: "2026-01-01T00:00:00.000Z",
			})}\n`,
		);
		await storage.drain(childFile);
		const child = await SessionManager.open(childFile, db.dir.path(), storage, { suppressBreadcrumb: true });
		const id = child.appendMessage({ role: "user", content: "child root", timestamp: 2 });
		await child.flush();
		expect(child.getSessionFile()).toBe(childFile);
		expect(await db.leases(parentId)).toHaveLength(1);
		const writes = spyOn(storage, "writeLinesSync");
		const noticeSeen = Promise.withResolvers<unknown[]>();
		let appended: string | undefined;
		const stop = child.onPersistenceNotice(notice => {
			if (notice.from !== childFile) return;
			const handled = writes.mock.calls.some(([file]) => file === notice.to);
			noticeSeen.resolve([notice.from, notice.to, child.getSessionFile(), child.getLeafId(), handled]);
			appended = child.appendCustomEntry("child observer");
		});
		try {
			await db.sql(`UPDATE ${db.leaseTable} SET holder = @1 WHERE session_id = @2`, [Bun.randomUUIDv7(), parentId]);
			const seen = await withTimeout(
				noticeSeen.promise,
				6_000,
				"the child did not follow the live parent's sibling",
			);
			const movedParent = parent.getSessionFile()!;
			expect(movedParent).not.toBe(oldParent);
			const movedChild = path.join(movedParent.slice(0, -".jsonl".length), childName);
			expect(seen).toEqual([childFile, movedChild, movedChild, id, true]);
			expect(appended).toBeDefined();
			expect(child.getEntry(appended!)?.parentId).toBe(id);
			await child.flush();
			await parent.flush();
			expect((await db.row(movedChild))?.content).toContain(appended!);
			expect((await db.row(childFile))?.content).not.toContain(appended!);
		} finally {
			stop();
			writes.mockRestore();
			await child.close();
			await parent.close();
		}
	},
);
