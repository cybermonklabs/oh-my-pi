/**
 * `omp mv` of a project whose sessions a SQL store keeps. The move rewrites session files and this machine's indexes,
 * not the rows of a store, so a SQL-stored session would stay at the old project's key while the directory and its
 * history moved on. The move must refuse before it changes anything: no file, no local index, no row, no log and no
 * move broker. It reads what a launch in each directory it rebases would read to pick the storage: the environment,
 * the directory's dotenv files, the profile's settings (legacy `settings.json` included), the directory's own `.omp`
 * settings and the config overlays. A profile that keeps its sessions in files still moves, and its session goes
 * with it.
 *
 * SQLite runs always; PostgreSQL and MySQL (the MySQL rows run against MariaDB when that URL names a MariaDB server)
 * run when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a server, each in a database of its own.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
// The typed error is read from the module, not imported by name, so the rows load, and fail by their assertions,
// on a build without it.
import * as projectMove from "@oh-my-pi/pi-coding-agent/session/project-move";
import { ProjectMoveBroker } from "@oh-my-pi/pi-coding-agent/session/project-move-broker";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionStorageConfigError } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	__saveDirsForTests,
	getHistoryDbPath,
	getSessionsDir,
	getTranscriptIndexDbPath,
	setAgentDir,
	TempDir,
} from "@oh-my-pi/pi-utils";
import type { SQL } from "bun";
import { withEnv } from "../helpers/Ucodingagen4";
import { assistant } from "../helpers/refusing-session-stores";
import { openTestSqlClient, readStoredSessions } from "../helpers/sql-session-storage";
import { cliDatabase, LEASE_BACKENDS, transcript, userTurn } from "./sql-session-lease-fixture";

const CLI = path.join(import.meta.dir, "../../src/cli.ts");
const PACKAGE_DIR = path.join(import.meta.dir, "../..");
const TABLE = "omp_session_files";
const REFUSAL = "SQL-stored sessions cannot be moved in this build";
const UNDECIDED = "cannot tell whether sessions under the directory are kept in a SQL store";
/** The most directories the storage check walks for nested project settings, as the docs state. */
const WALK_LIMIT = 50_000;

const { moveProject } = projectMove;

/** Whether `error` is the typed refusal, `SqlSessionMoveUnsupportedError`; never for a build that has no such type. */
function isTypedRefusal(error: unknown): boolean {
	const type = (projectMove as { SqlSessionMoveUnsupportedError?: abstract new (...args: never[]) => Error })
		.SqlSessionMoveUnsupportedError;
	return typeof type === "function" && error instanceof type;
}

type Env = Record<string, string | undefined>;

/** A project, the profile that keeps its history, and the paths a move would change. */
interface Project {
	root: string;
	agentDir: string;
	/** The configuration root every `omp` of this profile writes its state and logs under. */
	configRoot: string;
	source: string;
	destination: string;
	/**
	 * The environment every `omp` of this profile runs with: no daemon, no storage, overlay or trust setting from the
	 * test's own environment, and the test runner's log directory left out, so a log lands under `configRoot`.
	 */
	env: Env;
}

interface Layout {
	/** The source, relative to the temporary root. */
	source?: string;
	/** The destination, relative to the temporary root. */
	destination?: string;
	/** The caller already moved the directory, as for `omp mv --virtual`: the tree is at the destination. */
	virtual?: boolean;
}

async function project(
	cleanup: AsyncDisposableStack,
	{ source = "before", destination = "after", virtual = false }: Layout = {},
): Promise<Project> {
	const temp = TempDir.createSync("@omp-mv-sql-");
	cleanup.defer(() => temp.remove());
	const root = await fs.realpath(temp.path());
	const agentDir = path.join(root, "agent");
	const where = {
		root,
		agentDir,
		configRoot: path.join(root, "config-root"),
		source: path.join(root, source),
		destination: path.join(root, destination),
	};
	await Bun.write(path.join(virtual ? where.destination : where.source, "keep.txt"), "workspace data");
	await fs.mkdir(agentDir, { recursive: true });
	cleanup.defer(__saveDirsForTests());
	setAgentDir(agentDir);
	return {
		...where,
		env: {
			PI_CODING_AGENT_DIR: agentDir,
			OMP_CONFIG_ROOT: where.configRoot,
			OMP_DAEMON_DIR: path.join(root, "no-daemon"),
			OMP_DAEMON_TCP: "",
			OMP_SESSION_STORAGE: undefined,
			OMP_SESSION_SQL_DSN_FILE: undefined,
			PI_SESSION_STORAGE: undefined,
			PI_SESSION_SQL_DSN_FILE: undefined,
			PI_CONFIG_FILES: undefined,
			OMP_UNTRUSTED_PROJECT: undefined,
			PI_TEST_RUNTIME: undefined,
			// Bun's dotenv mode comes from the row, not from the test runner.
			BUN_ENV: undefined,
			XDG_CONFIG_HOME: undefined,
			XDG_DATA_HOME: undefined,
			XDG_STATE_HOME: undefined,
			XDG_CACHE_HOME: undefined,
			BUN_JSC_useJITDump: undefined,
			BUN_JSC_jitDumpDirectory: undefined,
		},
	};
}

