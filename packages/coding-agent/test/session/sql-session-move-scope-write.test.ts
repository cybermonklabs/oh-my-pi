/**
 * The host scope a store writes into `move_scope`, as project moves of SQL sessions read it:
 *
 * - W1: a store that takes part in moves gives every session row it creates this host's scope, the one its scope file
 *   holds: an append that creates the session, a whole write, a streamed whole write and an atomic streamed write (a
 *   staged swap). A second spelling of the same sessions directory shares the scope and joins the file's spellings. A
 *   store that claims nothing leaves the column NULL.
 * - W2: a row keeps the scope it was made with, another host's included, through an append, a whole write, a title, a
 *   truncate and a rename by a store of this host.
 * - W3: a row under a session's directory takes the session row's scope, NULL included; with no session row, the
 *   store's own.
 * - W4: a store on a table without the column reads and makes no per-host file; a store whose host-state directory
 *   cannot hold the file opens, writes NULL and warns once; each through `create` and through `createOnFirstUse`,
 *   where a migrated store decides at its first use. Through the resolver (SQLite), the store, not the resolver,
 *   makes the file, and only on a migrated table.
 *
 * Each case reads the rows' scopes and the scope file on the fixture's own connection and disk.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { __saveDirsForTests, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { openTestSqlClient } from "../helpers/sql-session-storage";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const TIMEOUT = 60_000;

/** The scope file's name in a host-state directory. */
const SCOPE_FILE = ".move-scope.json";

/** Another host's scope, as a row of a shared store carries it. */
const OTHER_HOST = "b".repeat(32);

let serial = 0;
/** A session id of its own for each session. */
function nextId(): string {
	serial += 1;
	return `01a1f700-7000-7000-8000-${serial.toString(16).padStart(12, "0")}`;
}

/** A session file of `db`'s directory, with the stem `<stamp>_<id>`. */
function sessionFile(db: LeaseDb, id = nextId()): string {
	return path.join(db.dir.path(), "sessions", "-mvscope-", `2027-01-02T00-00-00-000Z_${id}.jsonl`);
}

