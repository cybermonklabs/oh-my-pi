/**
 * The SQL session store's PostgreSQL client: postgres.js under Bun.
 *
 * Bun's own `SQL` opens every PostgreSQL connection in plain TCP and asks for
 * TLS in-band (SSLRequest), whatever the connection string's
 * `sslnegotiation`. A client whose only way to the server is a TLS
 * passthrough rule needs one that opens with TLS, so PostgreSQL connection
 * strings (`postgres://`, `postgresql://`) open through postgres.js, which
 * takes from the URL `sslnegotiation=direct` (a TLS ClientHello first, ALPN
 * `postgresql`), `sslmode` and `sslrootcert`. postgres.js does not know the
 * URL's `path` (the server's unix socket file or its directory, as Bun's SQL
 * reads it), so the client takes it out of the URL and gives it to
 * postgres.js as its `path` option (see {@link withoutSocketPath},
 * {@link socketFile}). postgres.js sends every other parameter it does not
 * know to the server as a startup parameter; the ones Bun's SQL read on the
 * client are refused (see {@link clientParameterRefusal}). SQLite and MySQL
 * stay on Bun's `SQL`.
 *
 * {@link PostgresStoreClient} gives the store the client it declares
 * ({@link SqlSessionStorageClient}): results as postgres.js returns them
 * (arrays carrying the `command` tag), and errors in the shape the store
 * reads, which is Bun's (see {@link storeError}). Each connection's opening
 * is measured on its socket, so {@link PostgresStoreClient.tls} reports the
 * negotiation that happened, not the one the URL asked for.
 */
// oxlint-disable-next-line typescript/triple-slash-reference -- every project that compiles this file needs the manifest's type.
/// <reference path="./postgres-package.d.ts" />
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as tls from "node:tls";
import postgres, { PostgresError } from "postgres";
import postgresPackage from "postgres/package.json" with { type: "json" };
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "./sql-session-storage";

export const POSTGRES_STORE_DRIVER = "postgres.js";
/** The version of postgres.js this build runs, from its own package. */
export const POSTGRES_STORE_DRIVER_VERSION: string = postgresPackage.version;

const POSTGRES_URL_RE = /^postgres(?:ql)?:\/\//i;

/** Whether `dsn` is a PostgreSQL connection URL, which opens through postgres.js. */
export function isPostgresUrl(dsn: string): boolean {
	return POSTGRES_URL_RE.test(dsn.trim());
}

/** The `sslmode` values under which libpq 17 opens with `sslnegotiation=direct`: each one refuses a connection without TLS. */
const DIRECT_SSLMODES: readonly string[] = ["require", "verify-ca", "verify-full"];
/** The other `sslmode` values libpq knows: each one lets a connection go on without TLS. */
const WEAK_SSLMODES: readonly string[] = ["disable", "allow", "prefer"];

/**
 * A PostgreSQL connection URL that {@link PostgresStoreClient} refuses before
 * it opens any connection. Its message names the URL's parameters, with the
 * values of `sslmode` and `sslnegotiation` only, and no other part of the URL.
 */
export class PostgresUrlRefusal extends Error {
	override name = "PostgresUrlRefusal";
}

/**
 * The query parameters of `url` as postgres.js 4.4.0 reads them (index.js
 * `parseUrl`: what follows the first `/` or `?` after the scheme, the last
 * value of a repeated name); `undefined` when postgres.js could not read them
 * either, which its own parse then reports.
 */
function urlParameters(url: string): Map<string, string> | undefined {
	const rest = url.slice(url.indexOf("://") + 3);
	const end = rest.search(/[/?]/);
	try {
		return new Map(new URL(`postgres://x${end === -1 ? "" : rest.slice(end)}`).searchParams);
	} catch {
		return undefined;
	}
}