/** The store a profile's settings name: its DSN file, a client on it, and how it must be named in a refusal. */
interface Store {
	adapter: SqlSessionStorageAdapter;
	dsnFile: string;
	sql: SQL;
	kind: string;
	label: string;
	/** Parts of the connection string no message may show: a password, a user, a query. */
	secrets: string[];
}

async function sqlStore(
	adapter: SqlSessionStorageAdapter,
	url: string | undefined,
	where: Project,
	cleanup: AsyncDisposableStack,
): Promise<Store> {
	const dsnFile = path.join(where.root, "store", "session.dsn");
	if (adapter === "sqlite") {
		const file = path.join(where.root, "store", "sessions.db");
		await fs.mkdir(path.dirname(file), { recursive: true });
		const dsn = `sqlite://${file}`;
		await Bun.write(dsnFile, `${dsn}\n`);
		const sql = openTestSqlClient(dsn);
		cleanup.defer(() => sql.close());
		return { adapter, dsnFile, sql, kind: "SQLite", label: file, secrets: [] };
	}
	if (!url) throw new Error(`no server for ${adapter}`);
	const database = cleanup.use(await cliDatabase(adapter, url));
	await Bun.write(dsnFile, `${database.dsn}\n`);
	const parsed = new URL(database.dsn);
	return {
		adapter,
		dsnFile,
		sql: database.sql,
		kind: adapter === "postgres" ? "PostgreSQL" : "MySQL or MariaDB",
		label: `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
		secrets: parsed.password ? [decodeURIComponent(parsed.password)] : [],
	};
}

/** A store on `store` as the CLI opens one: it claims what it writes. */
async function openStore(store: Store, cleanup: AsyncDisposableStack, claims: boolean): Promise<SqlSessionStorage> {
	const storage = await SqlSessionStorage.create({ client: store.sql, claims });
	cleanup.defer(async () => {
		await storage.releaseHeldClaims?.();
		await storage.drain().catch(() => undefined);
	});
	await storage.refresh();
	return storage;
}

/** This machine's prompt history and transcript index, each with a row for the session started in `cwd`. */
function writeIndexes(where: Project, sessionFile: string, cwd: string): void {
	{
		using db = new Database(getHistoryDbPath(where.agentDir));
		db.run("CREATE TABLE history(prompt TEXT, cwd TEXT)");
		db.run("INSERT INTO history VALUES (?, ?)", ["a prompt in the project", cwd]);
	}
	{
		using db = new Database(getTranscriptIndexDbPath(where.agentDir));
		db.run("CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT UNIQUE, cwd TEXT, indexed INTEGER)");
		db.run("INSERT INTO files VALUES (1, ?, ?, 0)", [sessionFile, cwd]);
	}
}

/** A closed session started in `cwd`, as rows of `store`, and this machine's indexes of it; its id. */
async function closedSession(where: Project, store: Store, cwd: string): Promise<string> {
	const id = crypto.randomUUID();
	const file = path.join(sessionDirForCwd(cwd, getSessionsDir()), `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	{
		await using writing = new AsyncDisposableStack();
		const storage = await openStore(store, writing, false);
		await storage.writeText(file, transcript(id, "before the move", cwd));
	}
	writeIndexes(where, file, cwd);
	return id;
}

type Tree = Record<string, string> | "absent";

/**
 * Every file and directory under `dir`, a file by the hash of its bytes, leaving out names `ignore` matches;
 * `"absent"` when `dir` does not exist. Any other read error fails the snapshot, so it cannot pass as no change.
 */
async function tree(dir: string, ignore?: RegExp): Promise<Tree> {
	const found: Record<string, string> = {};
	const walk = async (at: string): Promise<void> => {
		for (const entry of await fs.readdir(at, { withFileTypes: true })) {
			const full = path.join(at, entry.name);
			const name = path.relative(dir, full);
			if (ignore?.test(entry.name)) continue;
			if (entry.isDirectory()) {
				found[`${name}/`] = "directory";
				await walk(full);
			} else if (entry.isSymbolicLink()) {
				found[name] = `link to ${await fs.readlink(full)}`;
			} else {
				found[name] = Bun.hash(await Bun.file(full).bytes()).toString(16);
			}
		}
	};
	try {
		await walk(dir);
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code === "ENOENT" &&
			(await fs.lstat(dir).catch(() => undefined)) === undefined
		)
			return "absent";
		throw error;
	}
	return found;
}

/**
 * What a move may change: the project's tree, the destination, the profile (sessions and indexes), the
 * configuration root (state and logs) and the rows.
 */
