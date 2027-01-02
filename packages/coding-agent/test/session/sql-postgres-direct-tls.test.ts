/**
 * The SQL session store opens a PostgreSQL connection with TLS first when its connection string says
 * `sslnegotiation=direct`, as an actor whose only way to the pooler is a TLS passthrough rule needs: a listener
 * that keeps the first bytes it is sent sees a TLS ClientHello asking for ALPN `postgresql`. The store's former
 * client, Bun's own SQL, sends PostgreSQL's SSLRequest whatever the string says. A string that asks for
 * `sslnegotiation=direct` with an `sslmode` that lets the connection go on without TLS (none, `disable`, `allow`,
 * `prefer`) is refused before any connection, as libpq 17 refuses it. No database is needed.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { checkSessionStore, resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { directTlsRefusal } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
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
	const cleanup: Array<() => void> = [];
	afterEach(() => {
		for (const step of cleanup.splice(0)) step();
	});

	const dsnFor = (port: number) =>
		`postgres://omp:secret@127.0.0.1:${port}/omp?sslmode=require&sslnegotiation=direct&connect_timeout=5`;

	it("with sslnegotiation=direct and sslmode=require, the store sends a TLS ClientHello for ALPN postgresql", async () => {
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