/**
 * Why `url` may not open, as libpq 17 refuses it, or `undefined`:
 * `sslnegotiation=direct` (a TLS ClientHello first) with an `sslmode` that
 * lets the connection go on without TLS. postgres.js opens such a URL in
 * plain TCP with `disable`, and with no `sslmode` when the URL names no
 * certificate file (naming `sslrootcert`, `sslcert` or `sslkey` makes its
 * default `require`); with `allow` or `prefer` it checks no certificate. So
 * the connection is not the TLS-direct one the URL asks for. The values are
 * read as postgres.js reads them (the URL's `sslmode`, else its `ssl`,
 * `true` being libpq's alias of `require`, else `PGSSLMODE`; the URL's
 * `sslnegotiation`, else `PGSSLNEGOTIATION`); an unset `sslmode` is libpq's
 * default, `prefer`, or `verify-full` with `sslrootcert=system`, which is
 * therefore accepted. So a URL that names a certificate file and no
 * `sslmode` is refused, as libpq refuses it, though postgres.js would
 * require TLS for it.
 * `PGSSL`, which postgres.js also reads, is not read: libpq ignores it, and leaving it out can only refuse more.
 */
export function directTlsRefusal(url: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const params = urlParameters(url);
	if (!params) return undefined;
	const negotiation = params.get("sslnegotiation") ?? env.PGSSLNEGOTIATION;
	if (negotiation !== "direct") return undefined;
	const ssl = params.get("ssl");
	const stated = params.get("sslmode") ?? (ssl === "true" ? "require" : ssl) ?? env.PGSSLMODE;
	const mode = stated ?? (params.get("sslrootcert") === "system" ? "verify-full" : "prefer");
	if (DIRECT_SSLMODES.includes(mode)) return undefined;
	const use = `(use "require", "verify-ca", or "verify-full")`;
	if (!WEAK_SSLMODES.includes(mode)) return `invalid sslmode "${mode}" for sslnegotiation=direct ${use}`;
	const unset = stated === undefined ? ", the default when no sslmode is set," : "";
	return `weak sslmode "${mode}"${unset} may not be used with sslnegotiation=direct ${use}`;
}

/**
 * The URL parameters Bun's SQL 1.5.0 reads on the client for a PostgreSQL URL
 * (internal `sql/options` `readUrlQuery`, names compared in lower case) that
 * name no PostgreSQL server setting. Bun sent none of them to the server;
 * postgres.js sends each it does not read itself as a startup parameter,
 * which the server cannot take, and `sslpassword`, the client key's
 * passphrase, it can log. Bun's three names that are also server settings
 * (`port`, `ssl`, `tcp_user_timeout`) are not here: the server reads them as
 * its own setting, as it did from release 6.
 */
const CLIENT_ONLY_PARAMETERS: readonly string[] = [
	"sslmode",
	"ssl-mode",
	"ssl_mode",
	"tls",
	"path",
	"socket",
	"connect_timeout",
	"idle_timeout",
	"max_lifetime",
	"max",
	"prepare",
	"foundrows",
	"channel_binding",
	"host",
	"user",
	"password",
	"dbname",
	"sslrootcert",
	"sslcert",
	"sslkey",
	"sslpassword",
	"keepalives",
	"keepalives_idle",
	"keepalives_interval",
	"keepalives_count",
	"target_session_attrs",
	"load_balance_hosts",
	"fallback_application_name",
	"sslnegotiation",
	"sslcompression",
	"gssencmode",
];

/**
 * Why a client whose startup parameters are `sent` (postgres.js's
 * `options.connection`: every URL parameter postgres.js does not read
 * itself) may not open, or `undefined`: some of them are parameters Bun's SQL
 * read on the client that name no server setting
 * ({@link CLIENT_ONLY_PARAMETERS}, in any case), which postgres.js would
 * send to the server. The reason names them, never their values:
 * `sslpassword`'s is a secret.
 */