async function snapshot(where: Project, store: Store | undefined, ignore?: RegExp) {
	return {
		project: await tree(where.source, ignore),
		destination: await tree(where.destination, ignore),
		profile: await tree(where.agentDir),
		configRoot: await tree(where.configRoot),
		rows: store ? await storeRows(store) : [],
	};
}

/** Every row of the session tables, in key order, as text. */
async function storeRows(store: Store): Promise<string[]> {
	const rows: string[] = [];
	for (const [table, columns, order] of [
		[TABLE, "path, content, mtime_ms, byte_len, title", "path"],
		[`${TABLE}_parts`, "path, start_offset, content", "path, start_offset"],
		[`${TABLE}_ids`, "path, session_id", "path"],
	]) {
		const found = (await store.sql.unsafe(`SELECT ${columns} FROM ${table} ORDER BY ${order}`)) as object[];
		for (const row of found) {
			rows.push(
				`${table} ${JSON.stringify(row, (_key, value) => (typeof value === "bigint" ? `${value}` : value))}`,
			);
		}
	}
	return rows;
}

/**
 * Where the store keeps session `id`, started in `cwd` under the source, after the move: under the old or the new
 * directory's key, and which of the two its header names.
 */
async function sessionPlace(store: Store, where: Project, id: string, cwd = where.source): Promise<string> {
	const moved = path.join(where.destination, path.relative(where.source, cwd));
	const oldBucket = sessionDirForCwd(cwd, getSessionsDir(where.agentDir));
	const newBucket = sessionDirForCwd(moved, getSessionsDir(where.agentDir));
	const places = (await readStoredSessions(store.sql, TABLE, store.adapter))
		.map(({ path: key, content }) => ({ key, header: sessionHeaderFromPrefix(Buffer.from(content))?.header }))
		.filter(({ header }) => header?.id === id)
		.map(({ key, header }) => {
			const bucket =
				path.dirname(key) === oldBucket
					? "the old directory's key"
					: path.dirname(key) === newBucket
						? "the new directory's key"
						: key;
			const headerCwd =
				header?.cwd === cwd
					? "the old directory"
					: header?.cwd === moved
						? "the new directory"
						: String(header?.cwd);
			return `at ${bucket}, header cwd ${headerCwd}`;
		});
	return places.length ? places.join("; ") : "gone";
}

const STAYED = "at the old directory's key, header cwd the old directory";

function changed(before: unknown, after: unknown): string {
	return Bun.deepEquals(before, after) ? "unchanged" : "changed";
}

/** What a refusal's text says: that SQL-stored sessions cannot move, which store it names, and any secret. */
function refusalText(message: string, store: Pick<Store, "kind" | "label" | "secrets">) {
	return {
		saysSqlSessionsCannotMove: message.includes(REFUSAL),
		namesTheStore: message.includes(`${store.kind} (${store.label})`),
		showsASecret: store.secrets.some(secret => message.includes(secret)),
	};
}

/** The environment `env` asks for on top of this process's: an `undefined` value leaves the name out. */
function childEnv(env: Env): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries({ ...process.env, NO_COLOR: "1", PI_NO_TITLE: "1", ...env })) {
		if (value !== undefined) result[key] = value;
	}
	return result;
}

