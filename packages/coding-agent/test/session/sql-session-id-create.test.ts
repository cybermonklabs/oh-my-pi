/** Confirm creation claims before publication, and keep conditional-header races single-writer. */
import { describe, expect, it, setSystemTime } from "bun:test";
import * as path from "node:path";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionIdCreation } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { LEASE_BACKENDS, LeaseProcess, openLeaseDb } from "./sql-session-lease-fixture";

const ID = "019ea530-5e55-7000-8000-0000000051c1";

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a new explicit session id on SQL storage (${adapter})`, () => {
		it("confirms the claim before checking the store or publishing the header", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const store = await db.open();
			await using other = await LeaseProcess.start(
				{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable },
				db.dir.join("competitor"),
			);
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(store);
			let manager: SessionManager | undefined;
			try {
				const dir = db.dir.join("sessions");
				const creation = await SessionManager.createWithSessionId(db.dir.path(), dir, ID, async () => {
					expect(await db.paths(), "nothing published before the held-id check").toEqual([]);
					const claim = await other.run({ op: "claim", sessionId: ID, path: path.join(dir, `other_${ID}.jsonl`) });
					const competing = claim.held === false ? null : claim;
					try {
						expect(competing, "the database already excludes another store").toBeNull();
					} finally {
						if (claim.held) await other.run({ op: "release", sessionId: ID });
					}
					return false;
				});
				expect(creation.status).toBe("created");
				if (creation.status !== "created") throw new Error("the id was not created");
				manager = creation.manager;
				expect(await readSessionHeaderId(manager.getSessionFile() ?? "", store)).toBe(ID);
				expect(await db.paths()).toEqual([manager.getSessionFile()!]);
			} finally {
				await manager?.close();
				setDefaultSessionStorage(previous);
			}
		}, 120_000);

		it("returns held without publishing when another launch stored the id before the recheck", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const store = await db.open();
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(store);
			try {
				const creation = await SessionManager.createWithSessionId(
					db.dir.path(),
					db.dir.join("sessions"),
					ID,
					async () => true,
				);
				expect(creation).toEqual({ status: "held" });
				expect(await db.paths()).toEqual([]);
			} finally {
				setDefaultSessionStorage(previous);
			}
		}, 120_000);
	});
}

for (const clock of ["the same millisecond", "different milliseconds"] as const) {
	it(`keeps exactly one header when two no-claims launches race at ${clock}`, async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client, claims: false });
		const previous = defaultSessionStorage();
		setDefaultSessionStorage(storage);
		const dir = path.resolve("/sessions/explicit-id-race");
		let first: SessionIdCreation | undefined;
		let second: SessionIdCreation | undefined;
		const isHeld = async () =>
			(await resolveResumableSession(ID, "/work", dir, storage, { exactId: true })) !== undefined;
		try {
			setSystemTime(new Date("2026-11-02T10:00:00.000Z"));
			first = await SessionManager.createWithSessionId("/work", dir, ID, async () => {
				const held = await isHeld();
				if (clock === "different milliseconds") setSystemTime(new Date("2026-11-02T10:00:00.001Z"));
				second = await SessionManager.createWithSessionId("/work", dir, ID, isHeld);
				return held;
			});
			expect([first.status, second?.status].sort()).toEqual(["created", "owned-elsewhere"]);
			await storage.refresh?.();
			expect(storage.listFilesSync(dir, "*.jsonl")).toHaveLength(1);
		} finally {
			setSystemTime();
			for (const creation of [first, second]) {
				if (creation?.status === "created") await creation.manager.close();
			}
			setDefaultSessionStorage(previous);
			await client.end();
		}
	});
}