function clientParameterRefusal(sent: object): string | undefined {
	const names = Object.keys(sent).filter(name => CLIENT_ONLY_PARAMETERS.includes(name.toLowerCase()));
	if (names.length === 0) return undefined;
	const listed = names.map(name => JSON.stringify(name)).join(", ");
	if (names.length === 1) {
		return `URL parameter ${listed} is not supported: the PostgreSQL client would send it to the server as a startup parameter`;
	}
	return `URL parameters ${listed} are not supported: the PostgreSQL client would send them to the server as startup parameters`;
}

/**
 * `url` without its `path` parameters, and the unix socket file or directory
 * the last non-empty one names (see {@link socketFile}). Bun's SQL, the
 * store's client before postgres.js, opens `path` (any case) as the server's
 * unix socket. postgres.js knows no such parameter: it would connect by TCP
 * and send `path` to the server as a startup parameter, which the server
 * refuses (08P01). The URL after the host is read as postgres.js 4.4.0 reads
 * it (index.js `parseUrl`), and written back so that postgres.js reads the
 * same database and the same value for every other parameter; the scheme,
 * user, password and hosts stay as written. A URL with no `path`, or one
 * postgres.js cannot read, is returned as it is.
 */
function withoutSocketPath(url: string): { url: string; path: string | undefined } {
	const rest = url.indexOf("://") + 3;
	const host = url.slice(rest).search(/[/?]/);
	if (host === -1) return { url, path: undefined };
	let tail: URL;
	try {
		tail = new URL(`postgres://x${url.slice(rest + host)}`);
	} catch {
		return { url, path: undefined };
	}
	const params = [...tail.searchParams];
	const kept = params.filter(([name]) => name.toLowerCase() !== "path");
	if (kept.length === params.length) return { url, path: undefined };
	const path = params.findLast(([name, value]) => name.toLowerCase() === "path" && value)?.[1];
	// The `?` stays with no parameter left: it ends the host, which would otherwise run on into a `#`.
	const query = new URLSearchParams(kept);
	return { url: `${url.slice(0, rest + host)}${tail.pathname}?${query}${tail.hash}`, path };
}

/**
 * How a connection opened: `direct`, a TLS ClientHello first; `sslrequest`,
 * PostgreSQL's SSLRequest and then TLS; `none`, no TLS (asked for none, or
 * the server declined it and the URL's `sslmode` let the client go on).
 */
export type StoreTls = "direct" | "sslrequest" | "none";

/** PostgreSQL's SSLRequest: length 8, code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 0xd2, 0x16, 0x2f]);
/** Writes a connection's opening needs to tell its negotiation: the SSLRequest and what follows it in clear. */
const OPENING_WRITES = 2;

/**
 * The plain writes on one connection's TCP socket before TLS. postgres.js
 * writes the SSLRequest and, without TLS, the StartupMessage on the socket
 * it was given; TLS it opens over that socket, and the TLS layer writes past
 * it, so a direct connection writes nothing there.
 */
class Opening {
	connected = false;
	readonly writes: Buffer[] = [];

	get tls(): StoreTls | undefined {
		if (!this.connected) return undefined;
		const [first] = this.writes;
		if (!first) return "direct";
		if (!first.equals(SSL_REQUEST)) return "none";
		return this.writes.length === 1 ? "sslrequest" : "none";
	}
}

/** What {@link measuredSocket} reads of postgres.js's parsed options. */
interface SocketOptions {
	path?: string | false;
	connect_timeout?: number;
	ssl?: unknown;
	sslnegotiation?: string | null;
}

/**
 * The unix socket file `path` names for a server on `port`: in a directory,
 * `<path>/.s.PGSQL.<port>`, the file libpq names, as Bun's SQL opened it; a
 * path holding `/.s.PGSQL.`, or one that is no directory, as it is.
 */
async function socketFile(path: string, port: number): Promise<string> {
	if (path.includes("/.s.PGSQL.")) return path;
	const stats = await fs.stat(path).catch(() => undefined);
	return stats?.isDirectory() ? `${path}/.s.PGSQL.${port}` : path;
}