/** A new sessions directory of `db`'s, made, as a process names it. */
function newProfile(db: LeaseDb): string {
	const dir = db.dir.join(`profile-${++serial}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** The scope of `file`'s row: its `move_scope`, `absent` with no row, `no column` when the table has none. */
async function scopeOf(db: LeaseDb, file: string): Promise<string | null> {
	try {
		const [row] = await db.sql(`SELECT move_scope FROM ${db.table} WHERE path = @1`, [file]);
		if (!row) return "absent";
		return row.move_scope === null || row.move_scope === undefined ? null : String(row.move_scope);
	} catch (error) {
		if (/move_scope/.test(String(error))) return "no column";
		throw error;
	}
}

/** The scope file of the host-state directory `dir` as JSON, or `none` when there is none. */
function scopeFile(dir: string): Record<string, unknown> | "none" {
	const file = path.join(dir, SCOPE_FILE);
	if (!fs.existsSync(file)) return "none";
	return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** The scope the scope file in `dir` holds, or `none`. */
function fileScope(dir: string): string {
	const file = scopeFile(dir);
	return file === "none" ? "none" : String(file.scope);
}

/** The scope file in `dir` as its bytes, unparsed, or `none`. */
function scopeText(dir: string): string {
	const file = path.join(dir, SCOPE_FILE);
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "none";
}

/** Make `db`'s session table a table without `move_scope`, as a build before the column left it. */
async function unmigrated(db: LeaseDb): Promise<void> {
	const maker = await db.open({ claims: false });
	await maker.drain();
	await db.sql(`ALTER TABLE ${db.table} DROP COLUMN move_scope`);
}

/** An appended line of a session. */
function lineOf(n: number): string {
	return `${JSON.stringify({ type: "custom", customType: "mvscope", id: `l${n}`, data: { n } })}\n`;
}

/** Create `file` by appending its header and a line through a writer. */
async function appendCreate(storage: SqlSessionStorage, file: string, id: string): Promise<void> {
	const writer = storage.openWriter(file);
	await writer.append(transcript(id, "appended"));
	await writer.flush();
	await writer.close();
}

/** The warnings a spy of `logger.warn` recorded that name the move scope file. */
function scopeWarnings(warn: { mock: { calls: unknown[][] } }): number {
	return warn.mock.calls.filter(([message]) => /move scope file/.test(String(message))).length;
}

/** A host-state directory this process cannot make the scope file in, and the setting that names it. */
function unwritableHostState(db: LeaseDb): { profile: string; hostState: string; override?: string } {
	const profile = newProfile(db);
	if (process.getuid?.() === 0) {
		// Modes do not stop root: a path under a regular file cannot be a directory for anyone.
		const blocker = db.dir.join(`blocker-${++serial}`);
		fs.writeFileSync(blocker, "");
		const hostState = path.join(blocker, "state");
		return { profile, hostState, override: hostState };
	}
	fs.chmodSync(profile, 0o555);
	return { profile, hostState: profile };
}

let savedOverride: string | undefined;
beforeEach(() => {
	savedOverride = process.env.OMP_TEST_HOST_STATE_DIR;
	delete process.env.OMP_TEST_HOST_STATE_DIR;
});
afterEach(() => {
	if (savedOverride === undefined) delete process.env.OMP_TEST_HOST_STATE_DIR;
	else process.env.OMP_TEST_HOST_STATE_DIR = savedOverride;
});

for (const backend of LEASE_BACKENDS) {
	const { adapter } = backend;
	describe.skipIf(!backend.url)(`move_scope on write (${adapter})`, () => {
		it(
			`W1 rows a store of this host creates carry its scope; a store that claims nothing leaves NULL (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const profile = newProfile(db);
				const storage = await db.open({ profile });
				const bypass = await db.open({ claims: false, profile });
				const ways = async (store: SqlSessionStorage): Promise<Record<string, string | null>> => {
					const files = { append: nextId(), full: nextId(), stream: nextId(), swap: nextId() };
					const paths = Object.fromEntries(
						Object.entries(files).map(([way, id]) => [way, sessionFile(db, id)]),
					) as Record<keyof typeof files, string>;
					await appendCreate(store, paths.append, files.append);
					await store.writeText(paths.full, transcript(files.full, "whole"));
					store.writeLinesSync(paths.stream, transcript(files.stream, "streamed").trimEnd().split("\n"));
					await store.drain();
					await store.writeLinesAtomic(paths.swap, transcript(files.swap, "staged").trimEnd().split("\n"), {
						expectedSize: null,
					});
					await store.drain();
					const scopes: Record<string, string | null> = {};
					for (const [way, file] of Object.entries(paths)) scopes[way] = await scopeOf(db, file);
					return scopes;
				};
				const own = await ways(storage);
				const none = await ways(bypass);
				// A second spelling of the same directory: the same scope, and the spelling joins the file.
				const spelling = db.dir.join(`spelling-${++serial}`);
				fs.symlinkSync(profile, spelling);
				const second = await db.open({ profile: spelling });
				const secondFile = sessionFile(db);
				await second.writeText(secondFile, transcript(nextId(), "second spelling"));
				await second.drain();
				const scope = fileScope(profile);
				const file = scopeFile(profile);
				expect({
					own,
					none,
					second: await scopeOf(db, secondFile),
					enabled: { own: storage.moveScope, bypass: bypass.moveScope ?? null, second: second.moveScope },
					file: file === "none" ? "none" : { host: file.host, spellings: file.spellings },
					mode: fs.existsSync(path.join(profile, SCOPE_FILE))
						? fs.statSync(path.join(profile, SCOPE_FILE)).mode & 0o777
						: "none",
				}).toEqual({
					own: { append: scope, full: scope, stream: scope, swap: scope },
					none: { append: null, full: null, stream: null, swap: null },
					second: scope,
					enabled: { own: scope, bypass: null, second: scope },
					file: { host: os.hostname(), spellings: [profile, spelling] },
					mode: 0o600,
				});
				expect(scope).toMatch(/^[0-9a-f]{32}$/);
			},
			TIMEOUT,
		);

		it(
			`W2 a row keeps another host's scope through an append, a whole write, a title, a truncate and a rename (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const profile = newProfile(db);
				const storage = await db.open({ profile });
				const id = nextId();
				const file = sessionFile(db, id);
				await storage.writeText(file, transcript(id, "made here"));
				await storage.drain();
				// The row as another host's store made it.
				await db.sql(`UPDATE ${db.table} SET move_scope = @1 WHERE path = @2`, [OTHER_HOST, file]);
				const kept: Record<string, string | null> = {};
				const writer = storage.openWriter(file);
				await writer.append(lineOf(1));
				await writer.flush();
				await writer.close();
				kept.append = await scopeOf(db, file);
				await storage.writeTextAtomic(file, transcript(id, "rewritten"), {
					expectedSize: storage.statSync(file).size,
				});
				await storage.drain();
				kept.full = await scopeOf(db, file);
				await storage.updateSessionTitle(file, {
					title: "a title",
					source: "user",
					updatedAt: "2027-01-02T00:00:00.000Z",
				});
				await storage.drain();
				kept.title = await scopeOf(db, file);
				const truncating = storage.openWriter(file, { flags: "w" });
				await truncating.append(transcript(id, "truncated"));
				await truncating.flush();
				await truncating.close();
				kept.truncate = await scopeOf(db, file);
				const renamed = sessionFile(db, id).replace(".jsonl", "-renamed.jsonl");
				await storage.rename(file, renamed);
				await storage.drain();
				kept.rename = await scopeOf(db, renamed);
				// The control: a row this store creates gets its own scope, so the reads above could see a change.
				const fresh = sessionFile(db);
				await storage.writeText(fresh, transcript(nextId(), "fresh"));
				await storage.drain();
				expect({ kept, fresh: await scopeOf(db, fresh) }).toEqual({
					kept: {
						append: OTHER_HOST,
						full: OTHER_HOST,
						title: OTHER_HOST,
						truncate: OTHER_HOST,
						rename: OTHER_HOST,
					},
					fresh: fileScope(profile),
				});
			},
			TIMEOUT,
		);

		it(
			`W3 a row under a session's directory takes the session row's scope, NULL included; with no session row, its store's (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, backend.url ?? "");
				const profile = newProfile(db);
				const storage = await db.open({ profile });
				const bypass = await db.open({ claims: false, profile });
				const under = (file: string, name: string): string => path.join(file.slice(0, -".jsonl".length), name);
				// A session of another host's, one with no scope, and a directory with no session row.
				const other = sessionFile(db);
				await storage.writeText(other, transcript(nextId(), "other host"));
				await storage.drain();
				await db.sql(`UPDATE ${db.table} SET move_scope = @1 WHERE path = @2`, [OTHER_HOST, other]);
				const unscoped = sessionFile(db);
				await bypass.writeText(unscoped, transcript(nextId(), "no scope"));
				await bypass.drain();
				const orphan = sessionFile(db);
				const sidecars = {
					other: under(other, "subagent.jsonl"),
					otherDeep: under(other, path.join("nested", "2027-01-02T00-00-09-000Z_x.jsonl")),
					unscoped: under(unscoped, "subagent.jsonl"),
					orphan: under(orphan, "subagent.jsonl"),
				};
				for (const file of Object.values(sidecars)) await storage.writeText(file, "sidecar\n");
				const appended = under(other, "appended.jsonl");
				const writer = storage.openWriter(appended);
				await writer.append(lineOf(1));
				await writer.flush();
				await writer.close();
				await storage.drain();
				const scopes: Record<string, string | null> = { appended: await scopeOf(db, appended) };
				for (const [name, file] of Object.entries(sidecars)) scopes[name] = await scopeOf(db, file);
				const own = fileScope(profile);
				expect(scopes).toEqual({
					appended: OTHER_HOST,
					other: OTHER_HOST,
					otherDeep: OTHER_HOST,
					unscoped: null,
					orphan: own,
				});
				expect(own).toMatch(/^[0-9a-f]{32}$/);
			},
			TIMEOUT,
		);

		for (const deferred of [false, true]) {
			const open = deferred ? "createOnFirstUse" : "create";
			it(
				`W4 through ${open}: a store on a table without move_scope reads and makes no scope file; one that cannot make it opens, writes NULL and warns once${deferred ? "; a migrated store decides at its first use" : ""} (${adapter})`,
				async () => {
					await using db = await openLeaseDb(adapter, backend.url ?? "");
					const warn = spyOn(logger, "warn");
					try {
						// A migrated store whose host-state directory cannot hold the scope file.
						const blocked = unwritableHostState(db);
						if (blocked.override) process.env.OMP_TEST_HOST_STATE_DIR = blocked.override;
						const held = await db.open({ profile: blocked.profile, deferred });
						const heldFile = sessionFile(db);
						if (deferred) await held.refresh();
						await held.writeText(heldFile, transcript(nextId(), "no scope file"));
						await held.drain();
						delete process.env.OMP_TEST_HOST_STATE_DIR;
						const cannot = {
							enabled: held.moveScope ?? null,
							scope: await scopeOf(db, heldFile),
							warnings: scopeWarnings(warn),
						};

						// A migrated store that opens at its first use (or at once): the first row carries the scope.
						const profile = newProfile(db);
						const migrated = await db.open({ profile, deferred });
						const beforeUse = fileScope(profile);
						const migratedFile = sessionFile(db);
						if (deferred) await migrated.refresh();
						await migrated.writeText(migratedFile, transcript(nextId(), "first row"));
						await migrated.drain();
						const enabled = {
							beforeUse: deferred ? beforeUse : "none",
							scope: (await scopeOf(db, migratedFile)) === fileScope(profile),
							file: fileScope(profile) !== "none",
						};

						// A table without the column: no scope file is made, and a file there is never read (a read of
						// this one would fail to parse and warn).
						await unmigrated(db);
						const bare = newProfile(db);
						const garbled = newProfile(db);
						fs.writeFileSync(path.join(garbled, SCOPE_FILE), "not json");
						const warningsBefore = scopeWarnings(warn);
						const results: Record<string, unknown> = {};
						for (const [name, dir] of Object.entries({ bare, garbled })) {
							const store = await db.open({ profile: dir, createTable: false, deferred });
							const atConstruction = scopeText(dir);
							const file = sessionFile(db);
							if (deferred) await store.refresh();
							await store.writeText(file, transcript(nextId(), "unmigrated"));
							await store.drain();
							results[name] = {
								atConstruction,
								file: scopeText(dir),
								written: (await db.row(file)) !== undefined,
								enabled: store.moveScope ?? null,
							};
						}
						expect({
							cannot,
							enabled,
							unmigrated: results,
							unmigratedWarnings: scopeWarnings(warn) - warningsBefore,
						}).toEqual({
							cannot: { enabled: null, scope: null, warnings: 1 },
							enabled: { beforeUse: "none", scope: true, file: true },
							unmigrated: {
								bare: { atConstruction: "none", file: "none", written: true, enabled: null },
								garbled: { atConstruction: "not json", file: "not json", written: true, enabled: null },
							},
							unmigratedWarnings: 0,
						});
					} finally {
						warn.mockRestore();
					}
				},
				TIMEOUT,
			);
		}

		it.skipIf(adapter !== "sqlite")(
			`W4 through the resolver the store, not the resolver, makes the scope file, and only on a migrated table (${adapter})`,
			async () => {
				using dir = TempDir.createSync("@omp-mvscope-resolver-");
				const restoreDirs = __saveDirsForTests();
				try {
					const observed: Record<string, unknown> = {};
					for (const table of ["unmigrated", "migrated"] as const) {
						const agentDir = dir.join(`agent-${table}`);
						setAgentDir(agentDir);
						const sessions = path.join(agentDir, "sessions");
						fs.mkdirSync(sessions, { recursive: true });
						const databasePath = dir.join(`${table}.db`);
						const dsnFile = dir.join(`${table}.dsn`);
						fs.writeFileSync(dsnFile, `sqlite://${databasePath}\n`);
						if (table === "unmigrated") {
							// The tables as a build before the column made them.
							const client = openTestSqlClient(`sqlite://${databasePath}`);
							try {
								await SqlSessionStorage.create({ client });
								await client.unsafe("ALTER TABLE omp_session_files DROP COLUMN move_scope");
							} finally {
								await client.end();
							}
						}
						const storage = await resolveSessionStorage({
							settings: Settings.isolated(),
							env: {
								OMP_SESSION_STORAGE: "sql",
								OMP_SESSION_SQL_DSN_FILE: dsnFile,
								...(table === "unmigrated" ? { OMP_SESSION_SQL_CREATE_TABLE: "0" } : {}),
							},
							openOnFirstUse: true,
						});
						const atResolve = fileScope(sessions);
						const file = path.join(sessions, "-p-", `2027-01-02T00-00-00-000Z_${nextId()}.jsonl`);
						await storage.writeText(file, transcript(nextId(), table));
						await storage.drain();
						const reader = openTestSqlClient(`sqlite://${databasePath}`);
						let scope: unknown;
						try {
							const [row] = (await reader.unsafe(
								table === "migrated"
									? "SELECT move_scope FROM omp_session_files WHERE path = ?"
									: "SELECT 'no column' AS move_scope FROM omp_session_files WHERE path = ?",
								[file],
							)) as Array<{ move_scope: string | null }>;
							scope = row?.move_scope ?? null;
						} finally {
							await reader.end();
						}
						observed[table] = {
							atResolve,
							afterWrite: fileScope(sessions),
							rowCarriesIt: scope !== null && scope === fileScope(sessions),
						};
						await (storage as SqlSessionStorage).releaseHeldClaims?.();
					}
					const migrated = observed.migrated as { afterWrite: string };
					expect(observed).toEqual({
						unmigrated: { atResolve: "none", afterWrite: "none", rowCarriesIt: false },
						migrated: { atResolve: "none", afterWrite: migrated.afterWrite, rowCarriesIt: true },
					});
					expect(migrated.afterWrite).toMatch(/^[0-9a-f]{32}$/);
				} finally {
					restoreDirs();
				}
			},
			TIMEOUT,
		);
	});
}
