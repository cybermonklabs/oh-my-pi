/**
 * A session whose file name holds no id (`current.jsonl`, a file `--resume <path>` names whatever its suffix, or a
 * transcript under such a session's artifacts directory) is claimed under the id its header names, the id
 * `SessionManager` passes. Another store that writes or deletes the file without a claim of its own must check that
 * lease too, though it cannot read the id from the name.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionLeaseLostError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

type Outcome = { name: unknown; path: string | undefined; sessionId: string | undefined };

function outcomeOf(result: unknown): Outcome {
	return {
		name: result instanceof Error ? result.name : result,
		path: result instanceof SessionLeaseLostError ? result.path : undefined,
		sessionId: result instanceof SessionLeaseLostError ? result.sessionId : undefined,
	};
}

/** PostgreSQL's opening of a read-write transaction, the first statement of every write the store makes there. */
const PG_WRITE_OPENING = /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE\b/;

/**
 * `client`, whose first write transaction after `close()` pauses before it opens, until `open()`: on PostgreSQL before
 * a reserved connection opens a read-write transaction, on MySQL and MariaDB before `transaction()` starts one. A read
 * (a read-only transaction on PostgreSQL, a statement on the client elsewhere) goes on, so a write pauses after what
 * it reads before its transaction, whichever build runs it; so does every later write transaction.
 */
function writeGate(client: SqlSessionStorageClient): GatedClient {
	let armed = false;
	let gate = Promise.withResolvers<void>();
	let reached = Promise.withResolvers<void>();
	const hold = async (): Promise<void> => {
		if (!armed) return;
		armed = false;
		reached.resolve();
		await gate.promise;
	};
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: async callback => {
				await hold();
				return client.transaction(callback);
			},
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, connection => ({
				async unsafe(query, values) {
					if (PG_WRITE_OPENING.test(query)) await hold();
					return connection.unsafe(query, values);
				},
			})),
		},
		close() {
			armed = true;
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		paused: () => reached.promise,
		open() {
			armed = false;
			gate.resolve();
		},
	};
}

/** A client from {@link statementGate}: where it holds a statement, and how many deadlocks its statements met. */
interface StatementGate {
	readonly client: SqlSessionStorageClient;
	/** Resolves when the held statement is about to be sent. */
	readonly reached: Promise<void>;
	/** Sends the held statement. */
	open(): void;
	/** The statements PostgreSQL ended as deadlock victims (SQLSTATE 40P01). */
	readonly deadlocks: number;
}

/**
 * `client` on PostgreSQL, whose reserved connections hold the first statement that matches `pattern` (none, where it is
 * undefined) until `open()`, and count each statement the server ended as a deadlock victim.
 */
function statementGate(client: SqlSessionStorageClient, pattern: RegExp | undefined): StatementGate {
	let armed = pattern !== undefined;
	const gate = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	let deadlocks = 0;
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, connection => ({
				async unsafe(query, values) {
					if (armed && pattern?.test(query)) {
						armed = false;
						reached.resolve();
						await gate.promise;
					}
					try {
						return await connection.unsafe(query, values);
					} catch (err) {
						const { errno, code } = (err ?? {}) as { errno?: unknown; code?: unknown };
						if (errno === "40P01" || code === "40P01") deadlocks++;
						throw err;
					}
				},
			})),
		},
		reached: reached.promise,
		open: () => gate.resolve(),
		get deadlocks() {
			return deadlocks;
		},
	};
}

/** A client from {@link writeCounter} and the count of the write transactions it opened. */
interface WriteCounter {
	readonly client: SqlSessionStorageClient;
	count(): number;
	reset(): void;
}

/** `client`, counting the read-write transactions PostgreSQL opens on its reserved connections. */
function writeCounter(client: SqlSessionStorageClient): WriteCounter {
	let opened = 0;
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, connection => ({
				async unsafe(query, values) {
					if (PG_WRITE_OPENING.test(query)) opened++;
					return connection.unsafe(query, values);
				},
			})),
		},
		count: () => opened,
		reset() {
			opened = 0;
		},
	};
}

/** Whether `promise` fulfils within `ms`; its rejection, whenever it comes first, is thrown. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const late = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => late.resolve(false), ms);
	try {
		return await Promise.race([promise.then(() => true), late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** What `run` threw, `undefined` when it did not. */
async function thrown(run: () => Promise<unknown>): Promise<unknown> {
	return run().then(
		() => undefined,
		(err: unknown) => err,
	);
}

/**
 * Whether a PostgreSQL backend waits for a lock, within `ms`, in a statement whose text names `table`: read on `probe`
 * until `settled` settles.
 */
async function waitsForLock(probe: SQL, table: string, settled: Promise<unknown>, ms = 10_000): Promise<boolean> {
	let over = false;
	const stop = (): void => {
		over = true;
	};
	settled.then(stop, stop);
	const end = Date.now() + ms;
	while (!over && Date.now() < end) {
		const [row] = (await probe.unsafe(
			"SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND position($1 in query) > 0",
			[table],
		)) as Array<{ waiting: number }>;
		if ((row?.waiting ?? 0) > 0) return true;
		await Bun.sleep(50);
	}
	return false;
}

/**
 * On PostgreSQL, a delete that took `file`'s id row and put it back, as `restoreLive` does (only where the file's
 * session row is there, locked FOR KEY SHARE), in a transaction held open until `commit()`.
 */
async function openPutBack(
	url: string,
	table: string,
	file: string,
	sessionId: string,
): Promise<{ commit(): Promise<void> }> {
	const restorer = new SQL(url);
	const holding = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const restored = restorer
		.begin(async transaction => {
			await transaction.unsafe(`DELETE FROM ${table}_ids WHERE path = $1`, [file]);
			await transaction.unsafe(
				`INSERT INTO ${table}_ids (path, session_id) SELECT r.path, r.session_id ` +
					"FROM (VALUES ($1::text, $2::text)) AS r (path, session_id) " +
					`WHERE EXISTS (SELECT 1 FROM ${table} AS f WHERE f.path = r.path FOR KEY SHARE) ` +
					"ON CONFLICT (path) DO NOTHING",
				[file, sessionId],
			);
			holding.resolve();
			await release.promise;
		})
		.catch((err: unknown) => {
			holding.reject(err);
			throw err;
		});
	const commit = async (): Promise<void> => {
		release.resolve();
		try {
			await restored;
		} finally {
			await restorer.close();
		}
	};
	try {
		await holding.promise;
	} catch (err) {
		await commit().catch(() => undefined);
		throw err;
	}
	return { commit };
}

const PG_URL = ROW_LEASE_BACKENDS.find(({ adapter }) => adapter === "postgres")?.url;
const ND_DATABASE = `omp_sid_nd_${process.pid}_${Date.now().toString(36)}`;
const ND_COLLATION = "path_ci";

/** Why the cases on a path column that ignores letter case cannot run on PostgreSQL, or `undefined` when they can. */
async function nondeterministicSkipReason(): Promise<string | undefined> {
	if (!PG_URL) return "no PostgreSQL URL is set";
	const admin = new SQL(PG_URL);
	try {
		const [role] = (await admin.unsafe(
			"SELECT rolcreatedb OR rolsuper AS can FROM pg_catalog.pg_roles WHERE rolname = current_user",
		)) as Array<{ can: boolean }>;
		if (!role?.can) return "the login may not create a database";
		// Nondeterministic collations exist since PostgreSQL 12, and only with the ICU provider.
		const [version] = (await admin.unsafe("SELECT current_setting('server_version_num')::int AS num")) as Array<{
			num: number;
		}>;
		if ((version?.num ?? 0) < 120000) return "the server makes no nondeterministic collation (before PostgreSQL 12)";
		const icu = await admin.unsafe("SELECT 1 FROM pg_catalog.pg_collation WHERE collprovider = 'i' LIMIT 1");
		if (icu.length === 0) return "the server has no ICU collations";
		return undefined;
	} finally {
		await admin.end();
	}
}

const ND_SKIP = await nondeterministicSkipReason();

