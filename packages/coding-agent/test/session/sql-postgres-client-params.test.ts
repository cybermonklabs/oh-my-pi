/**
 * The SQL session store's PostgreSQL client opens through postgres.js, which sends every URL parameter it does not
 * read itself to the server as a startup parameter. Bun's SQL, the store's client before it, read some of those on
 * the client: `sslpassword` (the client key's passphrase, a secret a server can log), `socket`, `tls`, the libpq
 * client keywords. The client refuses each one that names no server setting before it opens a connection, naming it
 * and never its value; a name that is also a server setting (`tcp_user_timeout`) reaches the server, as it did with
 * release 6. The names come from the Bun, the postgres.js and the PostgreSQL this test runs on, so a later version of
 * any of them changes them:
 *
 * - Bun exposes no list of the names it reads, so every word in the source of the module that reads a PostgreSQL
 *   URL's parameters (found by the frame of Bun's own URL-parameter error, read from the running executable) is a
 *   candidate, and Bun's SQL itself says which candidates it keeps off the server: a name it takes as an option, or
 *   whose value it refuses, is not among the startup parameters of the client it makes.
 * - postgres.js says which of those it would send: a name it does not read is in its parsed `connection`.
 * - PostgreSQL says which of those are its settings: their names are in `pg_settings`, compared in lower case as the
 *   server compares them.
 *
 * `path` stays: the client opens it as the server's unix socket, a socket file or, as Bun's SQL did, the directory
 * that holds `.s.PGSQL.<port>`. A fake server on a unix socket needs no database; the rows on a real PostgreSQL run
 * where `OMP_TEST_SQL_POSTGRES_URL` names a server (for the unix socket rows, one whose socket directory is on this
 * machine).
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { checkSessionStore, resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { PostgresStoreClient, PostgresUrlRefusal } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import postgres from "postgres";
import { type Answer, fakePostgres } from "../helpers/fake-postgres";

/** A value no refusal may print. */
const SECRET = "value-no-refusal-prints-5c1e";
/** The value each candidate is tried with: a file, so postgres.js reads it when the name is a certificate's. */
const PROBE = import.meta.path;

function urlWith(name: string, value: string): string {
	return `postgres://u@h/db?${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
}

/** The module of Bun's SQL that reads a PostgreSQL URL's parameters, from the frame that refuses an unknown `sslmode`. */
function bunUrlReaderModule(): string {
	try {
		new SQL(urlWith("sslmode", "no-such-mode"));
	} catch (err) {
		const frame = /\(internal:([^:)]+):\d+:\d+\)/.exec(String((err as Error).stack));
		if (frame) return frame[1] as string;
	}
	throw new Error("Bun's SQL accepted an unknown sslmode, or named no internal module in its stack");
}

/** Every word of that module's source, as the running Bun executable holds it, and each in upper case. */
async function bunUrlReaderWords(): Promise<string[]> {
	const module = bunUrlReaderModule();
	const executable = Buffer.from(await Bun.file(process.execPath).arrayBuffer());
	const start = executable.indexOf(`// src/js/internal/${module}.ts\n`);
	const end = start === -1 ? -1 : executable.indexOf("\nreturn $})", start);
	if (end === -1) throw new Error(`${process.execPath} holds no source of internal:${module}`);
	const words = executable.toString("latin1", start, end).match(/[A-Za-z_][A-Za-z0-9_-]*/g) ?? [];
	return [...new Set(words.flatMap(word => [word, word.toUpperCase()]))];
}

/** Whether Bun's SQL keeps `name` off the server: it is no startup parameter of the client Bun makes, or Bun refuses its value. */
function bunKeepsOnClient(name: string): boolean {
	let startup: string[];
	try {
		const { query } = new SQL(urlWith(name, PROBE)).options as { query?: unknown };
		startup = String(query).split("\0");
	} catch {
		return true;
	}
	return !startup.some((field, i) => i % 2 === 0 && field === name);
}

/** Whether postgres.js sends `name` to the server: it is in the startup parameters postgres.js parses from the URL. */
function postgresSends(name: string): boolean {
	try {
		return Object.hasOwn(postgres(urlWith(name, PROBE)).options.connection, name);
	} catch {
		return false;
	}
}

/** The store client's refusal of `url`, or `undefined` when it makes the client (and ends it) or fails otherwise. */
async function refusalOf(url: string): Promise<PostgresUrlRefusal | undefined> {
	let client: PostgresStoreClient;
	try {
		client = new PostgresStoreClient(url, { max: 1, idleTimeoutSeconds: 1 });
	} catch (err) {
		return err instanceof PostgresUrlRefusal ? err : undefined;
	}
	await client.end();
	return undefined;
}

function shows(err: Error, text: string): boolean {
	return [err.message, err.stack, String(err.cause)].some(part => part?.includes(text));
}