/**
 * postgres.js's `socket` option: a TCP connection whose opening writes go to
 * `opening`, with its host's name resolved by `lookup` when one is given, or
 * a connection to the unix socket file {@link socketFile} finds for `path`.
 * postgres.js names no host (`null`) for a Unix socket.
 *
 * With `sslnegotiation=direct` it also starts the TLS, as postgres.js 4.4.0
 * would (socket.js `connect` and `upgrade`: ALPN `postgresql`, the TLS
 * options of `secureOptions` for the URL's `sslmode` and certificate files,
 * no host and no server_name for a Unix socket or an IP address), and hands
 * postgres.js a socket that is already secure, so postgres.js starts none.
 * The one difference is the ClientHello's server_name, and the name the
 * server's certificate is checked against: the host without a final dot. A
 * login may name its host as an absolute DNS name, with the dot, so that a
 * resolver with search domains takes the name as given; a server_name carries
 * no final dot (RFC 6066, section 3), and a TLS passthrough that routes by
 * server_name (an actor's way to its pooler) names the host without one.
 * postgres.js would send the host as given. The dial, the password file and
 * postgres.js's errors keep the host as given.
 *
 * postgres.js's own `connect_timeout` fails the attempt but cannot reach a
 * socket it did not make (it tracks none made by a `socket` option), so this
 * ends the connection itself when `connect_timeout` passes between the dial
 * and the hand-off, and on any error or close before the hand-off. A throw
 * while it dials reaches postgres.js, which awaits this; a throw in one of its
 * event callbacks fails the connection the same way.
 */
function measuredSocket(onOpening: (opening: Opening) => void, lookup: net.LookupFunction | undefined) {
	return async (options: SocketOptions, host: string | null, port: number) => {
		const opening = new Opening();
		onOpening(opening);
		const target = options.path
			? { path: await socketFile(options.path, port) }
			: { host: host ?? undefined, port, ...(lookup && { lookup }) };
		const { promise, resolve, reject } = Promise.withResolvers<net.Socket>();
		const socket = net.connect(target);
		const write = socket.write;
		socket.write = function (this: net.Socket, chunk: unknown, ...rest: unknown[]) {
			opening.writes.push(Buffer.from(chunk as Uint8Array).subarray(0, SSL_REQUEST.length));
			if (opening.writes.length >= OPENING_WRITES) socket.write = write;
			return (write as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
		} as typeof socket.write;
		let secure: tls.TLSSocket | undefined;
		let settled = false;
		// The error listeners stay on a socket that failed, so an error it emits while it is destroyed is still handled.
		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			socket.off("close", closed).off("connect", connected);
			secure?.off("close", closed).off("secureConnect", secured);
			secure?.destroy();
			socket.destroy();
			reject(err);
		};
		/** `step`, with a throw in it taken as the connection's failure: nothing else catches one in an event callback. */
		const guarded = (step: () => void) => () => {
			try {
				step();
			} catch (err) {
				fail(err);
			}
		};
		// Bun reports a server's close during the TLS handshake as an error (ECONNRESET) before the close; a close
		// with no error is postgres.js's CONNECTION_CLOSED, as in its own attempt (startup.js `attempt`).
		const closed = () => fail(connectionError("CONNECTION_CLOSED", options, host, port));
		const handOff = (ready: net.Socket) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			for (const s of [socket, secure]) s?.off("error", fail).off("close", closed);
			resolve(ready);
		};
		// postgres.js reads `secure` to tell a socket it need not start TLS on (socket.js `wrap`, `negotiated`).
		const secured = guarded(() => handOff(Object.assign(secure as tls.TLSSocket, { secure: true })));
		const connected = guarded(() => {
			opening.connected = true;
			socket.setNoDelay(true);
			const direct = !!options.ssl && options.ssl !== "disable" && options.sslnegotiation === "direct";
			if (!direct) {
				handOff(socket);
				return;
			}
			const name = options.path || !host ? undefined : host.endsWith(".") ? host.slice(0, -1) : host;
			secure = tls.connect({
				socket,
				host: name,
				servername: name && !net.isIP(name) ? name : undefined,
				...postgresTlsOptions(options.ssl),
				ALPNProtocols: ["postgresql"],
			});
			secure.on("error", fail);
			secure.once("close", closed);
			secure.once("secureConnect", secured);
		});
		const deadline = options.connect_timeout
			? setTimeout(
					() => fail(connectionError("CONNECT_TIMEOUT", options, host, port)),
					options.connect_timeout * 1000,
				)
			: undefined;
		socket.on("error", fail);
		socket.once("close", closed);
		socket.once("connect", connected);
		return promise;
	};
}

