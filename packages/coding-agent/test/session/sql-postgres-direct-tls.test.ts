/**
 * The SQL session store opens a PostgreSQL connection with TLS first when its connection string says
 * `sslnegotiation=direct`, as an actor whose only way to the pooler is a TLS passthrough rule needs: a listener
 * that keeps the first bytes it is sent sees a TLS ClientHello asking for ALPN `postgresql`. The store's former
 * client, Bun's own SQL, sends PostgreSQL's SSLRequest whatever the string says. A string that asks for
 * `sslnegotiation=direct` with an `sslmode` that lets the connection go on without TLS (none, `disable`, `allow`,
 * `prefer`) is refused before any connection, as libpq 17 refuses it. A host named with a final dot (an absolute
 * DNS name) is named in the ClientHello's server_name, and checked against the server's certificate, without it, as
 * RFC 6066 requires and as a passthrough rule that routes by server_name names it; the connection still dials the
 * absolute name. A Unix socket's ClientHello names no server. A handshake that fails, or that stalls past
 * `connect_timeout`, ends the connection. No database is needed.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type * as net from "node:net";
import * as tls from "node:tls";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { checkSessionStore, resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { directTlsRefusal, PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/** PostgreSQL's SSLRequest: length 8, code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 0xd2, 0x16, 0x2f]);
/** A TLS record of type handshake (22) whose first message is a ClientHello (1). */
const TLS_HANDSHAKE_RECORD = 0x16;
const CLIENT_HELLO = 0x01;
/** PostgreSQL's StartupMessage names protocol 3.0 after its length. */
const PROTOCOL_3 = 0x00030000;
/** PostgreSQL's ErrorResponse for a FATAL 28000, which postgres.js does not try again (a closed connection it does). */
const SIGN_IN_REFUSED = (() => {
	const fields = Buffer.from("SFATAL\0VFATAL\0C28000\0Mthe test server signs nobody in\0\0", "latin1");
	const message = Buffer.alloc(5 + fields.length);
	message.write("E", 0, "latin1");
	message.writeUInt32BE(4 + fields.length, 1);
	fields.copy(message, 5);
	return message;
})();

