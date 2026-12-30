/**
 * A store's reads run on a pool of their own (`SqlSessionStorageOptions.readClient`), so a read never waits for a
 * connection a write holds. On one shared pool of two, a `history://` read of a running agent waited until the
 * server ended two write transactions that sat idle in transaction (SQLSTATE 25P03), up to the write idle cap.
 */
import { describe, expect, it } from "bun:test";
import { SESSION_SQL_READ_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, until, userTurn } from "./sql-session-lease-fixture";

/** Holds the next `max` write transactions open, before their COMMIT, until {@link open}. */
class HeldWrites {
	readonly #gate = Promise.withResolvers<void>();
	#armed = false;
	held = 0;

	constructor(readonly max: number) {}

	arm(): void {
		this.#armed = true;
	}

	open(): void {
		this.#armed = false;
		this.#gate.resolve();
	}

	async #hold(): Promise<void> {
		if (!this.#armed || this.held >= this.max) return;
		this.held++;
		await this.#gate.promise;
	}

	/**
	 * `client`, whose write transactions wait at the gate: on PostgreSQL a reserved connection whose opening was
	 * `READ WRITE` waits before it sends `COMMIT`; on MySQL a `transaction()` waits after its work, before Bun
	 * commits it. Either way the transaction keeps its connection, idle, as a write does while its process is busy.
	 */
	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const reserve = client.reserve?.bind(client);
		return {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback =>
				client.transaction(async transaction => {
					await callback(transaction);
					await this.#hold();
				}),
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve && {
				reserve: async (): Promise<SqlSessionStorageReservedConnection> => {
					const connection = await reserve();
					let write = false;
					let first = true;
					return {
						unsafe: async (query, values) => {
							if (first) write = /^BEGIN\b[^;]*\bREAD WRITE\b/.test(query);
							first = false;
							if (write && query === "COMMIT") await this.#hold();
							return connection.unsafe(query, values);
						},
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			}),
		};
	}
}

describe.each(ROW_LEASE_BACKENDS.filter(backend => backend.url))(
	"a read on the store's read pool ($adapter)",
	({ adapter, url }) => {
		it("reads a session while two write transactions sit idle on both write connections", async () => {
			if (!url) throw new Error(`no ${adapter} URL`);
			await using db = await openLeaseDb(adapter, url);
			const writes = new HeldWrites(2);
			// The deployed widths: two write connections (the fixture's default) and the read pool.
			const storage = await db.open({
				lease: STILL,
				readPoolMax: SESSION_SQL_READ_POOL_MAX,
				wrap: client => writes.wrap(client),
			});
			const open = (file: string) =>
				SessionManager.open(file, undefined, storage, { initialCwd: "/cwd", suppressBreadcrumb: true });
			const file = db.dir.join("target.jsonl");
			const target = await open(file);
			target.appendMessage(userTurn("the transcript a read asks for"));
			target.appendMessage(assistant("its answer"));
			await target.flush();
			const first = await open(db.dir.join("w1.jsonl"));
			const second = await open(db.dir.join("w2.jsonl"));
			const third = await open(db.dir.join("w3.jsonl"));
			for (const manager of [first, second, third]) {
				manager.appendMessage(userTurn("seed"));
				await manager.flush();
			}
			const stored = await storage.readText(file);
			try {
				writes.arm();
				first.appendMessage(userTurn("held on the first write connection"));
				second.appendMessage(userTurn("held on the second write connection"));
				await until(() => writes.held === 2, 10_000, { what: "two write transactions held before COMMIT" });
				// The control: a third write waits, as both write connections are held.
				let thirdLanded = false;
				third.appendMessage(userTurn("queued for a write connection"));
				const landing = third.flush().then(() => {
					thirdLanded = true;
				});
				let read: string | undefined;
				const reading = storage.readText(file).then(text => {
					read = text;
				});
				await until(() => read !== undefined, 10_000, { what: "the read while both write connections are held" });
				expect({ read, thirdLanded }).toEqual({ read: stored, thirdLanded: false });
				writes.open();
				await Promise.all([reading, landing, first.flush(), second.flush()]);
				expect(thirdLanded).toBe(true);
			} finally {
				writes.open();
				for (const manager of [target, first, second, third]) await manager.close();
			}
		}, 60_000);

		// A read on the read pool runs on another connection than the store's own open write, so it cannot see that
		// write's uncommitted rows. No read needs them: a read of a path waits for that path's own writes to commit,
		// then sees them on the read pool; a read of another path runs while the write is open.
		it("reads a session's own open write once it commits, and another session meanwhile", async () => {
			if (!url) throw new Error(`no ${adapter} URL`);
			await using db = await openLeaseDb(adapter, url);
			const writes = new HeldWrites(1);
			const storage = await db.open({
				lease: STILL,
				readPoolMax: SESSION_SQL_READ_POOL_MAX,
				wrap: client => writes.wrap(client),
			});
			const open = (file: string) =>
				SessionManager.open(file, undefined, storage, { initialCwd: "/cwd", suppressBreadcrumb: true });
			const file = db.dir.join("target.jsonl");
			const otherFile = db.dir.join("other.jsonl");
			const target = await open(file);
			const other = await open(otherFile);
			for (const manager of [target, other]) {
				manager.appendMessage(userTurn("committed before the write"));
				await manager.flush();
			}
			const before = await storage.readText(file);
			const otherStored = await storage.readText(otherFile);
			try {
				writes.arm();
				target.appendMessage(userTurn("the open write's row"));
				await until(() => writes.held === 1, 10_000, { what: "the store's own write held before COMMIT" });
				let own: string | undefined;
				const owning = storage.readText(file).then(text => {
					own = text;
				});
				expect(await storage.readText(otherFile)).toBe(otherStored);
				expect(own).toBeUndefined();
				writes.open();
				await owning;
				await target.flush();
				expect(own?.startsWith(before)).toBe(true);
				expect(own).toContain("the open write's row");
				expect(own).toBe(await storage.readText(file));
			} finally {
				writes.open();
				for (const manager of [target, other]) await manager.close();
			}
		}, 60_000);
	},
);
