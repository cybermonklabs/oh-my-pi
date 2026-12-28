/**
 * The SQL session store opens a PostgreSQL connection with TLS first when its connection string says
 * `sslnegotiation=direct`, as an actor whose only way to the pooler is a TLS passthrough rule needs: a listener
 * that keeps the first bytes it is sent sees a TLS ClientHello asking for ALPN `postgresql`. The store's former
 * client, Bun's own SQL, sends PostgreSQL's SSLRequest whatever the string says. No database is needed.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/** PostgreSQL's SSLRequest: length 8, code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 0xd2, 0x16, 0x2f]);
/** A TLS record of type handshake (22) whose first message is a ClientHello (1). */
const TLS_HANDSHAKE_RECORD = 0x16;
const CLIENT_HELLO = 0x01;

/** A listener that keeps the first bytes the first connection sends, then closes it. */
function firstBytesListener() {
	const first = Promise.withResolvers<Buffer>();
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket, data) {
				first.resolve(Buffer.from(data));
				socket.end();
			},
		},
	});
	return { port: listener.port, first: first.promise, stop: () => listener.stop(true) };
}

describe("the SQL session store's first bytes to PostgreSQL", () => {
	const cleanup: Array<() => void> = [];
	afterEach(() => {
		for (const step of cleanup.splice(0)) step();
	});

	const dsnFor = (port: number) =>
		`postgres://omp:secret@127.0.0.1:${port}/omp?sslmode=require&sslnegotiation=direct&connect_timeout=5`;

	it("with sslnegotiation=direct, the store sends a TLS ClientHello for ALPN postgresql", async () => {
		const listener = firstBytesListener();
		cleanup.push(listener.stop);
		const dir = TempDir.createSync("@omp-direct-tls-");
		cleanup.push(() => dir.removeSync());
		const dsnFile = dir.join("dsn");
		await Bun.write(dsnFile, dsnFor(listener.port));
		// The store opens through the same resolver omp's start-up uses; the listener ends the connection.
		await expect(
			resolveSessionStorage({
				settings: Settings.isolated(),
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			}),
		).rejects.toThrow();
		const first = await listener.first;
		expect({ record: first[0], message: first[5], alpn: first.includes("postgresql") }).toEqual({
			record: TLS_HANDSHAKE_RECORD,
			message: CLIENT_HELLO,
			alpn: true,
		});
	});

	it("control: the store's former client, Bun's SQL, sends the SSLRequest for the same string", async () => {
		const listener = firstBytesListener();
		cleanup.push(listener.stop);
		const client = new SQL(dsnFor(listener.port));
		// Only the opening matters: the query is left to fail once the client is closed.
		const query = client.unsafe("SELECT 1").catch(() => undefined);
		let first: Buffer;
		try {
			first = await listener.first;
		} finally {
			await client.close({ timeout: 0 }).catch(() => undefined);
			await query;
		}
		expect(first.subarray(0, SSL_REQUEST.length).equals(SSL_REQUEST)).toBe(true);
		expect(first[0]).not.toBe(TLS_HANDSHAKE_RECORD);
	});
});