// SQLite checks no lease row on a write: BEGIN IMMEDIATE keeps every other writer out, so these cases skip it.
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`writing a session another store claimed under the id its header names (${adapter})`, () => {
		for (const live of [true, false]) {
			const when = live ? "while another store holds it" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a delete of a session whose name holds no id, ${when}`, async () => {
				// If this regresses, a store deletes a session that another live process holds, because its name holds no id.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, session);
				expect(release).toBeFunction();
				await holder.writeText(session, transcript(id, "held"));
				await holder.drain();
				if (!live) {
					release?.();
					await holder.drain();
				}
				const deleter = await db.open({ lease: STILL });
				const outcome = await thrown(() => deleter.deleteSessionWithArtifacts(session));
				expect({ ...outcomeOf(outcome), kept: await db.paths() }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: session, sessionId: id, kept: [session] }
						: { name: undefined, path: undefined, sessionId: undefined, kept: [] },
				);
				if (live) release?.();
			}, 60_000);

			it(`${live ? "refuses" : "control: runs"} a delete of a session with a transcript whose name holds no id, ${when}`, async () => {
				// If this regresses, deleting a session also deletes a transcript under its artifacts directory that another
				// live process holds, because the transcript's name holds no id.
				await using db = await openLeaseDb(adapter, url ?? "");
				const parent = path.join(db.dir.path(), "sessions", "-project-", "parent.jsonl");
				const childId = crypto.randomUUID();
				const child = path.join(parent.slice(0, -".jsonl".length), "child.jsonl");
				const deleter = await db.open({ lease: STILL });
				await deleter.writeText(parent, transcript(crypto.randomUUID(), "parent"));
				await deleter.drain();
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(childId, child);
				expect(release).toBeFunction();
				await holder.writeText(child, transcript(childId, "child"));
				await holder.drain();
				if (!live) {
					release?.();
					await holder.drain();
				}
				await deleter.refresh();
				const outcome = await thrown(() => deleter.deleteSessionWithArtifacts(parent));
				// Sorted here: the server's collation orders `parent.jsonl` and `parent/child.jsonl` either way.
				expect({ ...outcomeOf(outcome), kept: (await db.paths()).sort() }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: child, sessionId: childId, kept: [child, parent].sort() }
						: { name: undefined, path: undefined, sessionId: undefined, kept: [] },
				);
				if (live) release?.();
			}, 60_000);

			// `--resume <path>` opens any file a path names, so a name that does not end in `.jsonl` is a session's too.
			for (const name of ["current.jsonl", "current.JSONL"]) {
				it(`${live ? "refuses" : "control: runs"} a write of a session whose name (${name}) holds no id, ${when}`, async () => {
					// If this regresses, a store overwrites a session that another live process holds, because its name
					// holds no id.
					await using db = await openLeaseDb(adapter, url ?? "");
					const id = crypto.randomUUID();
					const session = path.join(db.dir.path(), "sessions", "-project-", name);
					const holder = await db.open({ lease: STILL });
					const release = await holder.acquireSessionClaim?.(id, session);
					expect(release).toBeFunction();
					const held = transcript(id, "held");
					await holder.writeText(session, held);
					await holder.drain();
					if (!live) {
						release?.();
						await holder.drain();
					}
					const writer = await db.open({ lease: STILL });
					const other = transcript(id, "other");
					const outcome = await thrown(async () => {
						await writer.writeText(session, other);
						await writer.drain();
					});
					expect({ ...outcomeOf(outcome), content: (await db.row(session))?.content }).toEqual(
						live
							? { name: "SessionLeaseLostError", path: session, sessionId: id, content: held }
							: { name: undefined, path: undefined, sessionId: undefined, content: other },
					);
					if (live) release?.();
				}, 60_000);
			}

			it(`${live ? "refuses" : "control: runs"} a rename of a session whose name holds no id, ${when}`, async () => {
				// If this regresses, a store renames a session that another live process holds, because its name holds
				// no id.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const target = path.join(db.dir.path(), "sessions", "-project-", "renamed.jsonl");
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, session);
				expect(release).toBeFunction();
				await holder.writeText(session, transcript(id, "held"));
				await holder.drain();
				if (!live) {
					release?.();
					await holder.drain();
				}
				const mover = await db.open({ lease: STILL });
				const outcome = await thrown(() => mover.rename(session, target));
				expect({ ...outcomeOf(outcome), kept: await db.paths() }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: session, sessionId: id, kept: [session] }
						: { name: undefined, path: undefined, sessionId: undefined, kept: [target] },
				);
				if (live) release?.();
			}, 60_000);
		}

		for (const live of [true, false]) {
			const when = live ? "while that claim is held" : "after its holder let it go";
			// The file has a row with no header yet (no id row names a lease for it), or no row at all, when the write
			// reads it; another store claims it and writes its header before the write's transaction starts.
			for (const before of ["has no header", "does not exist"] as const) {
				it(`${live ? "refuses" : "control: runs"} a write of a file that ${before} until another store claims it before the write's transaction, ${when}`, async () => {
					// If this regresses, a store overwrites a session that another store claimed and wrote its header to
					// after the write read the file: the write must read the file's id row again once its transaction
					// holds the file's row, and where that row was missing, once a statement of the write finds it.
					await using db = await openLeaseDb(adapter, url ?? "");
					const id = crypto.randomUUID();
					const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
					let gate: GatedClient | undefined;
					const writer = await db.open({
						lease: STILL,
						wrap: client => {
							gate = writeGate(client);
							return gate.client;
						},
					});
					if (!gate) throw new Error("the writing store's client was not gated");
					if (before === "has no header") {
						await writer.writeText(session, "");
						await writer.drain();
					}
					const holder = await db.open({ lease: STILL });
					const held = transcript(id, "held");
					const other = transcript(id, "other");
					gate.close();
					const writing = thrown(async () => {
						await writer.writeText(session, other);
						await writer.drain();
					});
					let release: (() => void) | null | undefined;
					try {
						// The write has read the file, and its transaction has not started.
						const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
						expect(reached).toBe(true);
						release = await holder.acquireSessionClaim?.(id, session);
						expect(release).toBeFunction();
						await holder.writeText(session, held);
						await holder.drain();
						if (!live) {
							release?.();
							release = undefined;
							await holder.drain();
						}
					} finally {
						gate.open();
					}
					const outcome = await writing;
					expect({ ...outcomeOf(outcome), content: (await db.row(session))?.content }).toEqual(
						live
							? { name: "SessionLeaseLostError", path: session, sessionId: id, content: held }
							: { name: undefined, path: undefined, sessionId: undefined, content: other },
					);
					release?.();
				}, 60_000);
			}

			it(`${live ? "refuses" : "control: runs"} a rename of a file this store claims after the rename chose its fences, under a claim another store holds, ${when}`, async () => {
				// If this regresses, a claim this store registers while its rename runs (one the database may yet refuse)
				// hides the file's id row from the rename's check, and the rename moves a session another store holds.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const target = path.join(db.dir.path(), "sessions", "-project-", "renamed.jsonl");
				let gate: GatedClient | undefined;
				const mover = await db.open({
					lease: STILL,
					wrap: client => {
						gate = writeGate(client);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the renaming store's client was not gated");
				// An empty transcript: no header, so no id row names a lease when the rename reads it.
				await mover.writeText(session, "");
				await mover.drain();
				const holder = await db.open({ lease: STILL });
				gate.close();
				const renaming = thrown(() => mover.rename(session, target));
				let release: (() => void) | null | undefined;
				let own: (() => void) | null | undefined;
				try {
					const reached = await Promise.race([gate.paused().then(() => true), renaming.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(id, session);
					expect(release).toBeFunction();
					await holder.writeText(session, transcript(id, "held"));
					await holder.drain();
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
					// This store's own claim of the file, registered at once; its statement answers later.
					own = mover.claimSession?.(id, session);
					expect(own).toBeFunction();
				} finally {
					gate.open();
				}
				const outcome = await renaming;
				expect({ ...outcomeOf(outcome), kept: await db.paths() }).toEqual(
					live
						? { name: "SessionLeaseLostError", path: session, sessionId: id, kept: [session] }
						: { name: undefined, path: undefined, sessionId: undefined, kept: [target] },
				);
				own?.();
				release?.();
			}, 60_000);

			it(`${live ? "refuses" : "control: runs"} a rename onto a file another store creates and claims after the rename's lock found no row there, ${when}`, async () => {
				// If this regresses, a rename replaces a destination that another store created, claimed and wrote its
				// header to after the rename's lock found no row there (PostgreSQL's lock takes no missing row): the rename
				// must replace only a destination its lock took, and run again when its UPDATE meets a later one.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const target = path.join(db.dir.path(), "sessions", "-project-", "renamed.jsonl");
				let gate: GatedClient | undefined;
				const mover = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(
							client,
							/^SELECT path FROM \S+ WHERE path IN \((?:\$1, \$2|\?)\) ORDER BY path FOR UPDATE$/,
							"after",
							session,
						);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the renaming store's client was not gated");
				// An empty transcript: no header, so no id row names a lease for the rename to check.
				await mover.writeText(session, "");
				await mover.drain();
				const holder = await db.open({ lease: STILL });
				const held = transcript(id, "held");
				gate.close();
				const renaming = thrown(() => mover.rename(session, target));
				let release: (() => void) | null | undefined;
				try {
					// The rename holds the rows its lock found, and no row is at the target.
					const reached = await Promise.race([gate.paused().then(() => true), renaming.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(id, target);
					expect(release).toBeFunction();
					await holder.writeText(target, held);
					await holder.drain();
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
				} finally {
					gate.open();
				}
				const outcome = await renaming;
				expect({ ...outcomeOf(outcome), kept: await db.paths(), content: (await db.row(target))?.content }).toEqual(
					live
						? {
								name: "SessionLeaseLostError",
								path: target,
								sessionId: id,
								kept: [session, target],
								content: held,
							}
						: { name: undefined, path: undefined, sessionId: undefined, kept: [target], content: "" },
				);
				release?.();
			}, 60_000);

			// MySQL's INSERT IGNORE locks the row it finds, so the row cannot go before the write locks it again.
			it.skipIf(adapter !== "postgres")(
				`${live ? "refuses" : "control: runs"} a write of a missing file whose row another store creates and deletes while the write finds it, and a store with a claim creates after the write's lock, ${when}`,
				async () => {
					// If this regresses, a write that found a row at its insert, gone again when it locked the row
					// (`ON CONFLICT DO NOTHING` locks none), replaces a row that a store with a claim created after that
					// lock: the write must insert again, and replace only a row it locked and checked.
					await using db = await openLeaseDb(adapter, url ?? "");
					const id = crypto.randomUUID();
					const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
					const insert = /^INSERT INTO \S+ \(path, content, .* ON CONFLICT \(path\) DO NOTHING RETURNING path$/;
					const gates: GatedClient[] = [];
					const writer = await db.open({
						lease: STILL,
						wrap: client => {
							const creating = gatedClient(client, insert, "before", session);
							const inserted = gatedClient(creating.client, insert, "after", session);
							const locked = gatedClient(
								inserted.client,
								/^SELECT path FROM \S+ WHERE path IN \(\$1\) ORDER BY path FOR NO KEY UPDATE$/,
								"after",
								session,
							);
							gates.push(creating, inserted, locked);
							return locked.client;
						},
					});
					const [creating, inserted, locked] = gates;
					if (!creating || !inserted || !locked) throw new Error("the writing store's client was not gated");
					const transient = await db.open({ lease: STILL });
					const holder = await db.open({ lease: STILL });
					const held = transcript(id, "held");
					const other = transcript(id, "other");
					for (const gate of gates) gate.close();
					const writing = thrown(async () => {
						await writer.writeText(session, other);
						await writer.drain();
					});
					const pause = (gate: GatedClient): Promise<boolean> =>
						Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
					const reached: boolean[] = [];
					let release: (() => void) | null | undefined;
					try {
						// The write read no row, and its transaction is about to insert one: another store creates it.
						reached.push(await pause(creating));
						await transient.writeText(session, "");
						await transient.drain();
						creating.open();
						// The insert found that row and took no lock: the row goes before the write locks it.
						reached.push(await pause(inserted));
						await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [session]);
						inserted.open();
						// The write's lock found no row: a store with a claim creates the file.
						reached.push(await pause(locked));
						release = await holder.acquireSessionClaim?.(id, session);
						expect(release).toBeFunction();
						await holder.writeText(session, held);
						await holder.drain();
						if (!live) {
							release?.();
							release = undefined;
							await holder.drain();
						}
					} finally {
						for (const gate of gates) gate.open();
					}
					const outcome = await writing;
					expect({ reached, ...outcomeOf(outcome), content: (await db.row(session))?.content }).toEqual(
						live
							? {
									reached: [true, true, true],
									name: "SessionLeaseLostError",
									path: session,
									sessionId: id,
									content: held,
								}
							: {
									reached: [true, true, true],
									name: undefined,
									path: undefined,
									sessionId: undefined,
									content: other,
								},
					);
					release?.();
				},
				60_000,
			);
		}

		it.skipIf(adapter !== "postgres")(
			"leaves a session's row to a key-share lock while a full write against its size holds it",
			async () => {
				// If this regresses, a full write that checks the session's size locks its row FOR UPDATE, and a delete
				// that put back an id row it took (restoreLive, FOR KEY SHARE on the row) waits for the write while the
				// write waits for that id row: a deadlock, one of them aborted.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const first = await db.open({ lease: STILL });
				const content = transcript(id, "first");
				await first.writeText(session, content);
				await first.drain();
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(
							client,
							/^SELECT byte_len FROM \S+ WHERE path = \$1 FOR (?:NO KEY )?UPDATE$/,
							"after",
						);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				const probe = new SQL(url ?? "");
				let keyShare = "not tried";
				gate.close();
				const writing = thrown(async () => {
					writer.writeTextSync(session, transcript(id, "second"), { expectedSize: Buffer.byteLength(content) });
					await writer.drain();
				});
				try {
					const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
					expect(reached).toBe(true);
					keyShare = await probe
						.unsafe(`SELECT 1 FROM ${db.table} WHERE path = $1 FOR KEY SHARE NOWAIT`, [session])
						.then(
							() => "granted",
							(err: unknown) => `refused: ${(err as Error).message}`,
						);
				} finally {
					gate.open();
					await probe.close();
				}
				expect({ keyShare, write: outcomeOf(await writing).name }).toEqual({
					keyShare: "granted",
					write: undefined,
				});
			},
			60_000,
		);

		it.skipIf(adapter !== "postgres")(
			"deletes the id row that a delete put back while a full write against the session's size leaves no header",
			async () => {
				// If this regresses, a full write that leaves the session with no header, which a delete's put-back of the
				// id row (restoreLive, FOR KEY SHARE on the session row) does not hold back, deletes the id row from a
				// snapshot taken before the put-back committed: the file keeps an id row naming a session it no longer holds.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const first = await db.open({ lease: STILL });
				const content = transcript(id, "first");
				await first.writeText(session, content);
				await first.drain();
				const writer = await db.open({ lease: STILL });
				const putBack = await openPutBack(url ?? "", db.table, session, id);
				const probe = new SQL(url ?? "");
				let waited = false;
				const writing = thrown(async () => {
					writer.writeTextSync(session, "", { expectedSize: Buffer.byteLength(content) });
					await writer.drain();
				});
				try {
					// The write waits for a row the put-back holds: on this build its first delete of the id row.
					waited = await waitsForLock(probe, db.table, writing);
				} finally {
					await putBack.commit();
					await probe.close();
				}
				const write = outcomeOf(await writing).name;
				const ids = await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [session]);
				expect({ waited, write, byteLen: (await db.row(session))?.byteLen, ids }).toEqual({
					waited: true,
					write: undefined,
					byteLen: 0,
					ids: [],
				});
			},
			60_000,
		);

		it.skipIf(adapter !== "postgres")(
			"deletes the id row that a delete put back while an append of bytes with no header lands at offset 0",
			async () => {
				// If this regresses, an append of bytes with no header to an empty file deletes the file's id row in the
				// append statement, from its snapshot, taken before a delete's put-back of that row (restoreLive)
				// committed: the file keeps an id row naming a session its bytes do not name.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const first = await db.open({ lease: STILL });
				await first.writeText(session, "");
				await first.drain();
				// An id row the file's bytes do not name, such as an older build can leave.
				await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [session, id]);
				const appender = await db.open({ lease: STILL });
				const putBack = await openPutBack(url ?? "", db.table, session, id);
				const probe = new SQL(url ?? "");
				let waited = false;
				const appending = thrown(async () => {
					const writer = appender.openWriter(session);
					try {
						await writer.append("no header\n");
					} finally {
						await writer.close();
					}
				});
				try {
					// The append waits for a row the put-back holds: its statement's delete of the id row.
					waited = await waitsForLock(probe, db.table, appending);
				} finally {
					await putBack.commit();
					await probe.close();
				}
				const append = outcomeOf(await appending).name;
				const ids = await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [session]);
				expect({ waited, append, content: (await db.row(session))?.content, ids }).toEqual({
					waited: true,
					append: undefined,
					content: "no header\n",
					ids: [],
				});
			},
			60_000,
		);

		it.skipIf(adapter !== "postgres")(
			"neither waits for the lock of an id row nor keeps a key-share lock from the row in a title update of a file whose name holds no id",
			async () => {
				// If this regresses, a title update of such a file by a store that holds no claim on it locks the file's
				// row FOR UPDATE and waits for its id row, which a delete that took the row holds until it puts it back
				// under a key-share lock of the file's row: a deadlock that the title update alone did not make before.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const first = await db.open({ lease: STILL });
				await first.writeText(session, transcript(id, "first"));
				await first.drain();
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, /^UPDATE \S+ SET title = /, "after");
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				// Another transaction holds the file's id row, as a delete that took it does until it commits.
				const locker = new SQL(url ?? "");
				const holding = Promise.withResolvers<void>();
				const unlock = Promise.withResolvers<void>();
				const rollback = new Error("rolled back");
				const held = locker
					.begin(async transaction => {
						await transaction.unsafe(`DELETE FROM ${db.table}_ids WHERE path = $1`, [session]);
						holding.resolve();
						await unlock.promise;
						throw rollback;
					})
					.catch((err: unknown) => {
						holding.reject(err);
						if (err !== rollback) throw err;
					});
				await holding.promise;
				const probe = new SQL(url ?? "");
				let reached = false;
				let keyShare = "not tried";
				gate.close();
				const updating = thrown(() =>
					writer.updateSessionTitle(session, { title: "renamed", source: "user", updatedAt: "2027-01-01" }),
				);
				try {
					reached = await within(gate.paused(), 10_000);
					if (reached) {
						keyShare = await probe
							.unsafe(`SELECT 1 FROM ${db.table} WHERE path = $1 FOR KEY SHARE NOWAIT`, [session])
							.then(
								() => "granted",
								(err: unknown) => `refused: ${(err as Error).message}`,
							);
					}
				} finally {
					gate.open();
					unlock.resolve();
					await held;
					await probe.close();
					await locker.close();
				}
				expect({ reached, keyShare, update: outcomeOf(await updating).name }).toEqual({
					reached: true,
					keyShare: "granted",
					update: undefined,
				});
			},
			60_000,
		);

		it.skipIf(adapter !== "mysql")(
			"locks no gap of the id table in a title update of a file whose name holds no id and that has no header",
			async () => {
				// If this regresses, a title update of such a file locks the missing id row's gap, and two writes of such
				// files each wait to insert an id row into the gap the other locked: a deadlock.
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const first = await db.open({ lease: STILL });
				await first.writeText(session, "");
				await first.drain();
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(client, /^UPDATE \S+ SET title = /, "after");
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				const inserter = new SQL(url ?? "");
				let reached = false;
				let inserted = false;
				gate.close();
				const updating = thrown(() =>
					writer.updateSessionTitle(session, { title: "renamed", source: "user", updatedAt: "2027-01-01" }),
				);
				let inserting: Promise<unknown> | undefined;
				try {
					reached = await within(gate.paused(), 10_000);
					if (reached) {
						// Another file's first id row, in the same gap of the (otherwise empty) id table.
						const other = path.join(db.dir.path(), "sessions", "-project-", "other.jsonl");
						inserting = inserter.unsafe(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (?, ?)`, [
							other,
							crypto.randomUUID(),
						]);
						inserted = await within(inserting, 5_000);
					}
				} finally {
					gate.open();
					await inserting?.catch(() => undefined);
					await inserter.close();
				}
				expect({ reached, inserted, update: outcomeOf(await updating).name }).toEqual({
					reached: true,
					inserted: true,
					update: undefined,
				});
			},
			60_000,
		);

		// MySQL's lock reads only the rows it found there (none here), and its rename refuses a source its lock did not
		// take, so the pause below is PostgreSQL's.
		it.skipIf(adapter !== "postgres")(
			"leaves a session another store creates and claims at the source after the rename's lock found no row there",
			async () => {
				// If this regresses, a rename moves a session another store created, claimed and wrote its header to after
				// the rename's lock found no row at the source (PostgreSQL's lock takes no missing row), so the lease its
				// id row names was never read: the rename must move only a source row its lock took.
				await using db = await openLeaseDb(adapter, url ?? "");
				const id = crypto.randomUUID();
				const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
				const target = path.join(db.dir.path(), "sessions", "-project-", "moved.jsonl");
				let gate: GatedClient | undefined;
				const mover = await db.open({
					lease: STILL,
					wrap: client => {
						gate = gatedClient(
							client,
							/^SELECT path FROM \S+ WHERE path IN \(\$1, \$2\) ORDER BY path FOR UPDATE$/,
							"after",
							session,
						);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the renaming store's client was not gated");
				// An older file the mover wrote, so its index has the source, then deleted by another client.
				await mover.writeText(session, "older\n");
				await mover.drain();
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [session]);
				await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [session]);
				const holder = await db.open({ lease: STILL });
				const held = transcript(id, "held");
				gate.close();
				const renaming = thrown(() => mover.rename(session, target));
				let release: (() => void) | null | undefined;
				try {
					// The rename's lock found no row at either path.
					const reached = await Promise.race([gate.paused().then(() => true), renaming.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(id, session);
					expect(release).toBeFunction();
					await holder.writeText(session, held);
					await holder.drain();
				} finally {
					gate.open();
				}
				const outcome = await renaming;
				try {
					expect({
						code: (outcome as NodeJS.ErrnoException | undefined)?.code,
						kept: await db.paths(),
						content: (await db.row(session))?.content,
						ids: await db.sql(`SELECT path, session_id FROM ${db.table}_ids`),
					}).toEqual({ code: "ENOENT", kept: [session], content: held, ids: [{ path: session, session_id: id }] });
				} finally {
					release?.();
				}
			},
			60_000,
		);

		it("control: renames a session another store created at the source before the rename, nobody holding it", async () => {
			// If this regresses, the row above passes for a rename that no longer moves a source at all.
			await using db = await openLeaseDb(adapter, url ?? "");
			const id = crypto.randomUUID();
			const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
			const target = path.join(db.dir.path(), "sessions", "-project-", "moved.jsonl");
			const mover = await db.open({ lease: STILL });
			await mover.writeText(session, "older\n");
			await mover.drain();
			await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [session]);
			await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [session]);
			const writer = await db.open({ lease: STILL });
			const held = transcript(id, "held");
			await writer.writeText(session, held);
			await writer.drain();
			const outcome = outcomeOf(await thrown(() => mover.rename(session, target)));
			expect({ name: outcome.name, kept: await db.paths(), content: (await db.row(target))?.content }).toEqual({
				name: undefined,
				kept: [target],
				content: held,
			});
		}, 60_000);

		for (const live of [true, false]) {
			const when = live ? "while another store holds that id" : "after its holder let it go";
			it.skipIf(adapter !== "postgres")(
				`${live ? "refuses" : "control: runs"} an append that completes a header line with no id of a file another store created after the append's lock, under an id row that names a session, ${when}`,
				async () => {
					// If this regresses while held, PostgreSQL's append statement deletes the id row of a file whose row its
					// lock did not find (the id row rule: a completed header line that names no id) before the append
					// reads that row for its lease, and commits into a file another store holds. The statement must leave
					// the id rows of such a file to the rule after that read. If the control regresses, the append refuses
					// after the lease is gone.
					await using db = await openLeaseDb(adapter, url ?? "");
					const sessionId = crypto.randomUUID();
					const session = path.join(db.dir.path(), "sessions", "-project-", "current.jsonl");
					let gate: GatedClient | undefined;
					const appender = await db.open({
						lease: STILL,
						wrap: client => {
							gate = gatedClient(client, /^WITH size AS MATERIALIZED /, "before", session);
							return gate.client;
						},
					});
					if (!gate) throw new Error("the appending store's client was not gated");
					// One byte the appender wrote and keeps as the file's size, then deleted by another client.
					await appender.writeText(session, "x");
					await appender.drain();
					await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [session]);
					await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [session]);
					const publisher = await db.open({ lease: STILL });
					const holder = await db.open({ lease: STILL });
					gate.close();
					const appending = thrown(async () => {
						const writer = appender.openWriter(session);
						try {
							await writer.append("\n");
						} finally {
							await writer.close();
						}
						await appender.drain();
					});
					let release: (() => void) | null | undefined;
					try {
						// The append's lock found no row, and its statement has not run.
						const reached = await Promise.race([gate.paused().then(() => true), appending.then(() => false)]);
						expect(reached).toBe(true);
						// The byte again, under an id row in the key's own spelling, as a rewrite through another spelling
						// can leave one, naming a session another store holds.
						await publisher.writeText(session, "x");
						await publisher.drain();
						await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [session, sessionId]);
						release = await holder.acquireSessionClaim?.(sessionId, session);
						expect(release).toBeFunction();
						if (!live) {
							release?.();
							release = undefined;
							await holder.drain();
						}
					} finally {
						gate.open();
					}
					const outcome = outcomeOf(await appending);
					try {
						expect({
							name: outcome.name,
							sessionId: outcome.sessionId,
							content: (await db.row(session))?.content,
							ids: await db.sql(`SELECT path, session_id FROM ${db.table}_ids`),
						}).toEqual(
							live
								? {
										name: "SessionLeaseLostError",
										sessionId,
										content: "x",
										ids: [{ path: session, session_id: sessionId }],
									}
								: { name: undefined, sessionId: undefined, content: "x\n", ids: [] },
						);
					} finally {
						release?.();
					}
				},
				60_000,
			);
		}
	});
}