/** postgres.js 4.4.0's TLS options for its `ssl` option under Bun (socket.js `secureOptions`). */
function postgresTlsOptions(ssl: unknown): tls.ConnectionOptions {
	if (ssl === "require" || ssl === "allow" || ssl === "prefer") return { rejectUnauthorized: false };
	return typeof ssl === "object" && ssl !== null ? (ssl as tls.ConnectionOptions) : {};
}

/**
 * A connection error as postgres.js 4.4.0 makes one (errors.js `connection`): `code` and `errno` the code, and the
 * Unix socket, or the host and port, in its message and fields. Its pool tries a connection that ended with
 * `CONNECTION_CLOSED` again until `connect_timeout` has passed since the first failure.
 */
function connectionError(
	code: "CONNECTION_CLOSED" | "CONNECT_TIMEOUT",
	options: SocketOptions,
	host: string | null,
	port: number,
): Error {
	const error = new Error(`write ${code} ${options.path || `${host}:${port}`}`);
	return Object.assign(error, { code, errno: code, address: options.path || host }, options.path ? {} : { port });
}

/** A SQLSTATE: five digits or upper-case letters. */
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;
/** postgres.js's and the socket's connection error codes, as the store's (Bun's) codes. */
const CONNECTION_CODES: Record<string, string> = {
	CONNECTION_CLOSED: "ERR_POSTGRES_CONNECTION_CLOSED",
	CONNECTION_ENDED: "ERR_POSTGRES_CONNECTION_CLOSED",
	CONNECTION_DESTROYED: "ERR_POSTGRES_CONNECTION_CLOSED",
	ECONNRESET: "ERR_POSTGRES_CONNECTION_CLOSED",
	EPIPE: "ERR_POSTGRES_CONNECTION_CLOSED",
	CONNECT_TIMEOUT: "ERR_POSTGRES_CONNECTION_TIMEOUT",
	ETIMEDOUT: "ERR_POSTGRES_CONNECTION_TIMEOUT",
	ECONNREFUSED: "ERR_POSTGRES_CONNECTION_REFUSED",
	ENOTFOUND: "ERR_POSTGRES_CONNECTION_REFUSED",
	EAI_AGAIN: "ERR_POSTGRES_CONNECTION_REFUSED",
	EHOSTUNREACH: "ERR_POSTGRES_CONNECTION_REFUSED",
	ENETUNREACH: "ERR_POSTGRES_CONNECTION_REFUSED",
};

/** SQLSTATE 25P03: the server ended a transaction that sat idle past `idle_in_transaction_session_timeout`. */
const IDLE_IN_TRANSACTION_ENDED = "25P03";

/** Whether `error` is a server's error that ends its connection: severity `FATAL` or `PANIC`. */
function endsConnection(error: unknown): error is PostgresError {
	return error instanceof PostgresError && (error.severity === "FATAL" || error.severity === "PANIC");
}

/** The SQLSTATE of a server's error, before or after {@link storeError} gave it Bun's shape. */
function sqlState(error: PostgresError): string | undefined {
	if (SQLSTATE_RE.test(error.code)) return error.code;
	return "errno" in error && typeof error.errno === "string" ? error.errno : undefined;
}