async function omp(args: string[], env: Env, cwd: string) {
	const child = Bun.spawn([process.execPath, CLI, ...args], {
		cwd,
		env: childEnv(env),
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45_000,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr, pid: child.pid };
}

/** The settings that keep sessions in `store`, as config.yml text. */
function sqlSettingsYaml(store: Store): string {
	return ["session:", "  storage: sql", "  sql:", `    dsnFile: ${store.dsnFile}`, ""].join("\n");
}

/** The environment a launcher gives to keep sessions in `store`. */
function sqlEnv(store: Store): Env {
	return { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: store.dsnFile };
}

interface RefusalCase {
	where: Project;
	store: Store;
	/** The `omp` arguments, `mv` included. */
	args: string[];
	/** Where `omp mv` runs; the temporary root, outside the source, unless given. */
	cwd?: string;
	env?: Env;
	/** The directory under the source the session started in; the source unless given. */
	sessionCwd?: string;
	/** Names a snapshot leaves out: files a process writes for itself whatever it moves. */
	ignore?: (pid: number) => RegExp;
}

/** Run `omp mv` with a closed SQL-stored session in place, and report what it said and what it changed. */
async function refusalOutcome({ where, store, args, cwd = where.root, env = {}, sessionCwd, ignore }: RefusalCase) {
	const id = await closedSession(where, store, sessionCwd ?? where.source);
	const before = await snapshot(where, store);
	const mv = await omp(args, { ...where.env, ...env }, cwd);
	const exclude = ignore?.(mv.pid);
	const after = await snapshot(where, store, exclude);
	const beforeKept = exclude ? await filtered(before, exclude) : before;
	return {
		exit: mv.code === 0 ? "success" : "nonzero",
		stderr: { ...refusalText(mv.stderr, store), text: mv.stderr.includes(REFUSAL) ? "the refusal" : mv.stderr },
		project: changed(beforeKept.project, after.project),
		destination: changed(beforeKept.destination, after.destination),
		profileFilesAndIndexes: changed(before.profile, after.profile),
		configRootAndLogs: after.configRoot,
		storeRows: changed(before.rows, after.rows),
		session: await sessionPlace(store, where, id, sessionCwd ?? where.source),
	};
}

/** `taken` with the names `ignore` matches left out of its trees. */
async function filtered<T extends { project: Tree; destination: Tree }>(taken: T, ignore: RegExp): Promise<T> {
	const keep = (found: Tree): Tree =>
		found === "absent"
			? found
			: Object.fromEntries(Object.entries(found).filter(([name]) => !ignore.test(path.basename(name))));
	return { ...taken, project: keep(taken.project), destination: keep(taken.destination) };
}

function refusedUnchanged() {
	return {
		exit: "nonzero",
		stderr: { saysSqlSessionsCannotMove: true, namesTheStore: true, showsASecret: false, text: "the refusal" },
		project: "unchanged",
		destination: "unchanged",
		profileFilesAndIndexes: "unchanged",
		configRootAndLogs: "absent" as Tree,
		storeRows: "unchanged",
		session: STAYED,
	};
}

const rows = LEASE_BACKENDS.map(({ adapter, url }) => ({ adapter, url, runs: adapter === "sqlite" || !!url }));

describe("omp mv of a project whose sessions a SQL store keeps", () => {
	for (const row of rows) {
		const test = row.runs ? it : it.skip;

		test(`refuses with a typed error before it changes a file, an index, a row or the move broker, for a closed session (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// The profile's own settings name the store, as a hand-edited config.yml does.
			await Bun.write(path.join(where.agentDir, "config.yml"), sqlSettingsYaml(store));
			const id = await closedSession(where, store, where.source);
			const before = await snapshot(where, store);
			const broker = spyOn(ProjectMoveBroker, "begin");
			cleanup.defer(() => broker.mockRestore());

			const outcome = await withEnv(where.env, () => moveProject(where.source, where.destination)).then(
				moved => ({ moved }),
				(error: unknown) => ({
					refused: {
						typed: isTypedRefusal(error),
						...refusalText(error instanceof Error ? error.message : String(error), store),
					},
				}),
			);
			const after = await snapshot(where, store);

			expect({
				outcome,
				brokerCalls: broker.mock.calls.length,
				project: changed(before.project, after.project),
				destination: changed(before.destination, after.destination),
				profileFilesAndIndexes: changed(before.profile, after.profile),
				storeRows: changed(before.rows, after.rows),
				session: await sessionPlace(store, where, id),
			}).toEqual({
				outcome: {
					refused: { typed: true, saysSqlSessionsCannotMove: true, namesTheStore: true, showsASecret: false },
				},
				brokerCalls: 0,
				project: "unchanged",
				destination: "unchanged",
				profileFilesAndIndexes: "unchanged",
				storeRows: "unchanged",
				session: STAYED,
			});
		}, 60_000);

		test(`exits nonzero before it changes anything, and a live session goes on at the old directory (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);

			await using live = new AsyncDisposableStack();
			const storage = await openStore(store, live, true);
			const manager = SessionManager.create(
				where.source,
				sessionDirForCwd(where.source, getSessionsDir()),
				storage,
				{
					suppressBreadcrumb: true,
				},
			);
			live.defer(() => manager.close());
			manager.appendMessage(userTurn("before the move"));
			manager.appendMessage(assistant("a reply"));
			await manager.flush();
			const id = manager.getSessionId();
			const file = manager.getSessionFile();
			if (!file) throw new Error("the live session has no file");
			writeIndexes(where, file, where.source);
			const before = await snapshot(where, store);

			const mv = await omp(["mv", where.source, where.destination], { ...where.env, ...sqlEnv(store) }, where.root);
			const after = await snapshot(where, store);
			manager.appendMessage(userTurn("after the move"));
			await manager.flush();
			const stored = (await readStoredSessions(store.sql, TABLE, store.adapter)).find(
				({ path: key }) => key === file,
			)?.content;

			expect({
				exit: mv.code === 0 ? "success" : "nonzero",
				stderr: refusalText(mv.stderr, store),
				project: changed(before.project, after.project),
				destination: changed(before.destination, after.destination),
				profileFilesAndIndexes: changed(before.profile, after.profile),
				configRootAndLogs: after.configRoot,
				storeRows: changed(before.rows, after.rows),
				session: await sessionPlace(store, where, id),
				laterTurn: stored?.includes("after the move") ? "recorded" : "not recorded",
			}).toEqual({
				exit: "nonzero",
				stderr: { saysSqlSessionsCannotMove: true, namesTheStore: true, showsASecret: false },
				project: "unchanged",
				destination: "unchanged",
				profileFilesAndIndexes: "unchanged",
				configRootAndLogs: "absent",
				storeRows: "unchanged",
				session: STAYED,
				laterTurn: "recorded",
			});
		}, 60_000);

		test(`refuses when the source's own .env selects the store, with the move run from outside the source (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// A launch in the source reads this file; a launch in the temporary root, where the move runs, does not.
			await Bun.write(
				path.join(where.source, ".env"),
				`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${store.dsnFile}\n`,
			);

			expect(await refusalOutcome({ where, store, args: ["mv", where.source, where.destination] })).toEqual(
				refusedUnchanged(),
			);
		}, 60_000);

		test(`refuses when the source's .env.local selects the store, with the move run from outside the source (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// A launch in the source through Bun's runtime autoloads this file before omp starts, in any mode but test
			// (the test runner's NODE_ENV=test is not passed on).
			await Bun.write(
				path.join(where.source, ".env.local"),
				`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${store.dsnFile}\n`,
			);

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: { NODE_ENV: undefined },
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses when the source's .env.local selects the store through a variable it defines later (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// Bun expands a reference to a name the same file defines further down.
			await Bun.write(
				path.join(where.source, ".env.local"),
				`OMP_SESSION_STORAGE=$MOVE_KIND\nMOVE_KIND=sql\nOMP_SESSION_SQL_DSN_FILE=${store.dsnFile}\n`,
			);

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: { NODE_ENV: undefined },
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses when the launcher's NODE_ENV names no mode of Bun's and the source's .env.development selects the store (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// Bun reads the development files for any NODE_ENV but production and test.
			await Bun.write(
				path.join(where.source, ".env.development"),
				`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${store.dsnFile}\n`,
			);

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: { NODE_ENV: "staging" },
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses when the launcher's BUN_ENV is production and the source's .env.production selects the store (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// BUN_ENV picks Bun's mode before NODE_ENV: a launch here reads .env.production, not .env.development.
			await Bun.write(
				path.join(where.source, ".env.production"),
				`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${store.dsnFile}\n`,
			);
			await Bun.write(path.join(where.source, ".env.development"), "OMP_SESSION_STORAGE=file\n");

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: { BUN_ENV: "production", NODE_ENV: "development" },
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses when a directory under the source selects the store in the dotenv file of the launcher's NODE_ENV (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// The directory has no .omp and no .env: only its mode file, which Bun's runtime autoloads, makes it its own.
			const nested = path.join(where.source, "packages", "app");
			await Bun.write(
				path.join(nested, ".env.production"),
				`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${store.dsnFile}\n`,
			);

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: { NODE_ENV: "production" },
					sessionCwd: nested,
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses when an overlay given with --config selects the store (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// The project's sessions were started with `omp --config <overlay>`; the move gets the same overlay.
			await Bun.write(path.join(where.root, "overlay.yml"), sqlSettingsYaml(store));

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", "--config", "overlay.yml", where.source, where.destination],
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses, and migrates nothing, when the profile's legacy settings.json selects the store and it has no config.yml (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			await Bun.write(
				path.join(where.agentDir, "settings.json"),
				`// settings from before config.yml\n${JSON.stringify({ session: { storage: "sql", sql: { dsnFile: store.dsnFile } } })}\n`,
			);

			expect(await refusalOutcome({ where, store, args: ["mv", where.source, where.destination] })).toEqual(
				refusedUnchanged(),
			);
		}, 60_000);

		test(`refuses when a directory under the source selects the store in its own .omp/config.yml (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			const nested = path.join(where.source, "packages", "nested");
			await Bun.write(path.join(nested, ".omp", "config.yml"), sqlSettingsYaml(store));

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					sessionCwd: nested,
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses when the profile selects the store and only the source's own settings select files, for a session started in a directory under the source (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			await Bun.write(path.join(where.agentDir, "config.yml"), sqlSettingsYaml(store));
			await Bun.write(path.join(where.source, ".omp", "config.yml"), "session:\n  storage: file\n");
			// A launch here reads no project settings: its sessions go to the profile's store.
			const sub = path.join(where.source, "sub");
			await Bun.write(path.join(sub, "notes.txt"), "a directory without its own settings");

			expect(
				await refusalOutcome({ where, store, args: ["mv", where.source, where.destination], sessionCwd: sub }),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses a virtual move when the old path's overlay selects the store and the new path's does not (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup, { source: "a/before", destination: "b/after", virtual: true });
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// Each launch reads `../storage.yml` from its own directory: the old path's keeps sessions in the store.
			await Bun.write(path.join(where.root, "a", "storage.yml"), sqlSettingsYaml(store));
			await Bun.write(path.join(where.root, "b", "storage.yml"), "session:\n  storage: file\n");

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", "--virtual", where.source, where.destination],
					env: { PI_CONFIG_FILES: "../storage.yml" },
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses a virtual move when the source was made again, empty, after its tree moved to the destination (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup, { virtual: true });
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// The moved tree's .env kept sessions started at the old path in the store.
			await Bun.write(
				path.join(where.destination, ".env"),
				`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${store.dsnFile}\n`,
			);
			await fs.mkdir(where.source);

			expect(
				await refusalOutcome({ where, store, args: ["mv", "--virtual", where.source, where.destination] }),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses without writing a log when project settings beside an explicitly named store are malformed (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			await Bun.write(path.join(where.source, ".omp", "settings.json"), "{ this is not json\n");

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: sqlEnv(store),
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`refuses with the typed error when the profile's config.yml cannot be read and the environment names the store (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// A directory where the file should be: reading it fails with EISDIR.
			await fs.mkdir(path.join(where.agentDir, "config.yml"));

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: sqlEnv(store),
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`leaves the JIT dumps of exited processes in the source when it refuses (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			// A dump an exited process left: a move that passes its check may delete it, a refused one may not.
			await Bun.write(path.join(where.source, "jit-0-999999999.dump"), "a dump of an exited process");

			expect(
				await refusalOutcome({
					where,
					store,
					args: ["mv", where.source, where.destination],
					env: { ...sqlEnv(store), BUN_JSC_useJITDump: "1", BUN_JSC_jitDumpDirectory: where.source },
					// The runtime's own dump of the refusing process.
					ignore: pid => new RegExp(`^jit-\\d+-${pid}\\.dump$`),
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);

		test(`names the store without the user, password or query of its connection string (${row.adapter})`, async () => {
			await using cleanup = new AsyncDisposableStack();
			const where = await project(cleanup);
			const store = await sqlStore(row.adapter, row.url, where, cleanup);
			const secrets = ["omp-user-secret", "omp-password-secret", "omp-query-secret"];
			let named: Store;
			if (row.adapter === "sqlite") {
				const file = path.join(where.root, "store", "sessions.db");
				await Bun.write(store.dsnFile, `sqlite://${file}?mode=rwc&token=omp-query-secret\n`);
				named = { ...store, label: file, secrets: ["omp-query-secret"] };
			} else {
				const real = new URL((await Bun.file(store.dsnFile).text()).trim());
				const scheme = real.protocol.slice(0, -1);
				await Bun.write(
					store.dsnFile,
					`${scheme}://omp-user-secret:omp-password-secret@${real.host}${real.pathname}?application_name=omp-query-secret\n`,
				);
				named = { ...store, label: `${scheme}://${real.host}${real.pathname}`, secrets };
			}

			expect(
				await refusalOutcome({
					where,
					store: named,
					args: ["mv", where.source, where.destination],
					env: sqlEnv(store),
				}),
			).toEqual(refusedUnchanged());
		}, 60_000);
	}

	it("names a SQLite store whose connection string holds no file by its connection-string file, not the string", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const store = await sqlStore("sqlite", undefined, where, cleanup);
		// Bun opens this string as an in-memory database: the string names no file, and its query is a secret.
		const dsnFile = path.join(where.root, "store", "memory.dsn");
		await Bun.write(dsnFile, "sqlite://?token=omp-query-secret\n");

		expect(
			await refusalOutcome({
				where,
				store: { ...store, label: `the connection string in ${dsnFile}`, secrets: ["omp-query-secret"] },
				args: ["mv", where.source, where.destination],
				env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			}),
		).toEqual(refusedUnchanged());
	}, 60_000);

	it("moves a file-storage source when the directory the move runs in has a .env that selects a store", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		// A launch in the source would not read this file, so it says nothing of the source's sessions.
		const elsewhere = path.join(where.root, "elsewhere");
		await Bun.write(
			path.join(elsewhere, ".env"),
			`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${path.join(where.root, "none.dsn")}\n`,
		);

		const mv = await omp(["mv", where.source, where.destination], where.env, elsewhere);

		expect({
			move: mv.code === 0 ? "moved" : `failed (${mv.code}): ${mv.stderr.trim().slice(-400)}`,
			projectAtTheNewPath: await Bun.file(path.join(where.destination, "keep.txt")).exists(),
		}).toEqual({ move: "moved", projectAtTheNewPath: true });
	}, 60_000);

	it("moves a file-storage source when NODE_ENV is test and only the source's .env.local selects a store", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		// Bun's test mode does not read .env.local, so a launch in the source keeps its sessions in files.
		await Bun.write(
			path.join(where.source, ".env.local"),
			`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${path.join(where.root, "none.dsn")}\n`,
		);

		const mv = await omp(["mv", where.source, where.destination], { ...where.env, NODE_ENV: "test" }, where.root);

		expect({
			move: mv.code === 0 ? "moved" : `failed (${mv.code}): ${mv.stderr.trim().slice(-400)}`,
			projectAtTheNewPath: await Bun.file(path.join(where.destination, "keep.txt")).exists(),
		}).toEqual({ move: "moved", projectAtTheNewPath: true });
	}, 60_000);

	it("moves a file-storage source when BUN_ENV is test and only the source's .env.local selects a store", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		// BUN_ENV=test puts Bun in test mode whatever NODE_ENV says, and test mode does not read .env.local.
		await Bun.write(
			path.join(where.source, ".env.local"),
			`OMP_SESSION_STORAGE=sql\nOMP_SESSION_SQL_DSN_FILE=${path.join(where.root, "none.dsn")}\n`,
		);

		const mv = await omp(
			["mv", where.source, where.destination],
			{ ...where.env, BUN_ENV: "test", NODE_ENV: "development" },
			where.root,
		);

		expect({
			move: mv.code === 0 ? "moved" : `failed (${mv.code}): ${mv.stderr.trim().slice(-400)}`,
			projectAtTheNewPath: await Bun.file(path.join(where.destination, "keep.txt")).exists(),
		}).toEqual({ move: "moved", projectAtTheNewPath: true });
	}, 60_000);

	it("refuses with a short typed error, writing no log, when the profile's config.yml cannot be parsed", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const config = path.join(where.agentDir, "config.yml");
		await Bun.write(config, "session: [storage: sql\n");
		const before = await snapshot(where, undefined);

		const mv = await omp(["mv", where.source, where.destination], where.env, where.root);
		const after = await snapshot(where, undefined);
		const inProcess = await withEnv(where.env, () => moveProject(where.source, where.destination)).then(
			() => "moved",
			(error: unknown) => (error instanceof SessionStorageConfigError ? "SessionStorageConfigError" : String(error)),
		);

		expect({
			exit: mv.code === 0 ? "success" : "nonzero",
			stderr: mv.stderr.trim(),
			inProcess,
			project: changed(before.project, after.project),
			destination: changed(before.destination, after.destination),
			profile: changed(before.profile, after.profile),
			configRootAndLogs: after.configRoot,
		}).toEqual({
			exit: "nonzero",
			stderr: `error: ${UNDECIDED}: ${config} is not valid YAML. Nothing was moved.`,
			inProcess: "SessionStorageConfigError",
			project: "unchanged",
			destination: "unchanged",
			profile: "unchanged",
			configRootAndLogs: "absent",
		});
	}, 60_000);

	it("moves when the environment selects file storage, whatever the settings files hold", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		await Bun.write(path.join(where.agentDir, "config.yml"), "session: [storage: sql\n");
		await Bun.write(path.join(where.source, ".omp", "config.yml"), "session:\n  storage: sql\n");

		const mv = await omp(
			["mv", where.source, where.destination],
			{ ...where.env, OMP_SESSION_STORAGE: "file" },
			where.root,
		);

		expect({
			move: mv.code === 0 ? "moved" : `failed (${mv.code}): ${mv.stderr.trim().slice(-400)}`,
			projectAtTheNewPath: await Bun.file(path.join(where.destination, "keep.txt")).exists(),
		}).toEqual({ move: "moved", projectAtTheNewPath: true });
	}, 60_000);

	it("refuses when a relative PI_CONFIG_FILES entry selects the store only for a directory under the source", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const store = await sqlStore("sqlite", undefined, where, cleanup);
		// Each launch reads `../storage.yml` from its own directory: only a launch in `sub/deeper` reads the store's.
		await Bun.write(path.join(where.root, "storage.yml"), "session:\n  storage: file\n");
		await Bun.write(path.join(where.source, "storage.yml"), "session:\n  storage: file\n");
		await Bun.write(path.join(where.source, "sub", "storage.yml"), sqlSettingsYaml(store));
		const deeper = path.join(where.source, "sub", "deeper");
		await fs.mkdir(deeper);

		const outcome = await withEnv({ ...where.env, PI_CONFIG_FILES: "../storage.yml" }, () =>
			moveProject(where.source, where.destination),
		).then(
			() => "moved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		expect({
			refusal: outcome.includes(REFUSAL) ? "the refusal" : outcome,
			names: outcome.includes(`sessions started in ${deeper} are kept in SQLite (${store.label})`),
			sourceStays: await Bun.file(path.join(where.source, "keep.txt")).exists(),
			destination: await tree(where.destination),
		}).toEqual({ refusal: "the refusal", names: true, sourceStays: true, destination: "absent" });
	}, 60_000);

	it("refuses when the source holds more directories than the storage check walks", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const wide = path.join(where.source, "wide");
		await fs.mkdir(wide);
		for (let start = 0; start <= WALK_LIMIT; start += 1000) {
			const end = Math.min(start + 1000, WALK_LIMIT + 1);
			await Promise.all(Array.from({ length: end - start }, (_, i) => fs.mkdir(path.join(wide, `d${start + i}`))));
		}

		const tooMany = `cannot check ${where.source} for project settings in its subdirectories: it holds more than ${WALK_LIMIT} directories`;
		const outcome = await withEnv(where.env, () => moveProject(where.source, where.destination)).then(
			() => "moved",
			(error: unknown) =>
				error instanceof SessionStorageConfigError && error.message.startsWith(tooMany)
					? "refused: too many directories to check"
					: String(error),
		);

		expect({
			outcome,
			sourceStays: await Bun.file(path.join(where.source, "keep.txt")).exists(),
			destination: await tree(where.destination),
		}).toEqual({
			outcome: "refused: too many directories to check",
			sourceStays: true,
			destination: "absent",
		});
	}, 120_000);

	it("still moves a profile that keeps sessions in files, and its session follows", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const oldBucket = sessionDirForCwd(where.source, getSessionsDir());
		const newBucket = sessionDirForCwd(where.destination, getSessionsDir());
		const manager = SessionManager.create(where.source, oldBucket, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		manager.appendMessage(userTurn("before the move"));
		manager.appendMessage(assistant("a reply"));
		await manager.flush();
		const id = manager.getSessionId();
		const file = manager.getSessionFile();
		await manager.close();
		if (!file) throw new Error("the session has no file");

		const mv = await omp(["mv", where.source, where.destination], where.env, where.root);
		const moved = path.join(newBucket, path.basename(file));
		const header = sessionHeaderFromPrefix(await Bun.file(moved).bytes())?.header;

		expect({
			move: mv.code === 0 ? "moved" : `failed (${mv.code}): ${mv.stderr.trim().slice(-400)}`,
			projectAtTheNewPath: await Bun.file(path.join(where.destination, "keep.txt")).exists(),
			oldBucket: (await fs.stat(oldBucket).catch(() => undefined)) ? "still there" : "gone",
			session: header ? { id: header.id, cwd: header.cwd } : "not at the new project's key",
		}).toEqual({
			move: "moved",
			projectAtTheNewPath: true,
			oldBucket: "gone",
			session: { id, cwd: where.destination },
		});
	}, 60_000);
});

