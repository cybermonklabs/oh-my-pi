/**
 * `omp mv` of a project whose sessions a SQL store keeps. The move rewrites session files and this machine's indexes,
 * not the rows of a store, so a SQL-stored session would stay at the old project's key while the directory and its
 * history moved on. The move must refuse before it changes anything: no file, no local index and no row changes.
 * A profile that keeps its sessions in files still moves, and its session goes with it.
 *
 * SQLite runs always; PostgreSQL and MySQL (the MySQL rows run against MariaDB when that URL names a MariaDB server)
 * run when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a server, each in a database of its own.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { moveProject } from "@oh-my-pi/pi-coding-agent/session/project-move";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
const TABLE = "omp_session_files";
const REFUSAL = "SQL-stored sessions cannot be moved in this build";

/** A project, the profile that keeps its history, and the paths a move would change. */
interface Project {
	root: string;
	agentDir: string;
	source: string;
	destination: string;
	/** The environment every `omp` of this profile runs with: no daemon. */
	env: Record<string, string>;
}

async function project(cleanup: AsyncDisposableStack): Promise<Project> {
	const temp = TempDir.createSync("@omp-mv-sql-");
	cleanup.defer(() => temp.remove());
	const root = await fs.realpath(temp.path());
	const agentDir = path.join(root, "agent");
	const source = path.join(root, "before");
	await Bun.write(path.join(source, "keep.txt"), "workspace data");
	await fs.mkdir(agentDir, { recursive: true });
	cleanup.defer(__saveDirsForTests());
	setAgentDir(agentDir);
	return {
		root,
		agentDir,
		source,
		destination: path.join(root, "after"),
		env: { PI_CODING_AGENT_DIR: agentDir, OMP_DAEMON_DIR: path.join(root, "no-daemon"), OMP_DAEMON_TCP: "" },
	};
}