/**
 * `error` in the shape the store reads (Bun's): a server's answer has
 * `code` `ERR_POSTGRES_SERVER_ERROR` and its SQLSTATE as `errno`, with
 * postgres.js's other fields (`severity`, `detail`, ...) kept; a connection
 * that closed, timed out or was refused has `code`
 * `ERR_POSTGRES_CONNECTION_CLOSED`, `_TIMEOUT` or `_REFUSED` and no
 * `errno`, its own error as `cause`. Any other error (a TLS certificate
 * refusal, whose code Bun gives the same) is returned as it is.
 *
 * A server's `FATAL` ends its connection. When it arrives with no statement
 * in flight (the server ended an idle transaction, or terminated the
 * backend), postgres.js keeps it as the `cause` of the `CONNECTION_CLOSED`
 * that later statements get (the first such error, see
 * {@link keepFirstFatal}); Bun gives them the `FATAL` itself, and so does
 * this. `uncertain` is postgres.js's own reading of that connection's close
 * (see {@link closeUncertain}): `true` when the `FATAL` came while a
 * `COMMIT`, `END`, `ROLLBACK` or `PREPARE TRANSACTION` was in flight, so
 * whether the transaction committed is unknown. Such a close is
 * `ERR_POSTGRES_CONNECTION_CLOSED`, the server's error as its `cause`, like
 * a connection that closed with no error, when that error ends the
 * connection (a `FATAL`, or a `PANIC` the connection kept first, see
 * {@link firstFatal}), unless it is 25P03: the server ends only a
 * transaction that waits for its client, so nothing of it committed. A
 * `CONNECTION_CLOSED` whose close postgres.js's reading is not known for
 * (`undefined`) is left closed too.
 */
export function storeError(error: unknown, uncertain?: boolean): unknown {
	if (error instanceof PostgresError) {
		if (uncertain === true && endsConnection(error) && sqlState(error) !== IDLE_IN_TRANSACTION_ENDED) {
			const message = `${error.message} (while the transaction was ending: whether it committed is unknown)`;
			return Object.assign(new Error(message, { cause: storeError(error) }), {
				code: "ERR_POSTGRES_CONNECTION_CLOSED",
			});
		}
		if (SQLSTATE_RE.test(error.code)) Object.assign(error, { errno: error.code, code: "ERR_POSTGRES_SERVER_ERROR" });
		return error;
	}
	if (!(error instanceof Error)) return error;
	const { code } = error as { code?: unknown };
	const { cause } = error;
	if (
		code === "CONNECTION_CLOSED" &&
		cause instanceof PostgresError &&
		cause.severity === "FATAL" &&
		(uncertain === false || sqlState(cause) === IDLE_IN_TRANSACTION_ENDED)
	) {
		return storeError(cause);
	}
	const mapped =
		typeof code === "string" && Object.hasOwn(CONNECTION_CODES, code) ? CONNECTION_CODES[code] : undefined;
	return mapped ? Object.assign(new Error(error.message, { cause: error }), { code: mapped }) : error;
}

/**
 * The postgres.js connection statements of one reservation or transaction
 * last ran on: a statement refused because that connection had already
 * closed names none of its own.
 */
interface Lane {
	connection?: object;
}

/**
 * The connection `query` ran on: postgres.js 4.4.0 sets `connection` on a
 * query when its pool places it on one (pool.js `run`); a query refused
 * before that has none.
 */
function queryConnection(query: object): object | undefined {
	const connection = "connection" in query ? query.connection : undefined;
	return typeof connection === "object" && connection !== null ? connection : undefined;
}

/**
 * postgres.js's reading of `connection`'s close (connection.js `onclose` in
 * 4.4.0 sets `uncertain` when a `FATAL` ended it while the statement in
 * flight was one that ends a transaction), or `undefined` with no connection.
 */
