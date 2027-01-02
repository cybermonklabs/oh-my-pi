/**
 * A server ends a connection after its first FATAL, and the store reads why from that FATAL: 25P03, the end of an
 * idle transaction, says nothing of it committed, so the store runs the write again. A pooler between them passes
 * the server's FATAL on and then sends its own, and the store must still read the server's. These rows open the
 * store's PostgreSQL client through a TCP relay to a real PostgreSQL that writes a pooler's wire; they run where
 * `OMP_TEST_SQL_POSTGRES_URL` names a server that takes a connection without TLS, not through a pooler.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import postgres from "postgres";
import { errorResponse, type PostgresRelayOptions, postgresRelay } from "../helpers/postgres-relay";

const STORE_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL ?? STORE_URL;
const RELAYED =
	!!STORE_URL &&
	!process.env.OMP_TEST_SQL_POSTGRES_POOLER &&
	!/[?&]sslmode=(?:require|verify)/.test(STORE_URL) &&
	!/[?&]path=/i.test(STORE_URL);

/** The code and SQLSTATE of the store's error, and those of its cause. */
function shape(error: unknown): { code: unknown; errno: unknown; cause?: unknown } {
	const { code, errno, cause } = (error ?? {}) as { code?: unknown; errno?: unknown; cause?: unknown };
	if (cause === undefined) return { code, errno };
	return { code, errno, cause: shape(cause) };
}

function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(err: unknown) => err,
	);
}

/** Time for the client to read what the relay passed on before the test sends its next statement. */
const READ_MS = 200;

describe.skipIf(!RELAYED)("the SQL session store's PostgreSQL client behind a pooler that adds its own FATAL", () => {
	const cleanup: Array<() => PromiseLike<void> | void> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	async function relayedClient(options: PostgresRelayOptions) {
		const relay = await postgresRelay(STORE_URL as string, options);
		cleanup.push(() => relay[Symbol.asyncDispose]());
		const client = new PostgresStoreClient(relay.url, { max: 1, idleTimeoutSeconds: 60 });
		cleanup.push(() => client.end());
		return { relay, client };
	}

	/** Terminate the backend of `reserved` from the admin login, as an administrator's `pg_terminate_backend` does. */
	async function terminateBackend(reserved: { unsafe(query: string): Promise<unknown> }) {
		const [row] = (await reserved.unsafe("SELECT pg_backend_pid() AS pid")) as Array<{ pid: number }>;
		const admin = postgres(ADMIN_URL as string, { max: 1, onnotice: () => {} });
		try {
			await admin`SELECT pg_terminate_backend(${row?.pid ?? 0})`;
		} finally {
			await admin.end();
		}
	}

	it("gives a COMMIT sent after the server ended its idle transaction, and answered by the pooler's FATAL, the server's 25P03", async () => {
		const { relay, client } = await relayedClient({ afterFatal: "pooler-at-next-request" });
		const reserved = await client.reserve();
		cleanup.push(() => reserved.release());
		await reserved.unsafe("BEGIN");
		await reserved.unsafe("SET LOCAL idle_in_transaction_session_timeout = '150ms'");
		await relay.fatalPassed;
		await Bun.sleep(READ_MS);
		const error = await rejection(reserved.unsafe("COMMIT"));
		expect({ error: shape(error), commitHeld: relay.heldBytes() > 0 }).toEqual({
			error: { code: "ERR_POSTGRES_SERVER_ERROR", errno: "25P03" },
			commitHeld: true,
		});
	});

	it("gives a transaction whose COMMIT the pooler's FATAL answers after the server ended it the server's 25P03", async () => {
		const { relay, client } = await relayedClient({ afterFatal: "pooler-at-next-request" });
		const error = await rejection(
			client.transaction(async transaction => {
				await transaction.unsafe("SET LOCAL idle_in_transaction_session_timeout = '150ms'");
				await relay.fatalPassed;
				await Bun.sleep(READ_MS);
			}),
		);
		expect({ error: shape(error), commitHeld: relay.heldBytes() > 0 }).toEqual({
			error: { code: "ERR_POSTGRES_SERVER_ERROR", errno: "25P03" },
			commitHeld: true,
		});
	});

	it("gives the statement after the server terminated the backend its 57P01, not an ERROR that came before it", async () => {
		const { relay, client } = await relayedClient({
			beforeFatal: errorResponse("ERROR", "22012", "division by zero"),
			afterFatal: "close",
		});
		const reserved = await client.reserve();
		cleanup.push(() => reserved.release());
		await terminateBackend(reserved);
		await relay.fatalPassed;
		await Bun.sleep(READ_MS);
		const error = await rejection(reserved.unsafe("SELECT 1"));
		expect(shape(error)).toEqual({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P01" });
	});

	it("reports a COMMIT the pooler's FATAL answers after the connection kept a PANIC as a closed connection: whether it committed is unknown", async () => {
		const { relay, client } = await relayedClient({
			replaceFatal: errorResponse("PANIC", "XX000", "could not write to file"),
			afterFatal: "pooler-at-next-request",
		});
		const reserved = await client.reserve();
		cleanup.push(() => reserved.release());
		await reserved.unsafe("BEGIN");
		await terminateBackend(reserved);
		await relay.fatalPassed;
		await Bun.sleep(READ_MS);
		const error = await rejection(reserved.unsafe("COMMIT"));
		expect({
			error: shape(error),
			unknown: String((error as Error | undefined)?.message).includes("whether it committed is unknown"),
			causeSeverity: ((error as Error | undefined)?.cause as { severity?: unknown } | undefined)?.severity,
			commitHeld: relay.heldBytes() > 0,
		}).toEqual({
			error: {
				code: "ERR_POSTGRES_CONNECTION_CLOSED",
				errno: undefined,
				cause: { code: "ERR_POSTGRES_SERVER_ERROR", errno: "XX000" },
			},
			unknown: true,
			causeSeverity: "PANIC",
			commitHeld: true,
		});
	});
});
