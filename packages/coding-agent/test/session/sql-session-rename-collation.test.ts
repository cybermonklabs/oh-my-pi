/**
 * A rename on PostgreSQL whose two paths differ only in letter case, where an operator made the session table's
 * `path` column, and its parts table's, with a nondeterministic ICU collation that ignores letter case. That column
 * finds `current.jsonl` and `CURRENT.jsonl` one key, while the rename's statements take each path as spelled, and
 * the store makes its id table with the default collation. Such a rename, replacing or not, from the stored spelling
 * or to it, is refused with `SessionRenameCollationError` before it changes anything, in the tables or in the
 * store's view of them; so is one where only the parts table's collation finds the paths equal, and one by a store
 * login that may not name the collation. A rename that changes more than letter case still runs on those tables,
 * and on tables the store made, with the default collation, a case-only rename still runs and keeps everything. The
 * cases make their own database on the server that `OMP_TEST_SQL_POSTGRES_URL` names, and drop it after; they are
 * skipped when that login may not create a database or the server cannot make such a collation. The case of a login
 * without the privilege also needs `OMP_TEST_SQL_POSTGRES_ADMIN_URL`, as it makes a role. Last, without a server: a
 * rename compares its paths only in their turn, keeps its place ahead of a later write of its paths that waits for
 * its turn, and a refusal leaves the store's view, the backend and a writer of the source as they were.
 */
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { dropRoleOnDispose, openPostgresAdmin, POSTGRES_ADMIN_URL, skipsWithoutAdmin } from "../helpers/postgres-admin";
import { type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const SERVER_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "case-rename-kept";
const OTHER_ID = "case-rename-replaced";
/** The in-memory cases' session and the path they rename it to. */
const FILE = "/sessions/-project-/current.jsonl";
const MOVED = "/sessions/-project-/moved.jsonl";
const DATABASE = `omp_ndr_${process.pid}_${Date.now().toString(36)}`;
const COLLATION = "path_ci";
/** Nondeterministic too, but it tells letter case apart: under it `current.jsonl` and `CURRENT.jsonl` differ. */
const CASE_COLLATION = "path_cs";
/** The same collation again, quoted, in a schema of its own, with markers the store's statement templates read (`@`) in both names. */
const AT_COLLATION = `"nd@names"."Path@ci"`;

/** Why the cases cannot run on `SERVER_URL`'s server, or `undefined` when they can. */
async function skipReason(): Promise<string | undefined> {
	if (!SERVER_URL) return "OMP_TEST_SQL_POSTGRES_URL is not set";
	const admin = new SQL(SERVER_URL);
	try {
		const [role] = (await admin.unsafe(
			"SELECT rolcreatedb OR rolsuper AS can FROM pg_catalog.pg_roles WHERE rolname = current_user",
		)) as Array<{ can: boolean }>;
		if (!role?.can) return "the login may not create a database";
		// The store needs PostgreSQL 16 or later (docs/session.md); nondeterministic collations need ICU.
		const [version] = (await admin.unsafe("SELECT current_setting('server_version_num')::int AS num")) as Array<{
			num: number;
		}>;
		if ((version?.num ?? 0) < 160000) return "the store needs PostgreSQL 16 or later";
		const icu = await admin.unsafe("SELECT 1 FROM pg_catalog.pg_collation WHERE collprovider = 'i' LIMIT 1");
		if (icu.length === 0) return "the server has no ICU collations";
		return undefined;
	} finally {
		await admin.end();
	}
}

const SKIP = await skipReason();
if (SKIP) console.warn(`sql-session-rename-collation: skipped: ${SKIP}`);

/** The URL of {@link DATABASE} on `SERVER_URL`'s server. */
function databaseUrl(): string {
	const url = new URL(SERVER_URL ?? "");
	url.pathname = `/${DATABASE}`;
	return url.toString();
}

/** The URL of {@link DATABASE} for `OMP_TEST_SQL_POSTGRES_ADMIN_URL`'s login, a superuser of the same server. */
function adminDatabaseUrl(): string {
	const url = new URL(POSTGRES_ADMIN_URL ?? "");
	url.pathname = `/${DATABASE}`;
	return url.toString();
}

/**
 * Make the session and parts tables by hand, before the store starts, with `path` in a nondeterministic collation:
 * `collation` for both, or `partsCollation` for the parts table.
 */
async function makeCaseInsensitiveTables(
	db: LeaseDb,
	collation = COLLATION,
	partsCollation = collation,
): Promise<void> {
	await db.sql(
		`CREATE TABLE ${db.table} (path TEXT COLLATE ${collation} PRIMARY KEY, content TEXT NOT NULL, ` +
			"mtime_ms BIGINT NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT)",
	);
	await db.sql(
		`CREATE TABLE ${db.table}_parts (path TEXT COLLATE ${partsCollation} NOT NULL, start_offset BIGINT NOT NULL, ` +
			"content TEXT NOT NULL, PRIMARY KEY (path, start_offset))",
	);
}

interface Stored {
	sessions: Array<Record<string, unknown>>;
	parts: Array<Record<string, unknown>>;
	ids: Array<Record<string, unknown>>;
}

/** The session rows, parts and id rows the tables hold, each with the path as stored, in code-point order. */
async function stored(db: LeaseDb): Promise<Stored> {
	return {
		sessions: await db.sql(`SELECT path, content, byte_len FROM ${db.table} ORDER BY path COLLATE "C"`),
		parts: await db.sql(
			`SELECT path, start_offset, content FROM ${db.table}_parts ORDER BY path COLLATE "C", start_offset`,
		),
		ids: await db.sql(`SELECT path, session_id FROM ${db.table}_ids ORDER BY path COLLATE "C"`),
	};
}

/** `before`'s rows of `from` alone, each at `to`: what a rename of `from` to `to` leaves where `from` was all there was, or all that stays. */
function movedTo(before: Stored, from: string, to: string): Stored {
	const move = (rows: Array<Record<string, unknown>>) =>
		rows.filter(row => row.path === from).map(row => ({ ...row, path: to }));
	return { sessions: move(before.sessions), parts: move(before.parts), ids: move(before.ids) };
}

/** How a rename settled, as the cases compare it: `"renamed"`, or what it threw (name, errno code, and a refusal's fields). */
async function settled(rename: Promise<void>): Promise<unknown> {
	try {
		await rename;
		return "renamed";
	} catch (err) {
		if (!(err instanceof Error)) return { thrown: String(err) };
		const { code, src, dst, collation } = err as Error & Record<string, unknown>;
		return { name: err.name, code, src, dst, collation, message: err.message };
	}
}

/** The refusal of a rename of `src` to `dst` under `collation`, quoted and qualified, as {@link settled} gives it. */
function refused(src: string, dst: string, collation = `"public"."${COLLATION}"`): unknown {
	return {
		name: "SessionRenameCollationError",
		code: undefined,
		src,
		dst,
		collation,
		message: expect.stringContaining("nothing changed"),
	};
}

describe.skipIf(SKIP !== undefined)(
	`renaming a SQL session on PostgreSQL whose path column has a nondeterministic ICU collation${SKIP ? ` (skipped: ${SKIP})` : ""}`,
	() => {
		beforeAll(async () => {
			const admin = new SQL(SERVER_URL ?? "");
			try {
				await admin.unsafe(`CREATE DATABASE ${DATABASE} TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'`);
			} finally {
				await admin.end();
			}
			const db = new SQL(databaseUrl());
			try {
				// Case-insensitive: "a" and "A" compare equal.
				await db.unsafe(
					`CREATE COLLATION ${COLLATION} (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
				);
				// Nondeterministic, but case-sensitive: "a" and "A" differ.
				await db.unsafe(
					`CREATE COLLATION ${CASE_COLLATION} (provider = icu, locale = 'und-u-ks-level3', deterministic = false)`,
				);
				await db.unsafe(`CREATE SCHEMA "nd@names"`);
				await db.unsafe(
					`CREATE COLLATION ${AT_COLLATION} (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
				);
			} finally {
				await db.end();
			}
		});

		afterAll(async () => {
			const admin = new SQL(SERVER_URL ?? "");
			try {
				await admin.unsafe(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
			} finally {
				await admin.end();
			}
		});

		for (const form of ["renameNoReplace", "rename"] as const) {
			for (const from of ["stored", "other"] as const) {
				it(`refuses a ${form} that changes only the letter case of the path, from the ${from} spelling, and changes nothing`, async () => {
					// If this regresses, renaming a session to the same name in other letter case deletes its
					// transcript (renameNoReplace: the parts' delete for the destination takes the source's own
					// parts), or fails with ENOENT after deleting the source's row as the destination's (rename,
					// rolled back), or fails with ENOENT because the store's view holds only the stored spelling.
					await using db = await openLeaseDb("postgres", databaseUrl());
					await makeCaseInsensitiveTables(db);
					const root = path.join(db.dir.path(), "sessions", "-project-");
					const file = path.join(root, "current.jsonl");
					const upper = path.join(root, "CURRENT.jsonl");
					const [src, dst] = from === "stored" ? [file, upper] : [upper, file];
					const store = await db.open({ claims: false });
					await store.writeText(file, transcript(ID, "kept"));
					await store.drain();
					const before = await stored(db);
					// The session's bytes are in its parts, and it has its id row, so a lost row shows.
					expect(before.sessions.map(row => row.path)).toEqual([file]);
					expect(before.parts.length).toBeGreaterThan(0);
					expect(before.ids).toEqual([{ path: file, session_id: ID }]);
					expect([store.existsConfirmedSync(file), store.existsSync(upper)]).toEqual([true, false]);

					const outcome = await settled(
						form === "rename" ? store.rename(src, dst) : store.renameNoReplace(src, dst),
					);
					await store.drain();

					expect({ outcome, stored: await stored(db) }).toEqual({ outcome: refused(src, dst), stored: before });
					// The store's view is as it was: the session confirmed at its stored spelling, nothing at the other.
					expect([store.existsConfirmedSync(file), store.existsSync(upper)]).toEqual([true, false]);
					expect(await store.readText(file)).toBe(transcript(ID, "kept"));
					const reader = await db.open({ claims: false });
					expect(await reader.readText(file)).toBe(transcript(ID, "kept"));
				}, 120_000);
			}
		}

		it("still renames, on the same tables, a session to a path that differs in more than letter case, replacing or not", async () => {
			// If this regresses, the refusal takes renames whose paths the collation finds different.
			await using db = await openLeaseDb("postgres", databaseUrl());
			await makeCaseInsensitiveTables(db);
			const root = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(root, "current.jsonl");
			const moved = path.join(root, "Moved.jsonl");
			const other = path.join(root, "other.jsonl");
			const store = await db.open({ claims: false });
			await store.writeText(file, transcript(ID, "kept"));
			await store.writeText(other, transcript(OTHER_ID, "replaced"));
			await store.drain();
			const before = await stored(db);
			expect(before.ids).toEqual([
				{ path: file, session_id: ID },
				{ path: other, session_id: OTHER_ID },
			]);

			expect(await settled(store.renameNoReplace(file, moved))).toBe("renamed");
			await store.drain();
			const moving = movedTo(before, file, moved);
			const kept = movedTo(before, other, other);
			expect(await stored(db)).toEqual({
				sessions: [...moving.sessions, ...kept.sessions],
				parts: [...moving.parts, ...kept.parts],
				ids: [...moving.ids, ...kept.ids],
			});

			expect(await settled(store.rename(moved, other))).toBe("renamed");
			await store.drain();
			expect(await stored(db)).toEqual(movedTo(before, file, other));
			const reader = await db.open({ claims: false });
			expect(await reader.readText(other)).toBe(transcript(ID, "kept"));
		}, 120_000);

		it("refuses a case-only rename, and runs another, where the collation's quoted name and schema hold an @", async () => {
			// If this regresses, the comparison reads a marker inside the quoted name, and every rename of two
			// different paths fails before it starts.
			await using db = await openLeaseDb("postgres", databaseUrl());
			await makeCaseInsensitiveTables(db, AT_COLLATION);
			const root = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(root, "current.jsonl");
			const upper = path.join(root, "CURRENT.jsonl");
			const moved = path.join(root, "Moved.jsonl");
			const store = await db.open({ claims: false });
			await store.writeText(file, transcript(ID, "kept"));
			await store.drain();
			const before = await stored(db);
			expect(before.parts.length).toBeGreaterThan(0);

			expect(await settled(store.renameNoReplace(file, upper))).toEqual(refused(file, upper, AT_COLLATION));
			await store.drain();
			expect(await stored(db)).toEqual(before);

			expect(await settled(store.renameNoReplace(file, moved))).toBe("renamed");
			await store.drain();
			expect(await stored(db)).toEqual(movedTo(before, file, moved));
			const reader = await db.open({ claims: false });
			expect(await reader.readText(moved)).toBe(transcript(ID, "kept"));
		}, 120_000);

		for (const form of ["renameNoReplace", "rename"] as const) {
			it(`refuses a case-only ${form} where only the parts table's collation finds the two paths equal`, async () => {
				// If this regresses, the refusal reads the session table's collation alone, and the rename deletes the
				// session's parts as the destination's.
				await using db = await openLeaseDb("postgres", databaseUrl());
				await makeCaseInsensitiveTables(db, CASE_COLLATION, COLLATION);
				const root = path.join(db.dir.path(), "sessions", "-project-");
				const file = path.join(root, "current.jsonl");
				const upper = path.join(root, "CURRENT.jsonl");
				const store = await db.open({ claims: false });
				await store.writeText(file, transcript(ID, "kept"));
				await store.drain();
				const before = await stored(db);
				expect(before.parts.length).toBeGreaterThan(0);

				const outcome = await settled(
					form === "rename" ? store.rename(file, upper) : store.renameNoReplace(file, upper),
				);
				await store.drain();

				expect({ outcome, stored: await stored(db) }).toEqual({ outcome: refused(file, upper), stored: before });
			}, 120_000);
		}

		it.skipIf(skipsWithoutAdmin("a case-only rename by a store login that may not name the collation"))(
			"refuses a case-only rename, and runs another, for a store login without USAGE on the collation's schema",
			async () => {
				// If this regresses, the comparison names the collation, which needs USAGE on its schema where a
				// column with it does not, and every rename of two different paths fails for such a login.
				await using drops = new AsyncDisposableStack();
				const admin = openPostgresAdmin(DATABASE);
				drops.defer(() => admin.end());
				const role = `omp_ndr_login_${process.pid}`;
				const password = `ndr-${process.pid}`;
				await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
				dropRoleOnDispose(drops, admin, role);
				await admin.unsafe(`GRANT CONNECT ON DATABASE ${DATABASE} TO ${role}`);
				await admin.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);
				const login = new URL(databaseUrl());
				login.username = role;
				login.password = password;
				await using db = await openLeaseDb("postgres", login.toString(), { adminUrl: adminDatabaseUrl() });
				await makeCaseInsensitiveTables(db, AT_COLLATION);
				await db.sql(`ALTER TABLE ${db.table} OWNER TO ${role}`);
				await db.sql(`ALTER TABLE ${db.table}_parts OWNER TO ${role}`);
				// The login owns tables whose column has the collation, but may not name it.
				const [usage] = await db.sql("SELECT pg_catalog.has_schema_privilege(@1, 'nd@names', 'USAGE') AS usage", [
					role,
				]);
				expect(usage?.usage).toBe(false);
				const root = path.join(db.dir.path(), "sessions", "-project-");
				const file = path.join(root, "current.jsonl");
				const upper = path.join(root, "CURRENT.jsonl");
				const moved = path.join(root, "Moved.jsonl");
				const store = await db.open({ claims: false });
				await store.writeText(file, transcript(ID, "kept"));
				await store.drain();
				const before = await stored(db);
				expect(before.parts.length).toBeGreaterThan(0);

				expect(await settled(store.renameNoReplace(file, upper))).toEqual(refused(file, upper, AT_COLLATION));
				await store.drain();
				expect(await stored(db)).toEqual(before);

				expect(await settled(store.renameNoReplace(file, moved))).toBe("renamed");
				await store.drain();
				expect(await stored(db)).toEqual(movedTo(before, file, moved));
			},
			120_000,
		);

		it("still renames a session to the same name in other letter case, and back, on tables with the default collation", async () => {
			// If this regresses, the refusal takes case-only renames where every path column compares exactly.
			await using db = await openLeaseDb("postgres", databaseUrl());
			const root = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(root, "current.jsonl");
			const upper = path.join(root, "CURRENT.jsonl");
			// The store makes every table, with the database's default collation (C).
			const store = await db.open({ claims: false });
			await store.writeText(file, transcript(ID, "kept"));
			await store.drain();
			const before = await stored(db);
			expect(before.parts.length).toBeGreaterThan(0);
			expect(before.ids).toEqual([{ path: file, session_id: ID }]);

			expect(await settled(store.renameNoReplace(file, upper))).toBe("renamed");
			await store.drain();
			expect(await stored(db)).toEqual(movedTo(before, file, upper));
			const reader = await db.open({ claims: false });
			expect(await reader.readText(upper)).toBe(transcript(ID, "kept"));

			expect(await settled(store.rename(upper, file))).toBe("renamed");
			await store.drain();
			expect(await stored(db)).toEqual(before);
			expect(await store.readText(file)).toBe(transcript(ID, "kept"));
		}, 120_000);
	},
);

describe("a rename keeps its place ahead of a later write to its source", () => {
	for (const compares of [false, true]) {
		it(`with a backend that ${compares ? "compares the two paths and refuses nothing" : "compares nothing"}`, async () => {
			// If this regresses, the rename waits on its backend's check before it takes its paths' turn, and an
			// unlink of its source called after it deletes the source first.
			const backend = new MemoryBackend();
			if (compares) Object.assign(backend, { refuseRename: () => Promise.resolve() });
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const file = "/sessions/-project-/current.jsonl";
			const moved = "/sessions/-project-/moved.jsonl";
			await storage.writeText(file, transcript(ID, "kept"));
			await storage.drain();

			const [moving, removing] = await Promise.allSettled([storage.rename(file, moved), storage.unlink(file)]);
			const reason: unknown = removing.status === "rejected" ? removing.reason : undefined;

			expect({
				moving: moving.status,
				removing: reason instanceof Error && "code" in reason ? reason.code : removing.status,
			}).toEqual({ moving: "fulfilled", removing: "ENOENT" });
			expect([...backend.sessions.keys()]).toEqual([moved]);
		});
	}
});

describe("a rename compares its two paths in their turn, and a refusal changes nothing", () => {
	/** A store over a backend whose comparison waits for `answer` and records its calls; `compared` resolves at the first. */
	async function heldComparison() {
		const backend = new MemoryBackend();
		const compared = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const calls: string[][] = [];
		Object.assign(backend, {
			refuseRename: (src: string, dst: string) => {
				calls.push([src, dst]);
				compared.resolve();
				return answer.promise;
			},
		});
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		await storage.writeText(FILE, transcript(ID, "kept"));
		await storage.drain();
		return { backend, storage, compared, answer, calls };
	}

	/** Which comes first: the backend's comparison starting, or the rename settling without one. */
	function firstOf(compared: Promise<void>, moving: Promise<unknown>): Promise<string> {
		return Promise.race([compared.then(() => "compared"), moving.then(() => "settled without comparing")]);
	}

	const tick = () => new Promise<void>(resolve => setImmediate(resolve));
	const refusal = "refused by the comparison";
	const lines = ['{"type":"custom","id":"a1"}\n', '{"type":"custom","id":"a2"}\n'];

	for (const form of ["renameNoReplace", "rename"] as const) {
		it(`a refused ${form} leaves the store's view and the backend as they were`, async () => {
			// If this regresses, a refused rename leaves the source unconfirmed or gone from the store's view, or the
			// destination in it, or the backend moved the session before the comparison answered.
			const { backend, storage, compared, answer, calls } = await heldComparison();
			const moving = settled(storage[form](FILE, MOVED));
			expect(await firstOf(compared.promise, moving)).toBe("compared");
			// While the comparison runs, the store's view has not changed.
			expect([storage.existsConfirmedSync(FILE), storage.existsSync(MOVED)]).toEqual([true, false]);
			answer.reject(new Error(refusal));

			expect(await moving).toMatchObject({ message: refusal });
			await storage.drain();
			expect(calls).toEqual([[FILE, MOVED]]);
			expect(Object.fromEntries(backend.sessions)).toEqual({ [FILE]: transcript(ID, "kept") });
			expect([storage.existsConfirmedSync(FILE), storage.existsSync(MOVED)]).toEqual([true, false]);
			expect(await storage.readText(FILE)).toBe(transcript(ID, "kept"));
		});

		it(`a ${form} compares only once an earlier write of its source has settled`, async () => {
			// If this regresses, the comparison starts before the rename's turn, so it answers for paths that earlier
			// writes still change, and the rename's place behind them is not kept.
			const backend = new MemoryBackend();
			let compares = 0;
			const held = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const later = transcript(ID, "held");
			const writeFull = backend.writeFull.bind(backend);
			Object.assign(backend, {
				refuseRename: () => {
					compares++;
					return Promise.resolve();
				},
				writeFull: async (path: string, content: string) => {
					if (content === later) {
						started.resolve();
						await held.promise;
					}
					return writeFull(path, content);
				},
			});
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			await storage.writeText(FILE, transcript(ID, "kept"));
			await storage.drain();
			const earlier = storage.writeText(FILE, later);
			await started.promise;
			const moving = settled(storage[form](FILE, MOVED));
			await tick();
			const whileHeld = compares;
			held.resolve();
			await earlier;

			expect(await moving).toBe("renamed");
			expect({ whileHeld, after: compares }).toEqual({ whileHeld: 0, after: 1 });
			expect(Object.fromEntries(backend.sessions)).toEqual({ [MOVED]: later });
		});

		it(`an allowed ${form} runs before a write of its destination called while the comparison runs`, async () => {
			// If this regresses, a write that waits for its turn goes ahead of a rename called before it while the
			// comparison runs: rename then replaces it with the source, and renameNoReplace fails with EEXIST.
			const { backend, storage, compared, answer } = await heldComparison();
			const moving = settled(storage[form](FILE, MOVED));
			expect(await firstOf(compared.promise, moving)).toBe("compared");
			const writing = storage.writeText(MOVED, transcript(OTHER_ID, "later"));
			await tick();
			expect(Object.fromEntries(backend.sessions)).toEqual({ [FILE]: transcript(ID, "kept") });
			answer.resolve();

			expect(await moving).toBe("renamed");
			await writing;
			await storage.drain();
			expect(Object.fromEntries(backend.sessions)).toEqual({ [MOVED]: transcript(OTHER_ID, "later") });
		});

		it(`a refused ${form} keeps writes of both paths called while the comparison ran, which wait for it`, async () => {
			// If this regresses, writes called after the rename go ahead of it while the comparison runs, or its
			// refusal takes them with it.
			const { backend, storage, compared, answer } = await heldComparison();
			const moving = settled(storage[form](FILE, MOVED));
			expect(await firstOf(compared.promise, moving)).toBe("compared");
			const writing = [
				storage.writeText(FILE, transcript(ID, "later source")),
				storage.writeText(MOVED, transcript(OTHER_ID, "later destination")),
			];
			await tick();
			expect(Object.fromEntries(backend.sessions)).toEqual({ [FILE]: transcript(ID, "kept") });
			answer.reject(new Error(refusal));

			expect(await moving).toMatchObject({ message: refusal });
			await Promise.all(writing);
			await storage.drain();
			expect(Object.fromEntries(backend.sessions)).toEqual({
				[FILE]: transcript(ID, "later source"),
				[MOVED]: transcript(OTHER_ID, "later destination"),
			});
		});

		it(`a refused ${form} leaves a writer of its source that appended while the comparison ran able to append`, async () => {
			// If this regresses, the refusal fails the operations queued on the source behind it: the writer's append
			// is not stored, and the writer keeps the error and refuses every later append.
			const { backend, storage, compared, answer } = await heldComparison();
			const writer = storage.openWriter(FILE, { flags: "a" });
			const moving = settled(storage[form](FILE, MOVED));
			expect(await firstOf(compared.promise, moving)).toBe("compared");
			const appending = settled(writer.append(lines[0]));
			answer.reject(new Error(refusal));

			expect(await moving).toMatchObject({ message: refusal });
			expect(await appending).toBe("renamed");
			expect(await settled(writer.append(lines[1]))).toBe("renamed");
			await writer.close();
			await storage.drain();
			expect(writer.getError()).toBeUndefined();
			expect(Object.fromEntries(backend.sessions)).toEqual({ [FILE]: transcript(ID, "kept") + lines.join("") });
		});
	}
});