/** The store a profile's settings name: its DSN file, a client on it, and how it must be named in a refusal. */
interface Store {
	adapter: SqlSessionStorageAdapter;
	dsnFile: string;
	sql: SQL;
	kind: string;
	label: string;
	/** The password the connection string carries, which no message may show. */
	password: string;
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
		return { adapter, dsnFile, sql, kind: "SQLite", label: file, password: "" };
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
		password: decodeURIComponent(parsed.password),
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

/** This machine's prompt history and transcript index, each with a row for the project's session. */
function writeIndexes(where: Project, sessionFile: string): void {
	{
		using db = new Database(getHistoryDbPath(where.agentDir));
		db.run("CREATE TABLE history(prompt TEXT, cwd TEXT)");
		db.run("INSERT INTO history VALUES (?, ?)", ["a prompt in the project", where.source]);
	}
	{
		using db = new Database(getTranscriptIndexDbPath(where.agentDir));
		db.run("CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT UNIQUE, cwd TEXT, indexed INTEGER)");
		db.run("INSERT INTO files VALUES (1, ?, ?, 0)", [sessionFile, where.source]);
	}
}

/** Every file and directory under `dir`, a file by the hash of its bytes; `{}` when `dir` is absent. */
async function tree(dir: string): Promise<Record<string, string>> {
	const found: Record<string, string> = {};
	const walk = async (at: string): Promise<void> => {
		const entries = await fs.readdir(at, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const full = path.join(at, entry.name);
			const name = path.relative(dir, full);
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
	await walk(dir);
	return found;
}

/** What a move may change: the project's tree, the destination, the profile (sessions and indexes) and the rows. */
async function snapshot(where: Project, store: Store | undefined) {
	return {
		project: await tree(where.source),
		destination: await tree(where.destination),
		profile: await tree(where.agentDir),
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

/** Where the store keeps session `id` after the move: under which project's key, and the directory its header names. */
async function sessionPlace(store: Store, where: Project, id: string): Promise<string> {
	const oldBucket = sessionDirForCwd(where.source, getSessionsDir(where.agentDir));
	const newBucket = sessionDirForCwd(where.destination, getSessionsDir(where.agentDir));
	const places = (await readStoredSessions(store.sql, TABLE, store.adapter))
		.map(({ path: key, content }) => ({ key, header: sessionHeaderFromPrefix(Buffer.from(content))?.header }))
		.filter(({ header }) => header?.id === id)
		.map(({ key, header }) => {
			const bucket =
				path.dirname(key) === oldBucket
					? "the old project's key"
					: path.dirname(key) === newBucket
						? "the new project's key"
						: key;
			const cwd =
				header?.cwd === where.source
					? "the old directory"
					: header?.cwd === where.destination
						? "the new directory"
						: String(header?.cwd);
			return `at ${bucket}, header cwd ${cwd}`;
		});
	return places.length ? places.join("; ") : "gone";
}

function changed(before: unknown, after: unknown): string {
	return Bun.deepEquals(before, after) ? "unchanged" : "changed";
}

/** What a refusal's text says: that SQL-stored sessions cannot move, which store it names, and any password. */
function refusalText(message: string, store: Store) {
	return {
		saysSqlSessionsCannotMove: message.includes(REFUSAL),
		namesTheStore: message.includes(`${store.kind} (${store.label})`),
		showsThePassword: store.password !== "" && message.includes(store.password),
	};
}

async function omp(args: string[], env: Record<string, string>, cwd: string) {
	const child = Bun.spawn([process.execPath, CLI, ...args], {
		cwd,
		env: { ...process.env, NO_COLOR: "1", PI_NO_TITLE: "1", ...env },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45_000,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}

const rows = LEASE_BACKENDS.map(({ adapter, url }) => ({ adapter, url, runs: adapter === "sqlite" || !!url }));

describe("omp mv of a project whose sessions a SQL store keeps", () => {
	for (const row of rows) {
		(row.runs ? it : it.skip)(
			`refuses with a typed error before it changes a file, an index or a row, for a closed session (${row.adapter})`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				const where = await project(cleanup);
				const store = await sqlStore(row.adapter, row.url, where, cleanup);
				// The profile's own settings name the store, as a hand-edited config.yml does.
				await Bun.write(
					path.join(where.agentDir, "config.yml"),
					["session:", "  storage: sql", "  sql:", `    dsnFile: ${store.dsnFile}`, ""].join("\n"),
				);
				const id = crypto.randomUUID();
				const file = path.join(
					sessionDirForCwd(where.source, getSessionsDir()),
					`2026-11-17T00-00-00-000Z_${id}.jsonl`,
				);
				{
					await using writing = new AsyncDisposableStack();
					const storage = await openStore(store, writing, false);
					await storage.writeText(file, transcript(id, "before the move", where.source));
				}
				writeIndexes(where, file);
				const before = await snapshot(where, store);

				const outcome = await withEnv(
					{ ...where.env, OMP_SESSION_STORAGE: undefined, OMP_SESSION_SQL_DSN_FILE: undefined },
					() => moveProject(where.source, where.destination),
				).then(
					moved => ({ moved }),
					(error: unknown) => ({
						refused: {
							error: error instanceof Error ? error.name : typeof error,
							...refusalText(error instanceof Error ? error.message : String(error), store),
						},
					}),
				);
				const after = await snapshot(where, store);

				expect({
					outcome,
					project: changed(before.project, after.project),
					destination: changed(before.destination, after.destination),
					profileFilesAndIndexes: changed(before.profile, after.profile),
					storeRows: changed(before.rows, after.rows),
					session: await sessionPlace(store, where, id),
				}).toEqual({
					outcome: {
						refused: {
							error: "SqlSessionMoveUnsupportedError",
							saysSqlSessionsCannotMove: true,
							namesTheStore: true,
							showsThePassword: false,
						},
					},
					project: "unchanged",
					destination: "unchanged",
					profileFilesAndIndexes: "unchanged",
					storeRows: "unchanged",
					session: "at the old project's key, header cwd the old directory",
				});
			},
			60_000,
		);

		(row.runs ? it : it.skip)(
			`exits nonzero before it changes anything, and a live session goes on at the old directory (${row.adapter})`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				const where = await project(cleanup);
				const store = await sqlStore(row.adapter, row.url, where, cleanup);
				const env = { ...where.env, OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: store.dsnFile };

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
				writeIndexes(where, file);
				const before = await snapshot(where, store);

				const mv = await omp(["mv", where.source, where.destination], env, where.root);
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
					storeRows: changed(before.rows, after.rows),
					session: await sessionPlace(store, where, id),
					laterTurn: stored?.includes("after the move") ? "recorded" : "not recorded",
				}).toEqual({
					exit: "nonzero",
					stderr: { saysSqlSessionsCannotMove: true, namesTheStore: true, showsThePassword: false },
					project: "unchanged",
					destination: "unchanged",
					profileFilesAndIndexes: "unchanged",
					storeRows: "unchanged",
					session: "at the old project's key, header cwd the old directory",
					laterTurn: "recorded",
				});
			},
			60_000,
		);
	}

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

		const mv = await omp(
			["mv", where.source, where.destination],
			{ ...where.env, OMP_SESSION_STORAGE: "file" },
			where.root,
		);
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