function closeUncertain(connection: object | undefined): boolean | undefined {
	if (connection === undefined) return undefined;
	return "uncertain" in connection && connection.uncertain === true;
}

/** The connections {@link keepFirstFatal} made keep their first `FATAL`. */
const keepingFirstFatal = new WeakSet<object>();

/**
 * Make `connection` keep the first `FATAL` (or `PANIC`) the server sent it
 * with no statement in flight. postgres.js 4.4.0 keeps the last error of any
 * severity (connection.js `ErrorResponse` sets `fatal` at each) and makes it
 * the `cause` of the `CONNECTION_CLOSED` later statements get (`onclose`). A
 * server ends a connection after its first `FATAL`, so a second comes from a
 * pooler between them: PgBouncer passes on the server's `FATAL` (25P03, say)
 * and then sends its own 08P01 "server conn crashed?" before it closes, which
 * would hide why the server ended the connection from {@link storeError}. An
 * error that does not end the connection is kept only until a `FATAL` comes,
 * as postgres.js keeps it.
 */
function keepFirstFatal(connection: object | undefined): void {
	if (connection === undefined || keepingFirstFatal.has(connection) || !("fatal" in connection)) return;
	keepingFirstFatal.add(connection);
	let fatal = connection.fatal;
	Object.defineProperty(connection, "fatal", {
		configurable: true,
		enumerable: true,
		get: () => fatal,
		set: (error: unknown) => {
			if (!endsConnection(fatal)) fatal = error;
		},
	});
}

/**
 * `error`, a statement's on `connection`, or the `FATAL` the server ended
 * `connection` with first when `error` is a later `FATAL` of that connection.
 * postgres.js 4.4.0 gives a statement in flight when a connection's second
 * `FATAL` (a pooler's, see {@link keepFirstFatal}) arrives that `FATAL`
 * itself, not the connection's close (connection.js `ErrorResponse`,
 * `onclose`): a statement sent after the server's `FATAL` came and before the
 * pooler's.
 */
function firstFatal(error: unknown, connection: object | undefined): unknown {
	if (!endsConnection(error) || connection === undefined || !("fatal" in connection)) return error;
	return endsConnection(connection.fatal) ? connection.fatal : error;
}

/**
 * Close `connection` with postgres.js's own close (connection.js `close` in
 * 4.4.0): it marks the connection closing, so the pool lends it to nobody
 * again (pool.js `usable`), and ends it with a Terminate message once no query
 * is in flight. No statement reaches the server, as with Bun's `close()`.
 * `undefined` with no connection, or one without that close.
 */
function closeConnection(connection: object | undefined): Promise<unknown> | undefined {
	if (connection === undefined || !("close" in connection) || typeof connection.close !== "function") {
		return undefined;
	}
	return Promise.resolve(connection.close());
}

type Runner = Pick<postgres.Sql, "unsafe">;

async function run(
	sql: Runner,
	query: string,
	values: unknown[] | undefined,
	prepare: boolean,
	lane: Lane = {},
): Promise<SqlSessionStorageResult> {
	const params = (values ?? []) as postgres.ParameterOrJSON<never>[];
	const pending = sql.unsafe(query, params, params.length > 0 ? { prepare } : {});
	try {
		return (await pending) as unknown as SqlSessionStorageResult;
	} catch (err) {
		const connection = queryConnection(pending) ?? lane.connection;
		throw storeError(firstFatal(err, connection), closeUncertain(connection));
	} finally {
		lane.connection = queryConnection(pending) ?? lane.connection;
		keepFirstFatal(lane.connection);
	}
}

/** How long {@link PostgresStoreClient}'s `close()` waits for the connection to end before it releases the reservation. */
const CLOSE_WAIT_MS = 1000;

