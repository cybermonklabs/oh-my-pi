/**
 * What every harness command shares: the refusals that keep it off any
 * database but a local scratch server, the database names it makes, and the
 * fixture's description, which the fixture database itself holds.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SQL } from "bun";

/** The `bun --preload` script that counts the store's in-memory calls. */
export const PRELOAD = path.join(import.meta.dir, "preload.ts");

/** What a count with no source reads, in the JSON and in the report. */
export const NOT_MEASURED = "not measured";
export type NotMeasured = typeof NOT_MEASURED;
/** A count, or "not measured" when no source gave it (a hook missing from the build, a check that failed). */
export type Measured = number | NotMeasured;

/** An error the CLI prints as one line, without a stack. */
export class HarnessError extends Error {
	override name = "HarnessError";
}

const LOCAL_HOSTS: Record<string, true> = { "127.0.0.1": true, localhost: true };
/** Names of this machine's loopback interface, as a URL's `hostname` spells them. */
const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, localhost: true, "[::1]": true, "::1": true };
const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** The server a DSN connects to, with every loopback name of this machine read as one host. */
function server(url: URL): string {
	const host = url.hostname.toLowerCase();
	return `${LOOPBACK_HOSTS[host] ? "loopback" : host}:${url.port || "5432"}`;
}

/**
 * Refuse a DSN the harness must not use: one whose host is not 127.0.0.1 or
 * localhost, or one that leads to the server of the live session store of the
 * calling shell, the contents of `$OMP_SESSION_SQL_DSN_FILE`: the same host
 * and port, with `localhost`, `127.0.0.1` and `::1` taken as one host, so no
 * alias of a live store on this machine passes.
 */
export function assertSafeDsn(dsn: string, what: string): URL {
	let url: URL;
	try {
		url = new URL(dsn.trim());
	} catch {
		throw new HarnessError(`${what} is not a postgres:// URL`);
	}
	if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
		throw new HarnessError(`${what} must be a postgres:// URL`);
	}
	if (!LOCAL_HOSTS[url.hostname]) {
		throw new HarnessError(`${what} names host ${url.hostname}; the harness connects only to 127.0.0.1 or localhost`);
	}
	if (url.searchParams.has("host") || url.searchParams.has("hostaddr")) {
		throw new HarnessError(
			`${what} sets host or hostaddr in its query; the harness connects only over TCP to 127.0.0.1`,
		);
	}
	const liveFile = process.env.OMP_SESSION_SQL_DSN_FILE?.trim();
	if (liveFile) {
		let live: string | undefined;
		try {
			live = fs.readFileSync(liveFile, "utf8").trim();
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new HarnessError(
					`$OMP_SESSION_SQL_DSN_FILE is set but cannot be read, so the harness cannot tell that ${what} is not the live store; unset it or make it readable`,
				);
			}
		}
		let sameServer = false;
		if (live) {
			try {
				sameServer = server(new URL(live)) === server(url);
			} catch {
				// Not a URL: only the exact comparison applies.
			}
		}
		if (live && (live === dsn.trim() || sameServer)) {
			throw new HarnessError(
				`${what} leads to the server of the live session store named by $OMP_SESSION_SQL_DSN_FILE (${server(url)}); the harness never connects to it`,
			);
		}
	}
	return url;
}

export function assertDatabaseName(name: string, what: string): string {
	if (!DATABASE_NAME.test(name))
		throw new HarnessError(`${what} ${JSON.stringify(name)} must match ${DATABASE_NAME.source}`);
	return name;
}

/** `admin` pointed at database `name`, with TLS off so the counting proxy can read the protocol. */
export function databaseDsn(admin: URL, name: string): string {
	const url = new URL(admin.href);
	url.pathname = `/${assertDatabaseName(name, "database name")}`;
	url.searchParams.set("sslmode", "disable");
	return assertSafeDsn(url.href, `the DSN of database ${name}`).href;
}

export function connect(dsn: string): SQL {
	return new SQL(dsn, { max: 1, idleTimeout: 2 });
}

/**
 * The whole environment of a process the harness starts, as `env -i` would
 * give it: PATH, its own HOME and XDG directories, TMPDIR, and `extra`.
 * Nothing else of the calling shell (its session store, its profile, its
 * agent directory) reaches the child.
 */
export function cleanEnv(home: string, tmp: string, extra: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: home,
		TMPDIR: tmp,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		XDG_STATE_HOME: path.join(home, ".local", "state"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
		...extra,
	};
}

/** The statement that makes a database collated as the live store is (`'a/b' < 'a0'` is false there). */
export function createDatabaseStatement(name: string): string {
	return `CREATE DATABASE ${assertDatabaseName(name, "database name")} TEMPLATE template0 LOCALE_PROVIDER libc LC_COLLATE 'en_US.UTF-8' LC_CTYPE 'en_US.UTF-8'`;
}

export async function databaseExists(admin: SQL, name: string): Promise<boolean> {
	return (await admin.unsafe("SELECT 1 FROM pg_database WHERE datname = $1", [name])).length > 0;
}

/**
 * Drop database `name`, first making it droppable when it is a template. Only {@link dropHarnessDatabase} calls it.
 * Without FORCE: a plain drop ends an autovacuum worker in the database itself and waits up to 5 s for any other
 * session to leave. FORCE must signal every backend there, and fails (42501) on an autovacuum worker for an admin
 * login that is no superuser and has no pg_signal_backend, as a login that may only create databases is.
 */