// A test CA and three server certificates it signs, valid from 2020 until 2126: one for pooler.example and
// 127.0.0.1, one for pooler.example alone (same key), and one for wrong.example. Made with openssl 3.5 (EC P-256): `req -x509 ... -subj '/CN=omp test CA'`, then `req` and
// `x509 -req -CA` for each server with its subjectAltName, each with `-not_before 20200101000000Z -not_after
// 21261201000000Z`.
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBkjCCATmgAwIBAgIUGLR9fz5eBBCqhOXVIR2fRYZVzMswCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLb21wIHRlc3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgPMjEyNjEy
MDEwMDAwMDBaMBYxFDASBgNVBAMMC29tcCB0ZXN0IENBMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEQne3+d5VCdiLCECIBdiofkPxlEUv7gQsRK0G0pZWQBlHcuRu
5H+Mvff5g9e9j+z0LX9vRVYicTxh+wWGBcOkaqNjMGEwHQYDVR0OBBYEFDjsxD1I
I2EqykChB2C0dfW0kOReMB8GA1UdIwQYMBaAFDjsxD1II2EqykChB2C0dfW0kORe
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgIEMAoGCCqGSM49BAMCA0cA
MEQCIC3pnKqBUdHYfWQ/5y1mlUFi9/bzboCmfXegYhytRU5SAiB85h5P5MUuB/Pp
edYJFV5X7JTu7R7NngQKq5p2DM7brA==
-----END CERTIFICATE-----
`;
const POOLER_CERT = `-----BEGIN CERTIFICATE-----
MIIBsTCCAVagAwIBAgIUW83DBkEQfQBx61ThwdC9/mRkzNcwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLb21wIHRlc3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgPMjEyNjEy
MDEwMDAwMDBaMBExDzANBgNVBAMMBnBvb2xlcjBZMBMGByqGSM49AgEGCCqGSM49
AwEHA0IABA3bR0JBnfYquPx4ccjc+YrBjhBbyPtfkMD06kaPz9+HK/yWkGiee5Jl
w5JzKA3mGwZQtYBH3wVGnHMo4tMwqxqjgYQwgYEwHwYDVR0RBBgwFoIOcG9vbGVy
LmV4YW1wbGWHBH8AAAEwCQYDVR0TBAIwADATBgNVHSUEDDAKBggrBgEFBQcDATAd
BgNVHQ4EFgQUfaLOhVfdxOwQYQBWDCawH4K2Qf4wHwYDVR0jBBgwFoAUOOzEPUgj
YSrKQKEHYLR19bSQ5F4wCgYIKoZIzj0EAwIDSQAwRgIhAIsvsQgT/fKRznjkScz2
/ROxgKR2WDT789Oaz/SgS3FQAiEAqYPfEGtdp/kCq99wDst3t6uJeSatXH06JetF
5+/JR1c=
-----END CERTIFICATE-----
`;
const POOLER_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg8Gr53rCJLVXI4305
3b1cuhYVva9jDGpDNFU4rC7LPW2hRANCAAQN20dCQZ32Krj8eHHI3PmKwY4QW8j7
X5DA9OpGj8/fhyv8lpBonnuSZcOScygN5hsGULWAR98FRpxzKOLTMKsa
-----END PRIVATE KEY-----
`;
const DNS_ONLY_CERT = `-----BEGIN CERTIFICATE-----
MIIBpzCCAU6gAwIBAgIUW83DBkEQfQBx61ThwdC9/mRkzNkwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLb21wIHRlc3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgPMjEyNjEy
MDEwMDAwMDBaMBExDzANBgNVBAMMBnBvb2xlcjBZMBMGByqGSM49AgEGCCqGSM49
AwEHA0IABA3bR0JBnfYquPx4ccjc+YrBjhBbyPtfkMD06kaPz9+HK/yWkGiee5Jl
w5JzKA3mGwZQtYBH3wVGnHMo4tMwqxqjfTB7MBkGA1UdEQQSMBCCDnBvb2xlci5l
eGFtcGxlMAkGA1UdEwQCMAAwEwYDVR0lBAwwCgYIKwYBBQUHAwEwHQYDVR0OBBYE
FH2izoVX3cTsEGEAVgwmsB+CtkH+MB8GA1UdIwQYMBaAFDjsxD1II2EqykChB2C0
dfW0kOReMAoGCCqGSM49BAMCA0cAMEQCIEZAI3IJN4tmoZh7pIqyeBpJA5/s3axe
khIUiBh/zFyJAiAPwvYeHilXqw5Q7ASpvYoN8Q9XVj2ESlAftJnkaE6ruQ==
-----END CERTIFICATE-----
`;
const WRONG_CERT = `-----BEGIN CERTIFICATE-----
MIIBpTCCAUygAwIBAgIUW83DBkEQfQBx61ThwdC9/mRkzNgwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLb21wIHRlc3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgPMjEyNjEy
MDEwMDAwMDBaMBAxDjAMBgNVBAMMBXdyb25nMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEDDu0n/q/lX7/nNDIlQplM/5SiQUi8nicGOYRoQGLVFnbkQ1VtNmtykHI
yrpcvnrCzFGhTiYIaMKFlF4/ACD7vqN8MHowGAYDVR0RBBEwD4INd3JvbmcuZXhh
bXBsZTAJBgNVHRMEAjAAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMB0GA1UdDgQWBBRp
R5gPiX5ZAXJjKUzW8/B3XwGzkDAfBgNVHSMEGDAWgBQ47MQ9SCNhKspAoQdgtHX1
tJDkXjAKBggqhkjOPQQDAgNHADBEAiAb3KY5apZMj3TkxP6DB8q+EsVZ40qO3gFz
xpXAk/O/DwIgPtqnNHNWv7MDi0igauvl6podqN6IIYIqt+HhyACwH1s=
-----END CERTIFICATE-----
`;
const WRONG_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgrgiMcesXXC25A0We
MPGwHF4S/yHvRKPENcG9J8JbqKChRANCAAQMO7Sf+r+Vfv+c0MiVCmUz/lKJBSLy
eJwY5hGhAYtUWduRDVW02a3KQcjKuly+esLMUaFOJghowoWUXj8AIPu+
-----END PRIVATE KEY-----
`;

/**
 * Socket handlers that keep the first TLS record the first connection sends (its first bytes, if they are no TLS
 * record), then close it. They end every later connection at once; `hello` is refused if the first connection
 * closes before a whole record.
 */
function helloRecorder() {
	const hello = Promise.withResolvers<Buffer>();
	let first: object | undefined;
	let bytes = Buffer.alloc(0);
	const socket: Bun.SocketHandler = {
		open(socket) {
			first ??= socket;
			if (socket !== first) socket.end();
		},
		data(socket, data) {
			if (socket !== first) return;
			bytes = Buffer.concat([bytes, Buffer.from(data)]);
			// Eight bytes hold an SSLRequest or a TLS record's header; a TLS record is kept whole.
			if (bytes.length < SSL_REQUEST.length) return;
			if (bytes[0] === TLS_HANDSHAKE_RECORD && bytes.length < 5 + bytes.readUInt16BE(3)) return;
			hello.resolve(bytes);
			socket.end();
		},
		close(socket) {
			if (socket === first)
				hello.reject(
					new Error(`the first connection closed after ${bytes.length} bytes, before a whole TLS record`),
				);
		},
	};
	return { hello: hello.promise, socket };
}

/** A {@link helloRecorder} listening on 127.0.0.1. */
function helloListener() {
	const recorder = helloRecorder();
	const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: recorder.socket });
	return { port: listener.port, hello: recorder.hello, stop: () => listener.stop(true) };
}

/** A {@link helloRecorder} listening on the Unix socket `path`. */
function unixHelloListener(path: string) {
	const recorder = helloRecorder();
	const listener = Bun.listen({ unix: path, socket: recorder.socket });
	return { hello: recorder.hello, stop: () => listener.stop(true) };
}

/** `promise`, refused after `ms` milliseconds naming `what`, so a test that waits on it fails instead of hanging. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const late = Promise.withResolvers<never>();
	// A deadline, not a wait: it only bounds the wait on a real event, so a broken client fails the test, not the runner.
	const timer = setTimeout(() => late.reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
	return Promise.race([promise, late.promise]).finally(() => clearTimeout(timer));
}

/**
 * The server_name and ALPN protocols of the ClientHello in a TLS handshake record, exactly as its bytes give them;
 * `undefined` when the record holds no ClientHello.
 */
function clientHello(record: Buffer): { serverName: string | undefined; alpn: string[] } | undefined {
	if (record[0] !== TLS_HANDSHAKE_RECORD || record[5] !== CLIENT_HELLO) return undefined;
	const hello: { serverName: string | undefined; alpn: string[] } = { serverName: undefined, alpn: [] };
	// Record header (5), handshake header (4), client version (2), random (32).
	let at = 5 + 4 + 2 + 32;
	at += 1 + record[at]; // session id
	at += 2 + record.readUInt16BE(at); // cipher suites
	at += 1 + record[at]; // compression methods
	const end = at + 2 + record.readUInt16BE(at);
	at += 2;
	while (at + 4 <= end) {
		const type = record.readUInt16BE(at);
		const length = record.readUInt16BE(at + 2);
		const data = record.subarray(at + 4, at + 4 + length);
		at += 4 + length;
		// server_name (0): list length (2), name type (1), name length (2), name.
		if (type === 0) hello.serverName = data.subarray(5, 5 + data.readUInt16BE(3)).toString("latin1");
		// application_layer_protocol_negotiation (16): list length (2), then each protocol as length (1) and name.
		if (type === 16) {
			for (let p = 2; p < data.length; p += 1 + data[p])
				hello.alpn.push(data.subarray(p + 1, p + 1 + data[p]).toString("latin1"));
		}
	}
	return hello;
}

/**
 * Keeps a connection's bytes until they hold a whole TLS record, then gives the ClientHello it holds to `seen`
 * (`undefined` if it holds none) once: true when it did so now.
 */
function gatherHello(): { add(data: Uint8Array): boolean; seen: ReturnType<typeof clientHello> | "nothing yet" } {
	let bytes = Buffer.alloc(0);
	const gathered = {
		seen: "nothing yet" as ReturnType<typeof clientHello> | "nothing yet",
		add(data: Uint8Array): boolean {
			if (gathered.seen !== "nothing yet") return false;
			bytes = Buffer.concat([bytes, Buffer.from(data)]);
			if (bytes.length < 5 || bytes.length < 5 + bytes.readUInt16BE(3)) return false;
			gathered.seen = clientHello(bytes);
			return true;
		},
	};
	return gathered;
}

/** A resolver that answers 127.0.0.1 for every name, keeping the names it is asked. */
function loopbackLookup(asked: string[] = []): net.LookupFunction {
	return (hostname, options, callback) => {
		asked.push(hostname);
		if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
		else callback(null, "127.0.0.1", 4);
	};
}

/** A query's end, as text: the store's client is expected to fail it, and a test must not hang on it. */
function queryEnd(client: PostgresStoreClient): Promise<string> {
	return client.unsafe("SELECT 1").then(
		() => "the query returned",
		(err: unknown) => `the query failed: ${err}`,
	);
}

/** The code of the error a query fails with, within 10 s: the store's client is expected to fail it. */
function failureCode(client: PostgresStoreClient): Promise<unknown> {
	const code = client.unsafe("SELECT 1").then(
		() => "the query returned",
		(err: { code?: unknown }) => err.code,
	);
	return within(code, 10_000, "the query's end");
}

/** Waits for `query` to end and then for `client` to end, each within 10 s, the second whether or not the first did. */
async function endAll(client: PostgresStoreClient, query?: Promise<unknown>): Promise<void> {
	try {
		if (query) await within(query, 10_000, "the query's end");
	} finally {
		await within(client.end(), 10_000, "the client's end");
	}
}

/** A listener that counts the connections made to it and ends each one at once. */
function countingListener() {
	let connections = 0;
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				connections++;
				socket.end();
			},
			data() {},
		},
	});
	return { port: listener.port, connections: () => connections, stop: () => listener.stop(true) };
}

describe("the SQL session store's first bytes to PostgreSQL", () => {
	// Each test's time limit is longer than the sum of the waits it bounds, so a stuck wait fails with its own name.
	const cleanup: Array<() => void> = [];
	afterEach(() => {
		for (const step of cleanup.splice(0)) step();
	});

	const dsnFor = (port: number) =>
		`postgres://omp:secret@127.0.0.1:${port}/omp?sslmode=require&sslnegotiation=direct&connect_timeout=5`;

	it("with sslnegotiation=direct and sslmode=require, the store sends a TLS ClientHello for ALPN postgresql", async () => {
		const listener = helloListener();
		cleanup.push(listener.stop);
		const dir = TempDir.createSync("@omp-direct-tls-");
		cleanup.push(() => dir.removeSync());
		const dsnFile = dir.join("dsn");
		await Bun.write(dsnFile, dsnFor(listener.port));
		// The store opens through the same resolver omp's start-up uses; the listener ends the connection.
		const [, hello] = await Promise.all([
			within(
				expect(
					resolveSessionStorage({
						settings: Settings.isolated(),
						env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
					}),
				).rejects.toThrow(),
				30_000,
				"the store's refusal to open",
			),
			within(listener.hello, 30_000, "a ClientHello"),
		]);
		expect({ record: hello[0], message: hello[5], hello: clientHello(hello) }).toEqual({
			record: TLS_HANDSHAKE_RECORD,
			message: CLIENT_HELLO,
			// An IP address is no server name (RFC 6066, section 3).
			hello: { serverName: undefined, alpn: ["postgresql"] },
		});
	}, 45_000);

	it("control: the store's former client, Bun's SQL, sends the SSLRequest for the same string", async () => {
		const listener = helloListener();
		cleanup.push(listener.stop);
		const client = new SQL(dsnFor(listener.port));
		// Only the opening matters: the query is left to fail once the client is closed.
		const query = client.unsafe("SELECT 1").catch(() => undefined);
		let first: Buffer;
		try {
			first = await within(listener.hello, 10_000, "the first bytes");
		} finally {
			try {
				await within(client.close({ timeout: 0 }), 10_000, "the client's close");
			} finally {
				await within(query, 10_000, "the query's end");
			}
		}
		expect(first.subarray(0, SSL_REQUEST.length).equals(SSL_REQUEST)).toBe(true);
		expect(first[0]).not.toBe(TLS_HANDSHAKE_RECORD);
	}, 40_000);

	it("names a host given with a final dot in the ClientHello's server_name without it, and dials the absolute name", async () => {
		const seen: Record<string, { serverName: string | undefined; asked: string[] }> = {};
		for (const host of ["pooler.example.", "pooler.example"]) {
			const listener = helloListener();
			cleanup.push(listener.stop);
			const asked: string[] = [];
			const client = new PostgresStoreClient(
				`postgres://omp:secret@${host}:${listener.port}/omp?sslmode=require&sslnegotiation=direct&connect_timeout=5`,
				{ max: 1, idleTimeoutSeconds: 1, lookup: loopbackLookup(asked) },
			);
			// Only the opening matters: the listener ends the connection after the ClientHello.
			const query = queryEnd(client);
			try {
				const hello = await within(listener.hello, 10_000, `a ClientHello for ${host}`).catch(async err => {
					throw new Error(`${err}; ${await within(query, 1_000, "the query's end").catch(String)}`);
				});
				seen[host] = { serverName: clientHello(hello)?.serverName, asked: [...new Set(asked)] };
			} finally {
				listener.stop();
				await endAll(client, query);
			}
		}
		expect(seen).toEqual({
			"pooler.example.": { serverName: "pooler.example", asked: ["pooler.example."] },
			"pooler.example": { serverName: "pooler.example", asked: ["pooler.example"] },
		});
	}, 75_000);

	it("control: the listener reads a final dot in a ClientHello's server_name", async () => {
		const listener = helloListener();
		cleanup.push(listener.stop);
		const socket = tls.connect({
			host: "127.0.0.1",
			port: listener.port,
			servername: "pooler.example.",
			rejectUnauthorized: false,
		});
		const failed = Promise.withResolvers<Buffer>();
		socket.on("error", err => failed.reject(err));
		try {
			const hello = await within(Promise.race([listener.hello, failed.promise]), 10_000, "a ClientHello");
			expect(clientHello(hello)?.serverName).toBe("pooler.example.");
		} finally {
			socket.destroy();
		}
	}, 15_000);

	it("starts TLS on a Unix socket with a ClientHello that names no server", async () => {
		const dir = TempDir.createSync("@omp-direct-tls-unix-");
		cleanup.push(() => dir.removeSync());
		// postgres.js reaches a host that is a directory through the socket `<dir>/.s.PGSQL.<port>`.
		const listener = unixHelloListener(dir.join(".s.PGSQL.5432"));
		cleanup.push(listener.stop);
		const client = new PostgresStoreClient(
			`postgres://omp:secret@/omp?host=${encodeURIComponent(dir.path())}&sslmode=require&sslnegotiation=direct&connect_timeout=5`,
			{ max: 1, idleTimeoutSeconds: 1 },
		);
		const query = queryEnd(client);
		try {
			const hello = await within(listener.hello, 10_000, "a ClientHello on the Unix socket").catch(async err => {
				throw new Error(`${err}; ${await within(query, 1_000, "the query's end").catch(String)}`);
			});
			expect(clientHello(hello)).toEqual({ serverName: undefined, alpn: ["postgresql"] });
		} finally {
			listener.stop();
			await endAll(client, query);
		}
	}, 40_000);

	// A guard: Bun's TLS ends the socket on such an answer by itself, so the former client passed it too. The stalled
	// handshake below is the test that only the client's own end passes.
	it("ends the connection when the server answers the ClientHello with no TLS", async () => {
		const closed = Promise.withResolvers<void>();
		const hello = gatherHello();
		const listener = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				// Answers a whole ClientHello with bytes that are no TLS record and keeps the connection open: only the
				// client can end it.
				data(socket, data) {
					if (hello.add(data)) socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
				},
				close() {
					closed.resolve();
				},
			},
		});
		cleanup.push(() => listener.stop(true));
		const client = new PostgresStoreClient(
			`postgres://omp:secret@127.0.0.1:${listener.port}/omp?sslmode=require&sslnegotiation=direct&connect_timeout=30`,
			{ max: 1, idleTimeoutSeconds: 1 },
		);
		try {
			expect(await failureCode(client)).toBe("ERR_SSL_WRONG_VERSION_NUMBER");
			await within(closed.promise, 5_000, "the server's sight of the connection's end");
			expect(hello.seen).toEqual({ serverName: undefined, alpn: ["postgresql"] });
		} finally {
			await endAll(client);
		}
	}, 30_000);

	it("ends a connection whose TLS handshake is still going when connect_timeout passes", async () => {
		const closed = Promise.withResolvers<number>();
		const hello = gatherHello();
		let drip: Timer | undefined;
		let opened = 0;
		const listener = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open() {
					opened = performance.now();
				},
				// After a whole ClientHello, the start of a handshake record 16 KiB long, then a byte every 100 ms: the
				// client keeps hearing from the server, so only a deadline ends its wait. connect_timeout runs on the real
				// clock (postgres.js's and the client's own), so this test drives real time: one second.
				data(socket, data) {
					if (!hello.add(data)) return;
					socket.write(Buffer.from([TLS_HANDSHAKE_RECORD, 3, 3, 0x40, 0]));
					drip = setInterval(() => socket.write(Buffer.alloc(1)), 100);
				},
				close() {
					clearInterval(drip);
					closed.resolve(performance.now() - opened);
				},
			},
		});
		cleanup.push(() => {
			clearInterval(drip);
			listener.stop(true);
		});
		const client = new PostgresStoreClient(
			`postgres://omp:secret@127.0.0.1:${listener.port}/omp?sslmode=require&sslnegotiation=direct&connect_timeout=1`,
			{ max: 1, idleTimeoutSeconds: 1 },
		);
		try {
			expect(await failureCode(client)).toBe("ERR_POSTGRES_CONNECTION_TIMEOUT");
			const open = await within(closed.promise, 5_000, "the server's sight of the connection's end");
			expect(hello.seen).toEqual({ serverName: undefined, alpn: ["postgresql"] });
			// The connection stayed open until the one-second deadline, and ended soon after it: nothing but the
			// deadline ended it.
			expect({ atLeast800: open >= 800, under1700: open < 1_700 }).toEqual({ atLeast800: true, under1700: true });
		} finally {
			await endAll(client);
		}
	}, 30_000);

	it("with sslmode=verify-full, checks the server's certificate against the host without its final dot, or the IP address", async () => {
		const dir = TempDir.createSync("@omp-direct-tls-ca-");
		cleanup.push(() => dir.removeSync());
		const caFile = dir.join("ca.pem");
		await Bun.write(caFile, TEST_CA);
		const open = async (cert: string, key: string, host: string) => {
			let startup = false;
			const received = new Map<object, Buffer>();
			const listener = Bun.listen({
				hostname: "127.0.0.1",
				port: 0,
				tls: { cert, key },
				socket: {
					// Data reaches the server only once the client has accepted its certificate. The first eight bytes
					// hold a StartupMessage's length and protocol.
					data(socket, data) {
						const bytes = Buffer.concat([received.get(socket) ?? Buffer.alloc(0), Buffer.from(data)]);
						received.set(socket, bytes);
						if (bytes.length < 8 || bytes.length - data.length >= 8) return;
						startup ||= bytes.readUInt32BE(4) === PROTOCOL_3;
						socket.end(SIGN_IN_REFUSED);
					},
				},
			});
			cleanup.push(() => listener.stop(true));
			const client = new PostgresStoreClient(
				`postgres://omp:secret@${host}:${listener.port}/omp?sslmode=verify-full&sslnegotiation=direct&sslrootcert=${encodeURIComponent(caFile)}&connect_timeout=5`,
				{ max: 1, idleTimeoutSeconds: 1, lookup: loopbackLookup() },
			);
			try {
				const code = await failureCode(client);
				return { startup, tls: client.tls(), code };
			} finally {
				listener.stop(true);
				await endAll(client);
			}
		};
		// The server refuses every sign-in (FATAL 28000): the query fails with the server's answer once TLS is up.
		const signedInRefused = { startup: true, tls: "direct" as const, code: "ERR_POSTGRES_SERVER_ERROR" };
		const nameRefused = { startup: false, tls: "direct" as const, code: "ERR_TLS_CERT_ALTNAME_INVALID" };
		expect({
			dotted: await open(POOLER_CERT, POOLER_KEY, "pooler.example."),
			ip: await open(POOLER_CERT, POOLER_KEY, "127.0.0.1"),
			// Control: a certificate the same CA signs for another name is refused, so no StartupMessage is sent.
			wrongName: await open(WRONG_CERT, WRONG_KEY, "pooler.example."),
			wrongIp: await open(WRONG_CERT, WRONG_KEY, "127.0.0.1"),
			// Control: the IP address is checked as itself, not as a name: a certificate for pooler.example alone is
			// refused for 127.0.0.1.
			dnsOnlyForIp: await open(DNS_ONLY_CERT, POOLER_KEY, "127.0.0.1"),
		}).toEqual({
			dotted: signedInRefused,
			ip: signedInRefused,
			wrongName: nameRefused,
			wrongIp: nameRefused,
			dnsOnlyForIp: nameRefused,
		});
	}, 120_000);

	it("refuses sslnegotiation=direct with no sslmode, or with disable, allow or prefer, before any connection, naming both parameters and not the password", async () => {
		const listener = countingListener();
		cleanup.push(listener.stop);
		const dir = TempDir.createSync("@omp-direct-tls-weak-");
		cleanup.push(() => dir.removeSync());
		const password = "weak-mode-pw-7f3a";
		const dsnFile = dir.join("dsn");
		const env = { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
		const refusals: Record<string, string> = {};
		for (const mode of [undefined, "disable", "allow", "prefer"]) {
			const sslmode = mode === undefined ? "" : `sslmode=${mode}&`;
			await Bun.write(
				dsnFile,
				`postgres://omp:${password}@127.0.0.1:${listener.port}/omp?${sslmode}sslnegotiation=direct&connect_timeout=1`,
			);
			const opened = resolveSessionStorage({ settings: Settings.isolated(), env }).then(
				() => "opened",
				(err: unknown) => String(err),
			);
			const checked = checkSessionStore({ settings: Settings.isolated(), env, sessionId: "s" }).then(
				() => "checked",
				(err: unknown) => String(err),
			);
			// The check makes the store's client as start-up does, and refuses in the same words.
			refusals[mode ?? "(none)"] = `${await opened} | check: ${await checked}`;
		}
		// Without the refusal each open and check connected, and ended once the listener had closed the connection
		// and postgres.js had stopped retrying (`connect_timeout`).
		const use = `(use "require", "verify-ca", or "verify-full")`;
		const refused = (mode: string, unset = "") => {
			const text = `SessionStorageConfigError: OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, whose connection URL is refused: weak sslmode "${mode}"${unset} may not be used with sslnegotiation=direct ${use}`;
			return `${text} | check: ${text}`;
		};
		expect({ refusals, connections: listener.connections() }).toEqual({
			refusals: {
				"(none)": refused("prefer", ", the default when no sslmode is set,"),
				disable: refused("disable"),
				allow: refused("allow"),
				prefer: refused("prefer"),
			},
			connections: 0,
		});
		expect(Object.values(refusals).some(text => text.includes(password))).toBe(false);

		// Control: the listener counts a connection the same string makes without sslnegotiation=direct.
		await Bun.write(
			dsnFile,
			`postgres://omp:${password}@127.0.0.1:${listener.port}/omp?sslmode=disable&connect_timeout=1`,
		);
		await expect(resolveSessionStorage({ settings: Settings.isolated(), env })).rejects.toThrow();
		expect(listener.connections()).toBeGreaterThanOrEqual(1);
	}, 60_000);

	it("reads sslmode and sslnegotiation as postgres.js does: the URL's first, then PGSSLMODE and PGSSLNEGOTIATION", () => {
		const url = (query: string) => `postgres://omp:pw@db.example:5432/omp?${query}`;
		const cases: Array<[string, NodeJS.ProcessEnv]> = [
			["sslnegotiation=direct&sslmode=require", {}],
			["sslnegotiation=direct&sslmode=verify-ca", {}],
			["sslnegotiation=direct&sslmode=verify-full", {}],
			["sslnegotiation=direct&sslrootcert=system", {}],
			["sslnegotiation=direct&ssl=true", {}],
			["sslnegotiation=direct", { PGSSLMODE: "verify-full" }],
			["sslnegotiation=direct&sslmode=require", { PGSSLMODE: "disable" }],
			["sslmode=disable", {}],
			["sslmode=prefer", { PGSSLNEGOTIATION: "postgres" }],
			["sslmode=prefer", { PGSSLNEGOTIATION: "direct" }],
			["sslnegotiation=direct", { PGSSLMODE: "allow" }],
			["sslnegotiation=direct&sslmode=disable", { PGSSLMODE: "require" }],
			["sslnegotiation=direct&sslmode=verify", {}],
			// A certificate file and no sslmode: libpq's default, prefer, though postgres.js would require TLS.
			["sslnegotiation=direct&sslrootcert=/etc/omp/ca.pem", {}],
			// PGSSL is postgres.js's own; libpq ignores it, and so does the check.
			["sslnegotiation=direct", { PGSSL: "require" }],
		];
		expect(cases.map(([query, env]) => directTlsRefusal(url(query), env) ?? "opens")).toEqual([
			"opens",
			"opens",
			"opens",
			"opens",
			"opens",
			"opens",
			"opens",
			"opens",
			"opens",
			`weak sslmode "prefer" may not be used with sslnegotiation=direct (use "require", "verify-ca", or "verify-full")`,
			`weak sslmode "allow" may not be used with sslnegotiation=direct (use "require", "verify-ca", or "verify-full")`,
			`weak sslmode "disable" may not be used with sslnegotiation=direct (use "require", "verify-ca", or "verify-full")`,
			`invalid sslmode "verify" for sslnegotiation=direct (use "require", "verify-ca", or "verify-full")`,
			`weak sslmode "prefer", the default when no sslmode is set, may not be used with sslnegotiation=direct (use "require", "verify-ca", or "verify-full")`,
			`weak sslmode "prefer", the default when no sslmode is set, may not be used with sslnegotiation=direct (use "require", "verify-ca", or "verify-full")`,
		]);
	});
});
