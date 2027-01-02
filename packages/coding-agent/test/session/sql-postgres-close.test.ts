/**
 * How the store's PostgreSQL client closes a reserved connection, against a fake server that keeps what each
 * connection sent. No database is needed.
 *
 * The store closes a reservation (instead of releasing it) when its connection may be unfit to lend again: after
 * an error, or with a transaction left open. postgres.js 4.4.0 has no close for a reservation, only a release that
 * lends the connection on, so the client closes the postgres.js connection the reservation's statements ran on:
 * the server sees a Terminate and no statement, as with Bun's SQL `close()`. A reservation that ran no statement
 * names no connection; the client then opens a transaction and releases, as the pool closes a connection released
 * inside one, which costs the server one `BEGIN`. Either way no later statement runs on that connection.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { type Answer, type FakePostgres, fakePostgres } from "../helpers/fake-postgres";

/** Answers `BEGIN` as a server does, opening a transaction, and any other statement as a read outside one. */
function answers(query: string): Answer {
	return query === "BEGIN" ? { tag: "BEGIN", status: "T" } : { tag: "SELECT 0", status: "I" };
}

describe("the SQL session store's PostgreSQL client, closing a reserved connection", () => {
	const cleanup: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** A fake server and a store client of one connection on it. */
	function open(): { fake: FakePostgres; client: PostgresStoreClient } {
		const fake = fakePostgres(answers);
		cleanup.push(() => fake.stop());
		const client = new PostgresStoreClient(fake.url, { max: 1, idleTimeoutSeconds: 60 });
		cleanup.push(() => client.end());
		return { fake, client };
	}

	/**
	 * Wait for the fake to see its first connection close, run one more statement on `client`'s pool, and return the
	 * messages each of the fake's connections then holds: a connection lent again holds that statement. The two
	 * seconds bound only a close that never comes, so such a failure shows those messages rather than a timeout.
	 */
	async function afterClose(fake: FakePostgres, client: PostgresStoreClient): Promise<string[][]> {
		await Promise.race([fake.connections[0]?.closed, Bun.sleep(2000)]);
		await client.unsafe("SELECT 2");
		return fake.connections.map(connection => [...connection.messages]);
	}

	it("ends the connection its statements ran on with a Terminate and no statement, and lends it to nobody", async () => {
		const { fake, client } = open();
		const reserved = await client.reserve();
		await reserved.unsafe("SELECT 1");
		await reserved.close();
		expect(await afterClose(fake, client)).toEqual([["Q SELECT 1", "X"], ["Q SELECT 2"]]);
	});

	it("ends a reservation that ran no statement with one BEGIN, and lends its connection to nobody", async () => {
		const { fake, client } = open();
		const reserved = await client.reserve();
		await reserved.close();
		expect(await afterClose(fake, client)).toEqual([["Q BEGIN", "X"], ["Q SELECT 2"]]);
	});
});