describe("the checks the refusal rows rely on", () => {
	it("a move of a file-storage project calls the move broker the refusal rows watch", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const broker = spyOn(ProjectMoveBroker, "begin");
		cleanup.defer(() => broker.mockRestore());

		await withEnv({ ...where.env, OMP_SESSION_STORAGE: "file" }, () => moveProject(where.source, where.destination));

		expect(broker.mock.calls.length).toBeGreaterThan(0);
	}, 60_000);

	it("a log the CLI's logger writes lands under the configuration root the refusal rows watch", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				'import { logger } from "@oh-my-pi/pi-utils"; logger.warn("a warning the log check must see"); logger.flush();',
			],
			{ cwd: PACKAGE_DIR, env: childEnv(where.env), stdout: "pipe", stderr: "pipe", timeout: 45_000 },
		);
		expect(await child.exited).toBe(0);

		const root = await tree(where.configRoot);
		const logs = root === "absent" ? [] : Object.keys(root).filter(name => /(^|\/)logs\/omp\.[^/]+\.log$/.test(name));
		const text = logs.length ? await Bun.file(path.join(where.configRoot, logs[0])).text() : "";
		expect({ logs: logs.length, holdsTheWarning: text.includes("a warning the log check must see") }).toEqual({
			logs: 1,
			holdsTheWarning: true,
		});
	}, 60_000);

	it("the typed-error check rejects a plain Error that carries the same name", () => {
		const impostor = Object.assign(new Error(REFUSAL), { name: "SqlSessionMoveUnsupportedError" });
		const real = new projectMove.SqlSessionMoveUnsupportedError("/project", { kind: "SQLite", label: "/store.db" });
		expect({
			impostor: isTypedRefusal(impostor),
			real: isTypedRefusal(real),
			sameName: impostor.name === real.name,
		}).toEqual({ impostor: false, real: true, sameName: true });
	});

	it("a tree snapshot tells a missing path from an empty directory", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const empty = path.join(where.root, "empty");
		await fs.mkdir(empty);
		expect({ missing: await tree(path.join(where.root, "missing")), empty: await tree(empty) }).toEqual({
			missing: "absent",
			empty: {},
		});
	});

	it("a tree snapshot fails on a read error other than a missing path", async () => {
		await using cleanup = new AsyncDisposableStack();
		const where = await project(cleanup);
		const file = path.join(where.source, "keep.txt");
		const error = await tree(path.join(file, "below")).then(
			() => "no error",
			(thrown: unknown) => (thrown as NodeJS.ErrnoException).code,
		);
		expect(error).toBe("ENOTDIR");
	});
});