// The store takes a `path` column made by hand with a nondeterministic collation (see
// sql-session-delete-staging-collation.test.ts): the table then keeps a file under the letter case its first writer
// gave, and finds every spelling that differs only in letter case equal to it.
describe.skipIf(ND_SKIP !== undefined)(
	`writing a session whose name holds no id, on PostgreSQL whose path column ignores letter case${ND_SKIP ? ` (skipped: ${ND_SKIP})` : ""}`,
	() => {
		const ndUrl = (): string => {
			const url = new URL(PG_URL ?? "");
			url.pathname = `/${ND_DATABASE}`;
			return url.toString();
		};

		beforeAll(async () => {
			const admin = new SQL(PG_URL ?? "");
			try {
				await admin.unsafe(`CREATE DATABASE ${ND_DATABASE} TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'`);
			} finally {
				await admin.end();
			}
			const db = new SQL(ndUrl());
			try {
				// Case-insensitive: "a" and "A" compare equal.
				await db.unsafe(
					`CREATE COLLATION ${ND_COLLATION} (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
				);
			} finally {
				await db.end();
			}
		});

		afterAll(async () => {
			const admin = new SQL(PG_URL ?? "");
			try {
				await admin.unsafe(`DROP DATABASE IF EXISTS ${ND_DATABASE} WITH (FORCE)`);
			} finally {
				await admin.end();
			}
		});

		/**
		 * The fixture on the case-insensitive database, its session and parts tables made by hand before any store; with
		 * `partsIgnoreCase` false the parts table's `path` keeps the database's own collation, which compares exactly.
		 */
		async function openNdDb(partsIgnoreCase = true): Promise<LeaseDb> {
			const db = await openLeaseDb("postgres", ndUrl());
			await db.sql(
				`CREATE TABLE ${db.table} (path TEXT COLLATE ${ND_COLLATION} PRIMARY KEY, content TEXT NOT NULL, ` +
					"mtime_ms BIGINT NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT, byte_len BIGINT)",
			);
			await db.sql(
				`CREATE TABLE ${db.table}_parts (path TEXT${partsIgnoreCase ? ` COLLATE ${ND_COLLATION}` : ""} NOT NULL, ` +
					"start_offset BIGINT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (path, start_offset))",
			);
			return db;
		}

		for (const live of [true, false]) {
			const when = live ? "while that claim is held" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a write against its size of a path another store creates and claims in another letter case after the write read it, ${when}`, async () => {
				// If this regresses, a write of `CURRENT.jsonl` against its size overwrites `current.jsonl`, which the table
				// finds equal and which another store created, claimed and wrote its header to after the write read the
				// path: the check of the row the size read found must read the id row of the path as the table keeps it.
				await using db = await openNdDb();
				const id = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const asked = path.join(dir, "CURRENT.jsonl");
				const kept = path.join(dir, "current.jsonl");
				const held = transcript(id, "held");
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = writeGate(client);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				// The writer's own file, of the size the holder's will have, then deleted by another client.
				await writer.writeText(asked, "x".repeat(Buffer.byteLength(held)));
				await writer.drain();
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [asked]);
				const holder = await db.open({ lease: STILL });
				const other = transcript(id, "else");
				gate.close();
				// A queued write the claim fence refused is no drain error (its caller republishes the entries): the
				// confirmation of its path reports it.
				expect(writer.confirmWrites).toBeFunction();
				const writing = thrown(async () => {
					writer.writeTextSync(asked, other, { expectedSize: Buffer.byteLength(held) });
					await writer.confirmWrites?.(asked);
					await writer.drain();
				});
				let release: (() => void) | null | undefined;
				try {
					// The write read no row at the path, and its transaction has not started.
					const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(id, kept);
					expect(release).toBeFunction();
					await holder.writeText(kept, held);
					await holder.drain();
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
				} finally {
					gate.open();
				}
				const { name, sessionId } = outcomeOf(await writing);
				expect({ name, sessionId, kept: await db.paths(), content: (await db.row(kept))?.content }).toEqual(
					live
						? { name: "SessionLeaseLostError", sessionId: id, kept: [kept], content: held }
						: { name: undefined, sessionId: undefined, kept: [kept], content: other },
				);
				release?.();
			}, 60_000);
		}

		for (const live of [true, false]) {
			const when = live ? "while that claim is held" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a write against its size of a file whose header another store writes through another letter case of its path after the write read it, ${when}`, async () => {
				// If this regresses, a write of `current.jsonl` against its size overwrites the file once another store
				// claimed it and wrote its header through `CURRENT.jsonl`: the table keeps the row as `current.jsonl`, and
				// the id row keeps `CURRENT.jsonl`, the spelling its writer gave. The write's check must find the id rows
				// of the row's key in every spelling the table finds equal to it.
				await using db = await openNdDb();
				const id = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const kept = path.join(dir, "current.jsonl");
				const alias = path.join(dir, "CURRENT.jsonl");
				const held = transcript(id, "held");
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = writeGate(client);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				// A file with no header, of the size the holder's will have: it has no id row.
				await writer.writeText(kept, "x".repeat(Buffer.byteLength(held)));
				await writer.drain();
				const holder = await db.open({ lease: STILL });
				const other = transcript(id, "else");
				gate.close();
				expect(writer.confirmWrites).toBeFunction();
				const writing = thrown(async () => {
					writer.writeTextSync(kept, other, { expectedSize: Buffer.byteLength(held) });
					await writer.confirmWrites?.(kept);
					await writer.drain();
				});
				let release: (() => void) | null | undefined;
				try {
					// The write read the row and no id row for it, and its transaction has not started.
					const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(id, alias);
					expect(release).toBeFunction();
					await holder.writeText(alias, held);
					await holder.drain();
					// The table kept the row's key, and the id row the holder's spelling.
					const ids = await db.sql(`SELECT path FROM ${db.table}_ids`);
					expect({ kept: await db.paths(), ids }).toEqual({ kept: [kept], ids: [{ path: alias }] });
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
				} finally {
					gate.open();
				}
				const { name, sessionId } = outcomeOf(await writing);
				expect({ name, sessionId, kept: await db.paths(), content: (await db.row(kept))?.content }).toEqual(
					live
						? { name: "SessionLeaseLostError", sessionId: id, kept: [kept], content: held }
						: { name: undefined, sessionId: undefined, kept: [kept], content: other },
				);
				release?.();
			}, 60_000);
		}

		it("replaces, in a rename, a destination the table keeps in another letter case, with its id rows and references", async () => {
			// If this regresses, renaming a session over `CURRENT.jsonl` fails once the table keeps that file as
			// `current.jsonl` (its UPDATE meets that row on the primary key at every attempt), or leaves an id row
			// naming the session the rename replaced under a spelling of that key, or the replaced file's reference
			// under the spelling the table kept: the rename must find the destination its lock took by the table's
			// own comparison, delete that key's id rows whatever their spelling, and delete its references under the
			// spelling the table kept as well as the one the rename asked for.
			await using db = await openNdDb();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const source = path.join(dir, "source.jsonl");
			const asked = path.join(dir, "CURRENT.jsonl");
			const kept = path.join(dir, "current.jsonl");
			const store = await db.open({ lease: STILL });
			// A session nobody holds now, and a file with no header.
			const replaced = crypto.randomUUID();
			await store.writeText(kept, transcript(replaced, "replaced"));
			await store.writeText(source, "moved\n");
			await store.drain();
			// An id row a writer of `Current.jsonl` left, and a reference of the file under the spelling the table kept.
			await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [
				path.join(dir, "Current.jsonl"),
				replaced,
			]);
			await db.sql(`INSERT INTO ${db.table}_refs (path, sha256) VALUES (@1, @2)`, [kept, "0".repeat(64)]);
			const { name } = outcomeOf(await thrown(() => store.rename(source, asked)));
			const ids = await db.sql(`SELECT path FROM ${db.table}_ids`);
			const refs = await db.sql(`SELECT path FROM ${db.table}_refs`);
			expect({ name, kept: await db.paths(), content: (await db.row(asked))?.content, ids, refs }).toEqual({
				name: undefined,
				kept: [asked],
				content: "moved\n",
				ids: [],
				refs: [],
			});
		}, 60_000);

		it("keeps, in a rename that changes only the letter case of a path, the id row a writer stored under a third spelling", async () => {
			// If this regresses, renaming `current.jsonl` to `CURRENT.jsonl`, which the table finds equal, deletes the
			// file's only id row, which a writer of `Current.jsonl` stored: the rename replaced no other file, so the
			// id rows of the key it keeps are the file's own, and none of them may go as a replaced file's.
			await using db = await openNdDb();
			const id = crypto.randomUUID();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const kept = path.join(dir, "current.jsonl");
			const asked = path.join(dir, "CURRENT.jsonl");
			const third = path.join(dir, "Current.jsonl");
			const store = await db.open({ lease: STILL });
			await store.writeText(kept, transcript(id, "held"));
			await store.drain();
			// The file's id row, under the spelling a writer of `Current.jsonl` gave.
			await db.sql(`UPDATE ${db.table}_ids SET path = @1 WHERE path = @2`, [third, kept]);
			expect(await db.sql(`SELECT path, session_id FROM ${db.table}_ids`)).toEqual([
				{ path: third, session_id: id },
			]);
			const { name } = outcomeOf(await thrown(() => store.renameNoReplace(kept, asked)));
			const ids = await db.sql(`SELECT path, session_id FROM ${db.table}_ids`);
			expect({ name, kept: await db.paths(), ids }).toEqual({
				name: undefined,
				kept: [asked],
				ids: [{ path: third, session_id: id }],
			});
		}, 60_000);

		// A session file's name gives its id only in the spelling `<time stamp>_<id>` with an upper-case `T` and `Z`; the
		// table finds the lower-case spelling equal to it.
		const NAMED_STAMP = "2026-11-17T00-00-00-000Z";
		const UNNAMED_STAMP = "2026-11-17t00-00-00-000z";

		for (const live of [true, false]) {
			for (const header of [true, false]) {
				const when = live ? "while another store holds that id" : "after its holder let it go";
				const what = header ? "a transcript" : "a file with no header";
				it(`${live ? "refuses" : "control: runs"} a write through a spelling whose name gives no id of ${what} the table keeps under a spelling whose name gives one, ${when}`, async () => {
					// If this regresses while held, a write of `…t…z_<id>.jsonl`, whose name gives no id, overwrites the file
					// the table keeps as `…T…Z_<id>.jsonl`, whose name gives `<id>`, held under that id: the write must fence
					// the ids the row its read answers names, its id row's and its spelling's, as the file it asked for.
					// If it takes two write transactions, its fences before the transaction missed that row's ids.
					await using db = await openNdDb();
					const id = crypto.randomUUID();
					const dir = path.join(db.dir.path(), "sessions", "-project-");
					const named = path.join(dir, `${NAMED_STAMP}_${id}.jsonl`);
					const asked = path.join(dir, `${UNNAMED_STAMP}_${id}.jsonl`);
					const held = header ? transcript(id, "held") : "no header\n";
					const holder = await db.open({ lease: STILL });
					let release = await holder.acquireSessionClaim?.(id, named);
					expect(release).toBeFunction();
					await holder.writeText(named, held);
					await holder.drain();
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
					let counter: WriteCounter | undefined;
					const writer = await db.open({
						lease: STILL,
						wrap: client => {
							counter = writeCounter(client);
							return counter.client;
						},
					});
					if (!counter) throw new Error("the writing store's client was not counted");
					counter.reset();
					const other = transcript(id, "else");
					let outcome: Outcome;
					try {
						outcome = outcomeOf(
							await thrown(async () => {
								writer.writeTextSync(asked, other);
								await writer.confirmWrites(asked);
								await writer.drain();
							}),
						);
					} finally {
						release?.();
					}
					expect({
						name: outcome.name,
						sessionId: outcome.sessionId,
						writes: counter.count(),
						kept: await db.paths(),
						content: (await db.row(named))?.content,
					}).toEqual(
						live
							? { name: "SessionLeaseLostError", sessionId: id, writes: 1, kept: [named], content: held }
							: { name: undefined, sessionId: undefined, writes: 1, kept: [named], content: other },
					);
				}, 60_000);
			}
		}

		for (const live of [true, false]) {
			const when = live ? "while that claim is held" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a write against its size of a path whose name gives no id, which another store creates and claims in a spelling whose name gives one after the write read it, ${when}`, async () => {
				// If this regresses while held, the write of `…t…z_<id>.jsonl` overwrites `…T…Z_<id>.jsonl`, which the
				// table finds equal and which another store created, claimed and wrote after the write read the path: the
				// check of the row a statement of the write found must read that row's ids, though the row's spelling
				// gives one, since the write's own spelling gave it no fence.
				await using db = await openNdDb();
				const id = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const named = path.join(dir, `${NAMED_STAMP}_${id}.jsonl`);
				const asked = path.join(dir, `${UNNAMED_STAMP}_${id}.jsonl`);
				const held = transcript(id, "held");
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = writeGate(client);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				// The writer's own file, of the size the holder's will have, then deleted by another client.
				await writer.writeText(asked, "x".repeat(Buffer.byteLength(held)));
				await writer.drain();
				await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [asked]);
				const holder = await db.open({ lease: STILL });
				const other = transcript(id, "else");
				gate.close();
				const writing = thrown(async () => {
					writer.writeTextSync(asked, other, { expectedSize: Buffer.byteLength(held) });
					await writer.confirmWrites(asked);
					await writer.drain();
				});
				let release: (() => void) | null | undefined;
				try {
					// The write read no row at the path, and its transaction has not started.
					const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(id, named);
					expect(release).toBeFunction();
					await holder.writeText(named, held);
					await holder.drain();
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
				} finally {
					gate.open();
				}
				const { name, sessionId } = outcomeOf(await writing);
				expect({ name, sessionId, kept: await db.paths(), content: (await db.row(named))?.content }).toEqual(
					live
						? { name: "SessionLeaseLostError", sessionId: id, kept: [named], content: held }
						: { name: undefined, sessionId: undefined, kept: [named], content: other },
				);
				release?.();
			}, 60_000);
		}

		for (const live of [true, false]) {
			const when = live ? "while that claim is held" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a write through a spelling whose name gives no id of a file kept under a spelling whose name gives one, whose header another session's holder writes after the write read it, ${when}`, async () => {
				// If this regresses while held, the write of `…t…z_<a>.jsonl` fences `<a>`, which the kept spelling
				// `…T…Z_<a>.jsonl` gives, and its lock skips that row as fenced, though the holder of `<b>` wrote `<b>`'s
				// header through `…t…z_<a>.jsonl` after the write read it: the write overwrites a file held under `<b>`.
				// The lock's check must read the ids of every row it took but one under a claim a fence checks.
				await using db = await openNdDb();
				const derived = crypto.randomUUID();
				const heldId = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const named = path.join(dir, `${NAMED_STAMP}_${derived}.jsonl`);
				const asked = path.join(dir, `${UNNAMED_STAMP}_${derived}.jsonl`);
				const creator = await db.open({ lease: STILL });
				await creator.writeText(named, "no header\n");
				await creator.drain();
				let gate: GatedClient | undefined;
				const writer = await db.open({
					lease: STILL,
					wrap: client => {
						gate = writeGate(client);
						return gate.client;
					},
				});
				if (!gate) throw new Error("the writing store's client was not gated");
				const holder = await db.open({ lease: STILL });
				const held = transcript(heldId, "held");
				const other = transcript(derived, "else");
				gate.close();
				const writing = thrown(async () => {
					writer.writeTextSync(asked, other);
					await writer.confirmWrites(asked);
					await writer.drain();
				});
				let release: (() => void) | null | undefined;
				try {
					// The write read the kept row and fenced `<a>`; its transaction has not started.
					const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
					expect(reached).toBe(true);
					release = await holder.acquireSessionClaim?.(heldId, asked);
					expect(release).toBeFunction();
					await holder.writeText(asked, held);
					await holder.drain();
					if (!live) {
						release?.();
						release = undefined;
						await holder.drain();
					}
				} finally {
					gate.open();
				}
				const { name, sessionId } = outcomeOf(await writing);
				expect({ name, sessionId, content: (await db.row(named))?.content }).toEqual(
					live
						? { name: "SessionLeaseLostError", sessionId: heldId, content: held }
						: { name: undefined, sessionId: undefined, content: other },
				);
				release?.();
			}, 60_000);
		}

		for (const live of [true, false]) {
			const when = live ? "while another store holds that session" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a rename, to a path whose name gives no id, through a spelling whose name gives none of a file kept under a spelling whose name gives one and whose id row names another session, ${when}`, async () => {
				// If this regresses while held, the rename of `…t…z_<a>.jsonl` to `moved.jsonl` (two paths whose names
				// give no id, read in one batch) fences `<a>`, which the kept spelling `…T…Z_<a>.jsonl` gives, and its
				// lock skips that row as fenced, though its id row names `<b>`, whose holder wrote the header through
				// `…t…z_<a>.jsonl`: the rename moves a file held under `<b>`. Its next attempt must fence every session
				// the lock found unchecked, `<b>` as well as `<a>`.
				await using db = await openNdDb();
				const derived = crypto.randomUUID();
				const heldId = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const named = path.join(dir, `${NAMED_STAMP}_${derived}.jsonl`);
				const asked = path.join(dir, `${UNNAMED_STAMP}_${derived}.jsonl`);
				const moved = path.join(dir, "moved.jsonl");
				const creator = await db.open({ lease: STILL });
				await creator.writeText(named, "no header\n");
				await creator.drain();
				// The mover writes through the spelling it renames, so that path is in its index (a rename needs the
				// source's entry); the table keeps the row's spelling, and no id row is written for a file with no header.
				const mover = await db.open({ lease: STILL });
				await mover.writeText(asked, "no header\n");
				await mover.drain();
				const holder = await db.open({ lease: STILL });
				let release = await holder.acquireSessionClaim?.(heldId, asked);
				expect(release).toBeFunction();
				await holder.writeText(asked, transcript(heldId, "held"));
				await holder.drain();
				if (!live) {
					release?.();
					release = undefined;
					await holder.drain();
				}
				let outcome: Outcome;
				try {
					outcome = outcomeOf(await thrown(() => mover.rename(asked, moved)));
				} finally {
					release?.();
				}
				expect({ name: outcome.name, sessionId: outcome.sessionId, kept: await db.paths() }).toEqual(
					live
						? { name: "SessionLeaseLostError", sessionId: heldId, kept: [named] }
						: { name: undefined, sessionId: undefined, kept: [moved] },
				);
			}, 60_000);
		}

		for (const live of [true, false]) {
			const when = live ? "while another store holds that session" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a delete of a session whose artifact directory keeps a file under a spelling whose name gives one id while its id row names another, written through a spelling whose name gives none, ${when}`, async () => {
				// If this regresses while held, the delete takes `current/…T…Z_<a>.jsonl` by the id its name gives, `<a>`,
				// though its id row names `<b>`, whose holder wrote it through `current/…t…z_<a>.jsonl`: the delete removes a
				// file held under `<b>`. Its lock must read the id rows of every row it takes, and its next attempt must
				// check `<b>` at that file (the id that file's name gives is `<a>`).
				await using db = await openNdDb();
				const derived = crypto.randomUUID();
				const heldId = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const session = path.join(dir, "current.jsonl");
				const named = path.join(dir, "current", `${NAMED_STAMP}_${derived}.jsonl`);
				const asked = path.join(dir, "current", `${UNNAMED_STAMP}_${derived}.jsonl`);
				const creator = await db.open({ lease: STILL });
				await creator.writeText(session, "no header\n");
				await creator.writeText(named, "no header\n");
				await creator.drain();
				const holder = await db.open({ lease: STILL });
				let release = await holder.acquireSessionClaim?.(heldId, asked);
				expect(release).toBeFunction();
				await holder.writeText(asked, transcript(heldId, "held"));
				await holder.drain();
				if (!live) {
					release?.();
					release = undefined;
					await holder.drain();
				}
				const remover = await db.open({ lease: STILL });
				let outcome: Outcome;
				try {
					outcome = outcomeOf(await thrown(() => remover.deleteSessionWithArtifacts(session)));
				} finally {
					release?.();
				}
				expect({ name: outcome.name, sessionId: outcome.sessionId, kept: (await db.paths()).sort() }).toEqual(
					live
						? { name: "SessionLeaseLostError", sessionId: heldId, kept: [session, named].sort() }
						: { name: undefined, sessionId: undefined, kept: [] },
				);
			}, 60_000);
		}

		it("runs both a rename that moves an alias's id row and a directory delete that puts that id row back, when PostgreSQL ends one as a deadlock victim", async () => {
			// If this regresses, the rename or the delete fails with 40P01. The delete took the orphan id row of
			// `s/Current.jsonl` and waits to put it back (its file was written meanwhile, as `s/current.jsonl`) for a
			// key-share lock of the session row the rename changed, while the rename waits to move that id row: the
			// store must run the victim's transaction again. Either order ends with the file and its id row at
			// `moved.jsonl`.
			await using db = await openNdDb();
			const id = crypto.randomUUID();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const session = path.join(dir, "s.jsonl");
			const alias = path.join(dir, "s", "Current.jsonl");
			const kept = path.join(dir, "s", "current.jsonl");
			const moved = path.join(dir, "moved.jsonl");
			const creator = await db.open({ lease: STILL });
			await creator.writeText(session, "no header\n");
			await creator.drain();
			await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [alias, id]);
			let removing: StatementGate | undefined;
			const remover = await db.open({
				lease: STILL,
				wrap: client => {
					removing = statementGate(client, /FOR KEY SHARE\) ON CONFLICT/);
					return removing.client;
				},
			});
			let moving: StatementGate | undefined;
			const mover = await db.open({
				lease: STILL,
				wrap: client => {
					moving = statementGate(client, undefined);
					return moving.client;
				},
			});
			if (!removing || !moving) throw new Error("the stores' clients were not wrapped");
			const deleting = thrown(() => remover.deleteSessionWithArtifacts(session));
			// The delete took the orphan id row and is about to put it back; its transaction is open.
			const reached = await Promise.race([removing.reached.then(() => true), deleting.then(() => false)]);
			expect(reached).toBe(true);
			let renaming: Promise<unknown> | undefined;
			try {
				await mover.writeText(kept, "no header\n");
				await mover.drain();
				renaming = thrown(() => mover.rename(kept, moved));
				// The rename changed the session row's key and waits for the id row the delete holds.
				let waiting = 0;
				for (let look = 0; look < 200 && waiting === 0; look++) {
					await Bun.sleep(25);
					const [row] = await db.sql(
						"SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' " +
							`AND query LIKE '%${db.table}_ids%'`,
					);
					waiting = Number(row?.n ?? 0);
				}
				expect(waiting).toBe(1);
			} finally {
				removing.open();
			}
			const outcomes = [outcomeOf(await deleting).name, outcomeOf(await renaming).name];
			expect({
				outcomes,
				deadlocks: removing.deadlocks + moving.deadlocks,
				kept: await db.paths(),
				ids: await db.sql(`SELECT path, session_id FROM ${db.table}_ids`),
			}).toEqual({
				outcomes: [undefined, undefined],
				deadlocks: 1,
				kept: [moved],
				ids: [{ path: moved, session_id: id }],
			});
		}, 60_000);

		for (const live of [true, false]) {
			const when = live ? "while another store holds it there" : "after its holder let it go";
			it(`${live ? "refuses" : "control: runs"} a write of a file renamed from a path whose id row keeps another spelling of that path, ${when}`, async () => {
				// If this regresses while held, a rename of `current.jsonl`, whose header a store with a claim wrote
				// through `CURRENT.jsonl` (the id row keeps that spelling), leaves the id row behind, so no lease is found
				// for the file at its new path and another store overwrites it there: the rename must move the id rows
				// of the source's key in every spelling the table finds equal to it.
				await using db = await openNdDb();
				const id = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const kept = path.join(dir, "current.jsonl");
				const alias = path.join(dir, "CURRENT.jsonl");
				const moved = path.join(dir, "moved.jsonl");
				const held = transcript(id, "held");
				const store = await db.open({ lease: STILL });
				await store.writeText(kept, "x");
				await store.drain();
				const holder = await db.open({ lease: STILL });
				const first = await holder.acquireSessionClaim?.(id, alias);
				expect(first).toBeFunction();
				await holder.writeText(alias, held);
				await holder.drain();
				first?.();
				await holder.drain();
				expect({ kept: await db.paths(), ids: await db.sql(`SELECT path FROM ${db.table}_ids`) }).toEqual({
					kept: [kept],
					ids: [{ path: alias }],
				});
				expect(outcomeOf(await thrown(() => store.rename(kept, moved))).name).toBeUndefined();
				const release = live ? await holder.acquireSessionClaim?.(id, moved) : undefined;
				if (live) expect(release).toBeFunction();
				const writer = await db.open({ lease: STILL });
				const other = transcript(id, "else");
				let outcome: Outcome;
				try {
					outcome = outcomeOf(
						await thrown(async () => {
							writer.writeTextSync(moved, other);
							await writer.confirmWrites(moved);
							await writer.drain();
						}),
					);
				} finally {
					release?.();
				}
				expect({
					name: outcome.name,
					sessionId: outcome.sessionId,
					kept: await db.paths(),
					content: (await db.row(moved))?.content,
				}).toEqual(
					live
						? { name: "SessionLeaseLostError", sessionId: id, kept: [moved], content: held }
						: { name: undefined, sessionId: undefined, kept: [moved], content: other },
				);
			}, 60_000);
		}

		it("refuses a rename of a file whose key holds id rows of two sessions in two spellings, changing nothing", async () => {
			// If this regresses, the rename moves one of the two id rows to the new path and leaves the other's session
			// with no id row there, so a write of the new path no longer checks that lease: the id table keeps one row
			// per path, and each session an id row of the key names counts.
			await using db = await openNdDb();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const kept = path.join(dir, "current.jsonl");
			const alias = path.join(dir, "CURRENT.jsonl");
			const moved = path.join(dir, "moved.jsonl");
			const store = await db.open({ lease: STILL });
			await store.writeText(kept, "no header\n");
			await store.drain();
			const [first, second] = [crypto.randomUUID(), crypto.randomUUID()].sort();
			await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2), (@3, @4)`, [
				kept,
				first,
				alias,
				second,
			]);
			const outcome = await thrown(() => store.rename(kept, moved));
			expect({
				name: outcomeOf(outcome).name,
				sessionIds: (outcome as { sessionIds?: readonly string[] } | undefined)?.sessionIds,
				kept: await db.paths(),
				ids: await db.sql(`SELECT path, session_id FROM ${db.table}_ids ORDER BY path COLLATE "C"`),
			}).toEqual({
				name: "SessionRenameIdRowsError",
				sessionIds: [first, second],
				kept: [kept],
				ids: [
					{ path: alias, session_id: second },
					{ path: kept, session_id: first },
				],
			});
		}, 60_000);

		it("control: renames a file whose key holds id rows of one session in two spellings, with that session's id row", async () => {
			// If this regresses, the row above passes for a rename that refuses whatever the id rows name.
			await using db = await openNdDb();
			const id = crypto.randomUUID();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const kept = path.join(dir, "current.jsonl");
			const alias = path.join(dir, "CURRENT.jsonl");
			const moved = path.join(dir, "moved.jsonl");
			const store = await db.open({ lease: STILL });
			await store.writeText(kept, "no header\n");
			await store.drain();
			await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2), (@3, @2)`, [kept, id, alias]);
			const { name } = outcomeOf(await thrown(() => store.rename(kept, moved)));
			const ids = await db.sql(`SELECT path, session_id FROM ${db.table}_ids`);
			expect({ name, kept: await db.paths(), at: ids.filter(row => row.path === moved) }).toEqual({
				name: undefined,
				kept: [moved],
				at: [{ path: moved, session_id: id }],
			});
		}, 60_000);

		for (const live of [true, false]) {
			const when = live ? "while another file holds that header's id" : "after that file's holder let it go";
			it(`${live ? "refuses" : "control: runs"} a write of a file with no header whose earlier header a writer of another spelling gave, ${when}`, async () => {
				// If this regresses while held, a fence dropped an id row because the file's header does not name its id:
				// the store cannot read the header by the key reliably (see the row on an exact parts table), so every id
				// row counts, and this row pins the cost, a refusal and never an overwrite. A rewrite of `current.jsonl`
				// deletes the id row of its own spelling alone, so the key keeps the row `Current.jsonl`'s writer left.
				// If the control regresses, the refusal outlives the lease of the session that row names.
				await using db = await openNdDb();
				const id = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const kept = path.join(dir, "current.jsonl");
				const third = path.join(dir, "Current.jsonl");
				const store = await db.open({ lease: STILL });
				await store.writeText(kept, "no header\n");
				await store.drain();
				// Another store gives the file A's header through `Current.jsonl`, then this one rewrites it with none.
				const other = await db.open({ lease: STILL });
				await other.writeText(third, transcript(id, "held"));
				await other.drain();
				expect(await db.sql(`SELECT path FROM ${db.table}_ids`)).toEqual([{ path: third }]);
				await store.writeText(kept, "still no header\n");
				await store.drain();
				// A session under A that a store holds in another file.
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, path.join(dir, "elsewhere.jsonl"));
				expect(release).toBeFunction();
				if (!live) {
					release?.();
					await holder.drain();
				}
				try {
					const { name, sessionId } = outcomeOf(
						await thrown(async () => {
							store.writeTextSync(kept, "written\n");
							await store.confirmWrites(kept);
							await store.drain();
						}),
					);
					const ids = await db.sql(`SELECT path FROM ${db.table}_ids`);
					expect({ name, sessionId, content: (await db.row(kept))?.content, ids }).toEqual(
						live
							? {
									name: "SessionLeaseLostError",
									sessionId: id,
									content: "still no header\n",
									ids: [{ path: third }],
								}
							: { name: undefined, sessionId: undefined, content: "written\n", ids: [{ path: third }] },
					);
				} finally {
					if (live) release?.();
				}
			}, 60_000);

			it(`${live ? "refuses" : "control: runs"} a write of a file whose id row under the key's own spelling a rewrite through another spelling left, ${when}`, async () => {
				// If this regresses while held, a fence dropped an id row because the file's header does not name its id;
				// every id row counts, and this row pins the cost, a refusal and never an overwrite. A rewrite through
				// `Current.jsonl` deletes the id row of its own spelling alone, so the row under the key's spelling still
				// names A. If the control regresses, the refusal outlives the lease of the session that row names.
				await using db = await openNdDb();
				const id = crypto.randomUUID();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const kept = path.join(dir, "current.jsonl");
				const third = path.join(dir, "Current.jsonl");
				const store = await db.open({ lease: STILL });
				await store.writeText(kept, transcript(id, "held"));
				await store.drain();
				// Another store rewrites the file with no header through `Current.jsonl`.
				const other = await db.open({ lease: STILL });
				await other.writeText(third, "no header\n");
				await other.drain();
				expect(await db.sql(`SELECT path, session_id FROM ${db.table}_ids`)).toEqual([
					{ path: kept, session_id: id },
				]);
				// A session under A that a store holds in another file.
				const holder = await db.open({ lease: STILL });
				const release = await holder.acquireSessionClaim?.(id, path.join(dir, "elsewhere.jsonl"));
				expect(release).toBeFunction();
				if (!live) {
					release?.();
					await holder.drain();
				}
				try {
					const { name, sessionId } = outcomeOf(
						await thrown(async () => {
							store.writeTextSync(kept, "written\n");
							await store.confirmWrites(kept);
							await store.drain();
						}),
					);
					const ids = await db.sql(`SELECT path FROM ${db.table}_ids`);
					expect({ name, sessionId, content: (await db.row(kept))?.content, ids }).toEqual(
						live
							? { name: "SessionLeaseLostError", sessionId: id, content: "no header\n", ids: [{ path: kept }] }
							: { name: undefined, sessionId: undefined, content: "written\n", ids: [] },
					);
				} finally {
					if (live) release?.();
				}
			}, 60_000);
		}

		it("refuses a write of a file whose header another store appended through another letter case, where the parts table compares paths exactly", async () => {
			// If this regresses, a write of `CURRENT.jsonl` overwrites a file another store holds: its header is in a part
			// the holder appended through `CURRENT.jsonl`, which a parts table that compares paths exactly keeps under that
			// spelling, while the session row keeps `current.jsonl`. A read of the header by the row's key misses that
			// part, so no fence may drop the id row on what such a read finds.
			await using db = await openNdDb(false);
			const id = crypto.randomUUID();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const kept = path.join(dir, "current.jsonl");
			const alias = path.join(dir, "CURRENT.jsonl");
			const held = transcript(id, "held");
			const store = await db.open({ lease: STILL });
			// An empty file: it has no header and no id row.
			await store.writeText(kept, "");
			await store.drain();
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(id, alias);
			expect(release).toBeFunction();
			try {
				const writer = holder.openWriter(alias);
				try {
					await writer.append(held);
				} finally {
					await writer.close();
				}
				await holder.drain();
				// The table kept the row's key; the part and the id row keep the holder's spelling.
				const parts = await db.sql(`SELECT path FROM ${db.table}_parts`);
				const ids = await db.sql(`SELECT path FROM ${db.table}_ids`);
				expect({ kept: await db.paths(), parts, ids }).toEqual({
					kept: [kept],
					parts: [{ path: alias }],
					ids: [{ path: alias }],
				});
				const { name, sessionId } = outcomeOf(
					await thrown(async () => {
						store.writeTextSync(alias, transcript(id, "else"));
						await store.confirmWrites(alias);
						await store.drain();
					}),
				);
				expect({ name, sessionId, parts: await db.sql(`SELECT path FROM ${db.table}_parts`) }).toEqual({
					name: "SessionLeaseLostError",
					sessionId: id,
					parts: [{ path: alias }],
				});
			} finally {
				release?.();
			}
		}, 60_000);

		it("refuses a write of a file whose header another store wrote through another letter case over an older part of the same length, where the parts table compares paths exactly", async () => {
			// If this regresses, a write of `CURRENT.jsonl` overwrites a file another store holds: the holder's full write
			// through `CURRENT.jsonl` keeps its parts under that spelling, and an older part of the same length stays
			// under `current.jsonl`, the session row's key. A read of the header by the key finds that older part whole,
			// with no header, so no fence may drop the id row on what such a read finds.
			await using db = await openNdDb(false);
			const id = crypto.randomUUID();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const kept = path.join(dir, "current.jsonl");
			const alias = path.join(dir, "CURRENT.jsonl");
			const held = transcript(id, "held");
			const store = await db.open({ lease: STILL });
			// A file with no header, of the size the holder's will have: it has no id row.
			await store.writeText(kept, "x".repeat(Buffer.byteLength(held)));
			await store.drain();
			const holder = await db.open({ lease: STILL });
			const release = await holder.acquireSessionClaim?.(id, alias);
			expect(release).toBeFunction();
			try {
				await holder.writeText(alias, held);
				await holder.drain();
				expect({ kept: await db.paths(), ids: await db.sql(`SELECT path FROM ${db.table}_ids`) }).toEqual({
					kept: [kept],
					ids: [{ path: alias }],
				});
				const parts = await db.sql(`SELECT path, start_offset FROM ${db.table}_parts ORDER BY path, start_offset`);
				const { name, sessionId } = outcomeOf(
					await thrown(async () => {
						store.writeTextSync(alias, transcript(id, "else"));
						await store.confirmWrites(alias);
						await store.drain();
					}),
				);
				expect({
					name,
					sessionId,
					parts: await db.sql(`SELECT path, start_offset FROM ${db.table}_parts ORDER BY path, start_offset`),
				}).toEqual({ name: "SessionLeaseLostError", sessionId: id, parts });
			} finally {
				release?.();
			}
		}, 60_000);

		for (const held of [true, false]) {
			it(`${held ? "refuses" : "writes"} a file whose key holds id rows of six sessions under six spellings, none its header's, ${held ? "one of them held" : "none of them held"}`, async () => {
				// If this regresses, the write fails with SessionLeaseFenceTimeoutError: a fence kept one id per file, and
				// each attempt's lock found a session it had not checked, more than its attempts allow; or, where one of
				// the sessions is held, the write goes through; or it takes a second attempt, its fences before the
				// transaction having dropped rows the lock then found. Every id row counts, and one attempt checks them all.
				await using db = await openNdDb();
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const kept = path.join(dir, "current.jsonl");
				let counter: WriteCounter | undefined;
				const store = await db.open({
					lease: STILL,
					wrap: client => {
						counter = writeCounter(client);
						return counter.client;
					},
				});
				if (!counter) throw new Error("the writing store's client was not counted");
				await store.writeText(kept, "no header\n");
				await store.drain();
				// Id rows an older build left, one per spelling its writers gave.
				const stale = ["current", "Current", "CUrrent", "CURrent", "CURRent", "CURREnt"].map(name => ({
					file: path.join(dir, `${name}.jsonl`),
					id: crypto.randomUUID(),
				}));
				for (const { file, id } of stale) {
					await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [file, id]);
				}
				// A session one of them names, which a store holds in another file.
				const holder = await db.open({ lease: STILL });
				const release = held
					? await holder.acquireSessionClaim?.(stale[3].id, path.join(dir, "elsewhere.jsonl"))
					: undefined;
				if (held) expect(release).toBeFunction();
				const id = crypto.randomUUID();
				counter.reset();
				let outcome: Outcome;
				try {
					outcome = outcomeOf(
						await thrown(async () => {
							store.writeTextSync(kept, transcript(id, "written"));
							await store.confirmWrites(kept);
							await store.drain();
						}),
					);
				} finally {
					release?.();
				}
				const writes = counter.count();
				const ids = await db.sql(`SELECT path, session_id FROM ${db.table}_ids`);
				expect({
					name: outcome.name,
					sessionId: outcome.sessionId,
					writes,
					content: (await db.row(kept))?.content,
					count: ids.length,
					own: ids.filter(row => row.path === kept),
				}).toEqual(
					held
						? {
								name: "SessionLeaseLostError",
								sessionId: stale[3].id,
								writes: 1,
								content: "no header\n",
								count: 6,
								own: [{ path: kept, session_id: stale[0].id }],
							}
						: {
								name: undefined,
								sessionId: undefined,
								writes: 1,
								content: transcript(id, "written"),
								count: 6,
								own: [{ path: kept, session_id: id }],
							},
				);
			}, 60_000);
		}

		it("writes a file whose key gains id rows of six sessions under six spellings after the write read it, none of them held", async () => {
			// If this regresses, the write fails with SessionLeaseFenceTimeoutError: the sessions its lock found that it
			// had not checked were added one per file at each attempt, and six need more attempts than a write has. The
			// next attempt must check every session the lock found.
			await using db = await openNdDb();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const kept = path.join(dir, "current.jsonl");
			let gate: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					gate = writeGate(client);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the writing store's client was not gated");
			await store.writeText(kept, "no header\n");
			await store.drain();
			const id = crypto.randomUUID();
			gate.close();
			const writing = thrown(async () => {
				store.writeTextSync(kept, transcript(id, "written"));
				await store.confirmWrites(kept);
				await store.drain();
			});
			try {
				// The write read the file and no id row for it, and its transaction has not started.
				const reached = await Promise.race([gate.paused().then(() => true), writing.then(() => false)]);
				expect(reached).toBe(true);
				for (const name of ["current", "Current", "CUrrent", "CURrent", "CURRent", "CURREnt"]) {
					await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [
						path.join(dir, `${name}.jsonl`),
						crypto.randomUUID(),
					]);
				}
			} finally {
				gate.open();
			}
			const { name } = outcomeOf(await writing);
			const ids = await db.sql(`SELECT path, session_id FROM ${db.table}_ids`);
			expect({
				name,
				content: (await db.row(kept))?.content,
				count: ids.length,
				own: ids.filter(row => row.path === kept),
			}).toEqual({
				name: undefined,
				content: transcript(id, "written"),
				count: 6,
				own: [{ path: kept, session_id: id }],
			});
		}, 60_000);

		it("deletes a file whose key gains id rows of two sessions under two spellings after the delete read it, neither of them held", async () => {
			// If this regresses, the delete fails with SessionLeaseFenceTimeoutError: each attempt kept one session per
			// file of those its lock found unchecked, the other one, so the two took turns until its attempts ran out.
			// The next attempt must check every session the lock found.
			await using db = await openNdDb();
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const kept = path.join(dir, "current.jsonl");
			const writer = await db.open({ lease: STILL });
			await writer.writeText(kept, "no header\n");
			await writer.drain();
			let gate: GatedClient | undefined;
			const deleter = await db.open({
				lease: STILL,
				wrap: client => {
					gate = writeGate(client);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the deleting store's client was not gated");
			gate.close();
			const deleting = thrown(() => deleter.deleteSessionWithArtifacts(kept));
			try {
				// The delete read the file and no id row for it, and its transaction has not started.
				const reached = await Promise.race([gate.paused().then(() => true), deleting.then(() => false)]);
				expect(reached).toBe(true);
				for (const name of ["Current", "CURRENT"]) {
					await db.sql(`INSERT INTO ${db.table}_ids (path, session_id) VALUES (@1, @2)`, [
						path.join(dir, `${name}.jsonl`),
						crypto.randomUUID(),
					]);
				}
			} finally {
				gate.open();
			}
			expect({ name: outcomeOf(await deleting).name, kept: await db.paths() }).toEqual({
				name: undefined,
				kept: [],
			});
		}, 60_000);
	},
);