function answers(_query: string): Answer {
	return { tag: "SELECT 1", status: "I" };
}

/**
 * The unix socket directory of the server `url` names and its port, when the directory is on this machine; `undefined`
 * when `url`'s login may not read `unix_socket_directories` (a role without `pg_read_all_settings`).
 */
async function localSocketOf(url: string | undefined): Promise<{ dir: string; port: string } | undefined> {
	if (!url) return undefined;
	const sql = postgres(url, { max: 1, onnotice: () => {} });
	try {
		const [row] = await sql<{ dirs: string; port: string }[]>`
			SELECT current_setting('unix_socket_directories') AS dirs, current_setting('port') AS port`;
		for (const dir of (row?.dirs ?? "").split(",").map(dir => dir.trim())) {
			const stats = await fs.stat(`${dir}/.s.PGSQL.${row?.port}`).catch(() => undefined);
			if (stats?.isSocket()) return { dir, port: row?.port ?? "" };
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		await sql.end();
	}
}

/** The names of the settings of the server `url` names, in lower case. */
async function serverSettingsOf(url: string | undefined): Promise<Set<string> | undefined> {
	if (!url) return undefined;
	const sql = postgres(url, { max: 1, onnotice: () => {} });
	try {
		const rows = await sql<{ name: string }[]>`SELECT name FROM pg_settings`;
		return new Set(rows.map(({ name }) => name.toLowerCase()));
	} finally {
		await sql.end();
	}
}

const STORE_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL ?? STORE_URL;
const serverSocket = STORE_URL ? await localSocketOf(ADMIN_URL) : undefined;
const serverSettings = STORE_URL ? await serverSettingsOf(ADMIN_URL) : undefined;

/**
 * The login and database keys postgres.js 4.4.0 reads from a URL's query before its authority and path (index.js
 * `parseOptions`); of a repeated key it reads the last value.
 */
const QUERY_IDENTITY = ["user", "password", "dbname"] as const;

/**
 * `STORE_URL`'s login and database, from its authority and path and from every value of the query keys postgres.js
 * reads first ({@link QUERY_IDENTITY}) in their order, on the server's unix socket `path`, with the server's own `port`
 * as the URL's only port and PostgreSQL's plain negotiation with no TLS, whatever address, port or TLS parameters
 * `STORE_URL` carries.
 */
function socketUrl(path: string, port: string): string {
	const store = new URL(STORE_URL as string);
	const url = new URL(`postgres://localhost:${port}${store.pathname}`);
	url.username = store.username;
	url.password = store.password;
	for (const [key, value] of store.searchParams) {
		if ((QUERY_IDENTITY as readonly string[]).includes(key)) url.searchParams.append(key, value);
	}
	url.searchParams.set("path", path);
	url.searchParams.set("sslmode", "disable");
	url.searchParams.set("sslnegotiation", "postgres");
	return url.href;
}

/** The database and login postgres.js opens `STORE_URL` with. */
function storeIdentity(): { database: string | null; user: string } {
	const { database, user } = postgres(STORE_URL as string).options;
	return { database, user: String(user) };
}

describe("the SQL session store's PostgreSQL client and the URL's client parameters", () => {
	const cleanup: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	it.skipIf(!serverSettings)(
		"refuses every parameter Bun's SQL kept on the client that postgres.js would send and the server has no setting of, naming it and not its value",
		async () => {
			const settings = serverSettings as Set<string>;
			const candidates = await bunUrlReaderWords();
			const expected = candidates.filter(
				name =>
					name.toLowerCase() !== "path" &&
					!settings.has(name.toLowerCase()) &&
					bunKeepsOnClient(name) &&
					postgresSends(name),
			);
			const kept = candidates.filter(
				name => settings.has(name.toLowerCase()) && bunKeepsOnClient(name) && postgresSends(name),
			);
			const refused: string[] = [];
			const unnamedOrShown: string[] = [];
			for (const name of candidates) {
				const refusal = await refusalOf(urlWith(name, SECRET));
				if (!refusal) continue;
				refused.push(name);
				if (!refusal.message.includes(JSON.stringify(name)) || shows(refusal, SECRET)) unnamedOrShown.push(name);
			}
			expect({
				expected: expected.includes("sslpassword") && expected.includes("socket"),
				kept: kept.includes("tcp_user_timeout"),
				refused,
				unnamedOrShown,
			}).toEqual({
				expected: true,
				kept: true,
				refused: expected,
				unnamedOrShown: [],
			});
		},
	);

	it.skipIf(!STORE_URL || !!process.env.OMP_TEST_SQL_POSTGRES_POOLER)(
		"sends tcp_user_timeout, a server setting, to the server over TCP, in any case",
		async () => {
			const settings: Record<string, string | undefined> = {};
			for (const name of ["tcp_user_timeout", "TCP_USER_TIMEOUT"]) {
				const url = new URL(STORE_URL as string);
				url.searchParams.set(name, "12000");
				const client = new PostgresStoreClient(url.href, { max: 1, idleTimeoutSeconds: 1 });
				try {
					const [row] = (await client.unsafe(
						"SELECT current_setting('tcp_user_timeout') AS timeout",
					)) as unknown as Array<{ timeout: string }>;
					settings[name] = row?.timeout;
				} finally {
					await client.end();
				}
			}
			expect(settings).toEqual({ tcp_user_timeout: "12000", TCP_USER_TIMEOUT: "12000" });
		},
	);

	it("refuses sslpassword and socket before any connection, with the passphrase in no error, cause, stack or log", async () => {
		const dir = await TempDir.create("@omp-pg-params-");
		cleanup.push(() => dir.remove());
		const fake = fakePostgres(answers, { unix: dir.join(".s.PGSQL.5432") });
		cleanup.push(() => fake.stop());
		const logged: string[] = [];
		for (const level of ["error", "warn", "info", "debug"] as const) {
			const spy = spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				logged.push(Bun.inspect(args));
			});
			cleanup.push(() => spy.mockRestore());
		}
		const dsnFile = dir.join("dsn");
		const env = { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
		const outcomes: Record<string, { message: string; shown: boolean }> = {};
		for (const query of [`sslpassword=${SECRET}`, `socket=${encodeURIComponent(dir.path())}`]) {
			await Bun.write(dsnFile, `${fake.url}&${query}`);
			const opened = await resolveSessionStorage({ settings: Settings.isolated(), env }).then(
				() => undefined,
				(err: unknown) => err as Error,
			);
			const checked = await checkSessionStore({ settings: Settings.isolated(), env, sessionId: "s" }).then(
				() => undefined,
				(err: unknown) => err as Error,
			);
			for (const [how, err] of [
				["open", opened],
				["check", checked],
			] as const) {
				outcomes[`${how} ${query.split("=")[0]}`] = {
					message: err?.message ?? "no error",
					shown: err ? shows(err, SECRET) : false,
				};
			}
		}
		const refused = (name: string) => ({
			message: `OMP_SESSION_SQL_DSN_FILE names ${dsnFile}, whose connection URL is refused: URL parameter "${name}" is not supported: the PostgreSQL client would send it to the server as a startup parameter`,
			shown: false,
		});
		expect({
			outcomes,
			connections: fake.connections.length,
			logged: logged.filter(line => line.includes(SECRET)),
		}).toEqual({
			outcomes: {
				"open sslpassword": refused("sslpassword"),
				"check sslpassword": refused("sslpassword"),
				"open socket": refused("socket"),
				"check socket": refused("socket"),
			},
			connections: 0,
			logged: [],
		});
	});

	it("opens `path` naming the directory of the socket as <dir>/.s.PGSQL.5432 when the URL names no port", async () => {
		const dir = await TempDir.create("@omp-pg-socket-dir-");
		cleanup.push(() => dir.remove());
		const fake = fakePostgres(answers, { unix: dir.join(".s.PGSQL.5432") });
		cleanup.push(() => fake.stop());
		const client = new PostgresStoreClient(
			`postgres://fake@localhost/fake-db?path=${encodeURIComponent(dir.path())}&sslmode=disable`,
			{ max: 1, idleTimeoutSeconds: 60 },
		);
		cleanup.push(() => client.end());
		await client.unsafe("SELECT 1");
		expect(fake.connections.map(({ startup, messages }) => ({ database: startup.database, messages }))).toEqual([
			{ database: "fake-db", messages: ["Q SELECT 1"] },
		]);
	});

	it.skipIf(!serverSocket)(
		"opens a real PostgreSQL by its unix socket, `path` naming the directory (the URL's port) or the socket file",
		async () => {
			const { dir, port } = serverSocket as { dir: string; port: string };
			const opened: Record<string, unknown> = {};
			for (const [form, path] of [
				["directory", dir],
				["socket file", `${dir}/.s.PGSQL.${port}`],
			] as const) {
				const client = new PostgresStoreClient(socketUrl(path, port), { max: 1, idleTimeoutSeconds: 1 });
				try {
					const [row] = (await client.unsafe(
						"SELECT inet_server_addr() IS NULL AS unix, current_setting('port') AS port, current_database() AS database, current_user AS user",
					)) as unknown as Array<{ unix: boolean; port: string; database: string; user: string }>;
					opened[form] = row;
				} finally {
					await client.end();
				}
			}
			const reached = { unix: true, port, ...storeIdentity() };
			expect(opened).toEqual({ directory: reached, "socket file": reached });
		},
	);
});