export interface PostgresStoreClientOptions {
	/** Connections the pool opens at most. */
	max: number;
	/** Seconds an unused connection stays open. */
	idleTimeoutSeconds: number;
	/** How a host's name is resolved to an address; the system's resolver when not given. */
	lookup?: net.LookupFunction;
}

/** The store's PostgreSQL client (see the module doc). */
export class PostgresStoreClient implements SqlSessionStorageClient {
	/**
	 * What the store reads of the client, as of `Bun.SQL`'s: `adapter` picks
	 * the dialect, and `max`, the pool's size, sizes the pool's lane gate
	 * (`pgLaneGate`). Without `max` the store runs with no gate, and a
	 * heartbeat or a read waits behind every queued write.
	 */
	readonly options: { readonly adapter: "postgres"; readonly max: number };
	readonly #sql: postgres.Sql;
	/** Bun's `unsafe(query, values)` prepares a named statement per connection; so does this, unless the URL says `prepare=false`. */
	readonly #prepare: boolean;
	#opening: Opening | undefined;

	/**
	 * Opens no connection. Throws {@link PostgresUrlRefusal} for a URL that
	 * {@link directTlsRefusal} or {@link clientParameterRefusal} refuses, and
	 * postgres.js's own error when it cannot read `url` (that error embeds the
	 * URL; a caller must not show it).
	 */
	constructor(url: string, { max, idleTimeoutSeconds, lookup }: PostgresStoreClientOptions) {
		const refusal = directTlsRefusal(url);
		if (refusal) throw new PostgresUrlRefusal(refusal);
		const { url: driverUrl, path } = withoutSocketPath(url);
		this.#sql = postgres(driverUrl, {
			max,
			idle_timeout: idleTimeoutSeconds,
			// The store binds no custom type; postgres.js knows the built-in array types without a lookup per connection.
			fetch_types: false,
			onnotice: () => {},
			// Bun binds `undefined` as NULL; postgres.js refuses it unless told.
			transform: { undefined: null },
			path,
			socket: measuredSocket(opening => {
				this.#opening = opening;
			}, lookup),
		});
		const sent = clientParameterRefusal(this.#sql.options.connection);
		if (sent) throw new PostgresUrlRefusal(sent);
		this.#prepare = this.#sql.options.prepare !== false;
		this.options = { adapter: "postgres", max: this.#sql.options.max };
	}

	/** How the most recent connection opened; `undefined` before one reached the server. */
	tls(): StoreTls | undefined {
		return this.#opening?.tls;
	}

	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
		return run(this.#sql, query, values, this.#prepare);
	}

	async transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		const lane: Lane = {};
		try {
			await this.#sql.begin(async tx => {
				await callback({ unsafe: (query, values) => run(tx, query, values, this.#prepare, lane) });
			});
		} catch (err) {
			throw storeError(firstFatal(err, lane.connection), closeUncertain(lane.connection));
		}
	}

	async reserve(): Promise<SqlSessionStorageReservedConnection> {
		let reserved: postgres.ReservedSql;
		try {
			reserved = await this.#sql.reserve();
		} catch (err) {
			throw storeError(err);
		}
		const prepare = this.#prepare;
		const lane: Lane = {};
		return {
			unsafe: (query, values) => run(reserved, query, values, prepare, lane),
			release: () => reserved.release(),
			// postgres.js hands a reserved connection back, never closes it: close the connection the reservation's
			// queries ran on. A reservation that placed no query has no known connection; then open a transaction and
			// release, as the pool closes a connection released inside one (pool.js `release`, `onready`). A connection
			// still open when the wait ends is closing or has BEGIN in flight, and the pool lends it to nobody again.
			close: async () => {
				const ending = closeConnection(lane.connection) ?? reserved.unsafe("BEGIN").execute();
				await Promise.race([Promise.resolve(ending).then(noop, noop), Bun.sleep(CLOSE_WAIT_MS)]);
				reserved.release();
			},
		};
	}

	async end(): Promise<void> {
		await this.#sql.end();
	}
}

function noop(): void {}