async function dropDatabase(admin: SQL, name: string): Promise<void> {
	assertDatabaseName(name, "database name");
	if (!(await databaseExists(admin, name))) return;
	await admin.unsafe(`ALTER DATABASE ${name} IS_TEMPLATE false`);
	await admin.unsafe(`DROP DATABASE ${name}`);
}

/** Whether database `name` holds the harness's marker table, {@link FIXTURE_TABLE}. */
async function holdsFixtureTable(admin: URL, name: string): Promise<boolean> {
	const client = connect(databaseDsn(admin, name));
	try {
		const [row] = (await client.unsafe("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS held", [
			FIXTURE_TABLE,
		])) as Array<{
			held: boolean;
		}>;
		return row?.held === true;
	} finally {
		await client.close();
	}
}

/**
 * Drop database `name` only when the harness made it: every database the
 * harness makes holds {@link FIXTURE_TABLE} (a fixture from its first
 * statement on, a run database as its copy, an append database as made). Any
 * other database, and one whose table cannot be looked up, is refused by name.
 * A database that does not exist is left as it is.
 */
export async function dropHarnessDatabase(admin: URL, client: SQL, name: string): Promise<void> {
	assertDatabaseName(name, "database name");
	if (!(await databaseExists(client, name))) return;
	let held: boolean;
	try {
		held = await holdsFixtureTable(admin, name);
	} catch (err) {
		throw new HarnessError(
			`refusing to drop database ${name}: cannot look for ${FIXTURE_TABLE} in it (${(err as Error).message})`,
		);
	}
	if (!held) {
		throw new HarnessError(
			`refusing to drop database ${name}: it holds no ${FIXTURE_TABLE}, so the harness did not make it`,
		);
	}
	await dropDatabase(client, name);
}

/** Remove a fixture's directory, only when it is a directory the seeder made: `$TMPDIR/<FIXTURE_DIR_PREFIX>…`. */
export function removeFixtureDir(dir: string | undefined): string | undefined {
	if (!dir) return undefined;
	const resolved = path.resolve(dir);
	if (
		path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
		!path.basename(resolved).startsWith(FIXTURE_DIR_PREFIX)
	) {
		return undefined;
	}
	fs.rmSync(resolved, { recursive: true, force: true });
	return resolved;
}

/** The table of the fixture database that describes it; Oh My Pi never reads it. */
export const FIXTURE_TABLE = "public.omp_harness_fixture";
/** The name each fixture directory starts with; only such a directory is ever removed. */
export const FIXTURE_DIR_PREFIX = "omp-store-fx-";

/** A session the start cases open, by its id and the path of its file. */
export interface FixtureSession {
	id: string;
	path: string;
}

/** What the seeder records about a fixture, and the start driver and report read. */
export interface FixtureMeta {
	database: string;
	/** The fixture's own directory under `$TMPDIR`: HOME and the project directories live there. */
	dir: string;
	home: string;
	sessionsRoot: string;
	roleCwd: string;
	roleDir: string;
	otherCwd: string;
	otherDir: string;
	/** A session stored in the role's directory under its generated name. */
	roleStored: FixtureSession;
	/** A session stored in another project's directory. */
	otherStored: FixtureSession;
	/** The session the role directory's `current.jsonl` holds. */
	roleCurrent: FixtureSession;
	/** An id no stored file holds: the `new-id` case of every run starts under it, so base and head open the same name. */
	newId?: string;
	counts: {
		files: number;
		directories: number;
		parts: number;
		blobs: number;
		refs: number;
		currentFiles: number;
		subagentFiles: number;
		advisorFiles: number;
		roleFiles: number;
		idRows?: number;
	};
	schema: { idsTable: boolean; sidIndex: boolean; cpathIndex: boolean; ppathIndex: boolean };
	seededWith: string;
	seededAt: string;
	seedSeconds: number;
	sizeBytes: number;
}

export async function readFixtureMeta(admin: URL, database: string): Promise<FixtureMeta> {
	const client = connect(databaseDsn(admin, database));
	try {
		const [row] = await client.unsafe(`SELECT value FROM ${FIXTURE_TABLE} WHERE key = 'meta'`);
		if (!row) throw new HarnessError(`database ${database} holds no fixture description; seed it with the harness`);
		return (typeof row.value === "string" ? JSON.parse(row.value) : row.value) as FixtureMeta;
	} finally {
		await client.close();
	}
}

/** The source tree's CLI entry and a module of its session code. */
export function treePaths(tree: string): { tree: string; cli: string; session: (module: string) => string } {
	const root = path.resolve(tree);
	const cli = path.join(root, "packages/coding-agent/src/cli.ts");
	if (!fs.existsSync(cli)) throw new HarnessError(`--tree ${tree} has no packages/coding-agent/src/cli.ts`);
	return { tree: root, cli, session: module => path.join(root, "packages/coding-agent/src/session", module) };
}

/** The commit a source tree is at, by its jj or git metadata, for the report. */
export function treeRevision(tree: string): string {
	for (const command of [
		["jj", "log", "--no-pager", "--ignore-working-copy", "-r", "@-", "-T", "commit_id.short(12)", "--no-graph"],
		["git", "rev-parse", "--short=12", "HEAD"],
	]) {
		const result = Bun.spawnSync(command, { cwd: tree, stdout: "pipe", stderr: "ignore" });
		const out = result.stdout.toString().trim();
		if (result.exitCode === 0 && out) return out;
	}
	return "unknown";
}

/** `--<cwd with / as ->--`: the store's directory for a cwd outside HOME and the temp root. */
export function sessionDirName(cwd: string): string {
	return `--${fs
		.realpathSync(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
}
