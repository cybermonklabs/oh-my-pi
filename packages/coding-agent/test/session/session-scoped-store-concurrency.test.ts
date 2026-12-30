/**
 * A key-indexed store under another store's commits and lease takeovers: an open by path or a switch to a file another
 * store committed into a loaded directory opens it as stored; after the last hold of a path goes, a synchronous call
 * on it throws naming it, never answering absent; a session stored outside the loaded directory is on disk and
 * confirmed after its close; a canonical prefix finds a role-directory file whose id row is missing; a lease taken
 * over while a load is held loses no turn. SQLite always; PostgreSQL (a UTF8 database, a C-collation one, and the
 * UTF8 one with the store's C path index dropped), MariaDB and Redis where `OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_POSTGRES_C_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name throwaway servers. The lease
 * takeovers run on the stores whose claim is a lease row (`ROW_LEASE_BACKENDS`). Each case logs one line, then
 * asserts.
 */
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, nextTurn } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, transcript, until } from "./sql-session-lease-fixture";

const X = "01a1f800-1111-7000-8000-0000000000a1";
const OTHER = "02b2e900-2222-7000-8000-0000000000b2";
const configs = [
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "postgres-c", url: process.env.OMP_TEST_SQL_POSTGRES_C_URL },
	{ kind: "postgres-no-c", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
].filter(c => c.url);
type Config = (typeof configs)[number];
const name = (id: string, n = 1) => `2026-12-05T00-00-0${n}-000Z_${id}.jsonl`;
const turn = (m: SessionManager, text: string) => {
	m.appendMessage({ role: "user", content: text, timestamp: 1 });
	m.appendMessage(assistant(`${text} reply`));
};
/** The id the session header of `text` names (the first record whose type is "session"). */
const headerId = (text: string): string | undefined => {
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const record = JSON.parse(line) as { type?: string; id?: string };
		if (record.type === "session") return record.id;
	}
	return undefined;
};
const describeError = (err: unknown): string =>
	`${(err as Error)?.name}: ${String((err as Error)?.message ?? err).slice(0, 220)}`;

/**
 * Three stores on one database or Redis prefix: a writer, the reader under test and a checker. Each resource's
 * release is registered as it is taken, so a setup that fails part way gives back what it took (its temp directory,
 * its database or Redis client and the agent directory), and `close()` gives back everything, the managers first.
 */
async function world(c: Config, claims = false) {
	await using setup = new AsyncDisposableStack();
	const temp = TempDir.createSync("@rv3-opus-");
	setup.defer(() => temp.removeSync());
	useAgentDir(setup, temp.join("agent"));
	const cwd = temp.join("role");
	fs.mkdirSync(cwd, { recursive: true });
	const adapter = c.kind.startsWith("postgres") ? "postgres" : (c.kind as "sqlite" | "mysql" | "redis");
	const db = adapter === "redis" ? undefined : await openLeaseDb(adapter, c.url!);
	if (db) setup.use(db);
	const redis = adapter === "redis" ? new RedisClient(c.url!) : undefined;
	const prefix = `rv3-opus:${crypto.randomUUID()}:`;
	if (redis)
		setup.defer(async () => {
			try {
				const keys = (await redis.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length) await redis.send("DEL", keys);
			} finally {
				redis.close();
			}
		});
	const open = async (withClaims = claims): Promise<SessionStorage> =>
		db
			? await db.open({ claims: withClaims, load: false, lease: STILL })
			: await RedisSessionStorage.create({ client: redis!, prefix });
	const writer = await open(false);
	if (c.kind === "postgres-no-c") await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
	const reader = await open();
	const checker = await open(false);
	const dir = SessionManager.getDefaultSessionDir(cwd, undefined, reader);
	const managers: SessionManager[] = [];
	setup.defer(async () => {
		for (const m of managers) await m.close().catch(() => undefined);
	});
	const cleanup = setup.move();
	return {
		temp,
		cwd,
		dir,
		db,
		open,
		writer,
		reader,
		checker,
		managers,
		async put(file: string, id: string, text: string): Promise<string> {
			await writer.writeText(file, transcript(id, text, cwd));
			await writer.drain();
			return file;
		},
		async close(): Promise<void> {
			await cleanup.disposeAsync();
		},
	};
}

for (const c of configs) {
	describe(c.kind, () => {
		for (const [mode, strict] of [
			["dir", false],
			["whole", false],
			["dir", true],
		] as const) {
			test(`an open by path of a file another store committed into a ${mode} load opens it and keeps its bytes${strict ? " (throwIfMissing)" : ""}`, async () => {
				const w = await world(c);
				try {
					const file = path.join(w.dir, name(X));
					if (mode === "dir") await w.reader.load?.({ dirs: [w.dir] });
					else await w.reader.refresh?.();
					const loadedBefore = w.reader.isLoaded?.(file);
					await w.put(file, X, "committed turn");
					let syncAnswer: unknown;
					try {
						syncAnswer = w.reader.existsSync(file);
					} catch (err) {
						syncAnswer = describeError(err);
					}
					let id: string | undefined;
					let error: string | undefined;
					try {
						const m = await SessionManager.open(file, undefined, w.reader, {
							suppressBreadcrumb: true,
							throwIfMissing: strict,
						});
						w.managers.push(m);
						id = m.getSessionId();
						turn(m, "after open");
						await m.flush();
					} catch (err) {
						error = describeError(err);
					}
					await w.checker.refresh?.({ paths: [file] });
					const stored = (await w.checker.exists(file)) ? await w.checker.readText(file) : "";
					const result = {
						loadedBefore,
						syncAnswer,
						id,
						error,
						storedHeader: headerId(stored),
						committedKept: stored.includes("committed turn"),
						afterOpenStored: stored.includes("after open reply"),
					};
					console.log("STALE_OPEN_BY_PATH", c.kind, mode, strict ? "strict" : "lenient", JSON.stringify(result));
					expect(result.storedHeader).toBe(X);
					expect(result.committedKept).toBe(true);
					expect(result.error).toBeUndefined();
					expect(result.id).toBe(X);
					expect(result.afterOpenStored).toBe(true);
				} finally {
					await w.close();
				}
			});
		}

		test("a switch to a file another store committed into a loaded directory opens it", async () => {
			const w = await world(c);
			try {
				const start = await w.put(path.join(w.dir, name(OTHER)), OTHER, "start turn");
				await w.reader.load?.({ dirs: [w.dir] });
				const m = await SessionManager.open(start, undefined, w.reader, { suppressBreadcrumb: true });
				w.managers.push(m);
				const file = await w.put(path.join(w.dir, name(X, 2)), X, "committed turn");
				let error: string | undefined;
				try {
					await m.setSessionFile(file);
					turn(m, "after switch");
					await m.flush();
				} catch (err) {
					error = describeError(err);
				}
				await w.checker.refresh?.({ paths: [file] });
				const stored = (await w.checker.exists(file)) ? await w.checker.readText(file) : "";
				const result = {
					id: m.getSessionId(),
					error,
					storedHeader: headerId(stored),
					committedKept: stored.includes("committed turn"),
					afterSwitchStored: stored.includes("after switch reply"),
				};
				console.log("STALE_SWITCH", c.kind, JSON.stringify(result));
				expect(result.error).toBeUndefined();
				expect(result.id).toBe(X);
				expect(result.storedHeader).toBe(X);
				expect(result.committedKept).toBe(true);
				expect(result.afterSwitchStored).toBe(true);
			} finally {
				await w.close();
			}
		});

		test("after the last hold of a path goes, a synchronous call on it throws naming it and never answers absent", async () => {
			const w = await world(c);
			try {
				const file = await w.put(path.join(w.dir, name(X)), X, "committed turn");
				const m = await SessionManager.open(file, undefined, w.reader, { suppressBreadcrumb: true });
				turn(m, "before close");
				await m.flush();
				await m.close();
				const loaded = w.reader.isLoaded?.(file);
				let syncAnswer: unknown;
				try {
					syncAnswer = w.reader.existsSync(file);
				} catch (err) {
					syncAnswer = describeError(err);
				}
				const asyncAnswer = await w.reader.exists(file);
				let statAfterReload: number | string;
				try {
					statAfterReload = w.reader.statSync(file).size;
				} catch (err) {
					statAfterReload = describeError(err);
				}
				const result = { loaded, syncAnswer, asyncAnswer, statAfterReload };
				console.log("RELEASED_SYNC", c.kind, JSON.stringify(result));
				expect(result.syncAnswer === false).toBe(false);
				if (result.loaded === false) expect(String(result.syncAnswer)).toContain(file);
				expect(result.asyncAnswer).toBe(true);
				expect(typeof result.statAfterReload).toBe("number");
			} finally {
				await w.close();
			}
		});

		for (const how of ["open-elsewhere-dir", "create-elsewhere-dir"] as const) {
			test(`isSessionOnDisk and isSessionConfirmedOnDisk after close of a session stored outside the loaded directory (${how})`, async () => {
				const w = await world(c);
				try {
					await w.reader.load?.({ dirs: [w.dir] });
					const elsewhere = path.join(w.temp.path(), "other-project-dir");
					let m: SessionManager;
					if (how === "open-elsewhere-dir") {
						const file = await w.put(path.join(elsewhere, name(X)), X, "committed turn");
						m = await SessionManager.open(file, undefined, w.reader, { suppressBreadcrumb: true });
					} else {
						m = SessionManager.create(w.cwd, elsewhere, w.reader, { suppressBreadcrumb: true });
					}
					turn(m, "a turn");
					await m.flush();
					const file = m.getSessionFile()!;
					const before = { onDisk: await m.isSessionOnDisk(), confirmed: await m.isSessionConfirmedOnDisk() };
					await m.close();
					const after = {
						onDisk: await m.isSessionOnDisk(),
						confirmed: await m.isSessionConfirmedOnDisk(),
						loaded: w.reader.isLoaded?.(file),
					};
					await w.checker.refresh?.({ paths: [file] });
					const stored =
						(await w.checker.exists(file)) && (await w.checker.readText(file)).includes("a turn reply");
					console.log("ON_DISK_AFTER_CLOSE", c.kind, how, JSON.stringify({ before, after, stored }));
					expect(stored).toBe(true);
					expect(before.onDisk).toBe(true);
					// The flush returned only once the store acknowledged the turn, so the confirmed answer agrees.
					expect(before.confirmed).toBe(true);
					expect(after.onDisk).toBe(true);
					// After the close the store is read for the answer, and holds the acknowledged session.
					expect(after.confirmed).toBe(true);
				} finally {
					await w.close();
				}
			});
		}

		if (c.kind !== "redis") {
			test("a local canonical prefix finds a role-directory file whose id row is missing, as a listing finds it by name", async () => {
				const w = await world(c);
				try {
					const file = await w.put(path.join(w.dir, name(X)), X, "committed turn");
					await w.db!.sql(`DELETE FROM ${w.db!.table}_ids WHERE path = @1`, [file]);
					const found = await resolveResumableSession(X.slice(0, 8), w.cwd, undefined, w.reader);
					const whole = await resolveResumableSession(X, w.cwd, undefined, w.reader);
					console.log(
						"NO_ROW_PREFIX",
						c.kind,
						JSON.stringify({ prefix: found?.session.path === file, whole: whole?.session.path === file }),
					);
					expect(whole?.session.path).toBe(file);
					expect(found?.session.path).toBe(file);
				} finally {
					await w.close();
				}
			});
		}

		if (c.kind !== "redis") {
			for (const whole of [false, true]) {
				test(`omp --resume ${whole ? "<whole id>" : "<8-char prefix>"} of a role-directory file whose id row is missing`, async () => {
					const w = await world(c);
					const previous = defaultSessionStorage();
					try {
						setDefaultSessionStorage(w.reader);
						const file = await w.put(path.join(w.dir, name(X)), X, "committed turn");
						await w.db!.sql(`DELETE FROM ${w.db!.table}_ids WHERE path = @1`, [file]);
						let opened: string | undefined;
						let error: string | undefined;
						try {
							const m = await createSessionManager(
								parseArgs(["--resume", whole ? X : X.slice(0, 8)]),
								w.cwd,
								Settings.isolated({ "marketplace.autoUpdate": "off" }),
							);
							if (m) {
								w.managers.push(m);
								opened = m.getSessionId();
							}
						} catch (err) {
							error = describeError(err);
						}
						console.log("NO_ROW_CLI", c.kind, whole ? "whole" : "prefix", JSON.stringify({ opened, error }));
						expect(error).toBeUndefined();
						expect(opened).toBe(X);
					} finally {
						setDefaultSessionStorage(previous);
						await w.close();
					}
				});
			}
		}

		if (ROW_LEASE_BACKENDS.some(({ adapter }) => adapter === (c.kind.startsWith("postgres") ? "postgres" : c.kind))) {
			for (const during of ["flush", "newSession"] as const) {
				test(`a lease takeover whose sibling load is held keeps every turn (${during} while held)`, async () => {
					const w = await world(c, true);
					const gate = Promise.withResolvers<void>();
					let restore = () => {};
					let releaseNext: (() => void) | null | undefined;
					try {
						const file = await w.put(path.join(w.dir, name(X)), X, "before");
						const m = await SessionManager.open(file, path.dirname(file), w.reader, { suppressBreadcrumb: true });
						w.managers.push(m);
						turn(m, "kept");
						await m.flush();
						await w.checker.refresh?.({ paths: [file] });
						const before = await w.checker.readText(file);
						await w.db!.ageLease(X, STILL.expiryMs + 60_000);
						const next = await w.db!.open({ claims: true, load: false, lease: STILL });
						releaseNext = await next.acquireSessionClaim?.(X, file);
						const load = w.reader.load!.bind(w.reader);
						let held = 0;
						const spy = spyOn(w.reader, "load").mockImplementation(async scope => {
							if (scope.paths?.some(p => path.resolve(p) !== path.resolve(file))) {
								held++;
								await gate.promise;
							}
							return load(scope);
						});
						restore = () => spy.mockRestore();
						turn(m, "refused");
						await until(() => m.getSessionId() !== X, 10_000, { what: "the move to a sibling" });
						const sibling = m.getSessionFile()!;
						let settled = false;
						const pending = (during === "flush" ? m.flush() : m.newSession()).finally(() => {
							settled = true;
						});
						for (let i = 0; i < 20; i++) await nextTurn();
						const settledWhileHeld = settled;
						gate.resolve();
						let error: string | undefined;
						try {
							await pending;
							await m.flush();
						} catch (err) {
							error = describeError(err);
						}
						restore();
						await w.checker.refresh?.({ paths: [file, sibling] });
						const moved = (await w.checker.exists(sibling)) ? await w.checker.readText(sibling) : "";
						const after = await w.checker.readText(file);
						const result = {
							held,
							settledWhileHeld,
							error,
							siblingHeader: headerId(moved),
							siblingKept: moved.includes("kept reply"),
							siblingRefused: moved.includes("refused reply"),
							originalUnchanged: after === before,
						};
						console.log("TAKEOVER_HELD", c.kind, during, JSON.stringify(result));
						expect(result.error).toBeUndefined();
						expect(result.siblingHeader).not.toBe(X);
						expect(result.siblingKept).toBe(true);
						expect(result.siblingRefused).toBe(true);
						expect(result.originalUnchanged).toBe(true);
					} finally {
						gate.resolve();
						restore();
						releaseNext?.();
						await w.close();
					}
				});
			}

			test("a lease taken over while a new session's first load is held loses no turn and writes nothing under the taken id", async () => {
				const w = await world(c, true);
				const gate = Promise.withResolvers<void>();
				let restore = () => {};
				let releaseOther: (() => void) | null | undefined;
				try {
					const load = w.reader.load!.bind(w.reader);
					let held = 0;
					const spy = spyOn(w.reader, "load").mockImplementation(async scope => {
						held++;
						await gate.promise;
						return load(scope);
					});
					restore = () => spy.mockRestore();
					const m = SessionManager.create(w.cwd, w.dir, w.reader, { suppressBreadcrumb: true });
					w.managers.push(m);
					const file = m.getSessionFile()!;
					const id = m.getSessionId();
					// A manager claims its session at its first write, and a new session's writes wait for its first
					// load, so without this claim no lease row exists while the load is held and nothing is taken over:
					// the other store would only claim a free id. The SDK claims each session it hands to an agent
					// loop this way, before anything is written.
					m.claimForWriting();
					turn(m, "first");
					// Bounded below bun's 5 s default test timeout, so a row that never comes fails here, by name.
					await until(async () => (await w.db!.leases(id)).length > 0, 3_000, {
						what: "the new session's lease row",
					});
					const holderBefore = (await w.db!.leases(id))[0]?.holder;
					await w.db!.ageLease(id, STILL.expiryMs + 60_000);
					const other = await w.db!.open({ claims: true, load: false, lease: STILL });
					releaseOther = await other.acquireSessionClaim?.(id, file);
					const holderAfter = (await w.db!.leases(id))[0]?.holder;
					gate.resolve();
					let error: string | undefined;
					try {
						await m.flush();
						turn(m, "second");
						await m.flush();
					} catch (err) {
						error = describeError(err);
					}
					restore();
					const final = m.getSessionFile()!;
					await w.checker.refresh?.({ paths: [file, final] });
					const atFinal = (await w.checker.exists(final)) ? await w.checker.readText(final) : "";
					const atOriginal = (await w.checker.exists(file)) ? await w.checker.readText(file) : "";
					const result = {
						held,
						otherClaimed: typeof releaseOther === "function",
						leaseTakenOver: holderAfter !== undefined && holderAfter !== holderBefore,
						error,
						moved: final !== file,
						finalHeader: headerId(atFinal),
						finalFirst: atFinal.includes("first reply"),
						finalSecond: atFinal.includes("second reply"),
						originalHasTurns: atOriginal.includes("first reply") || atOriginal.includes("second reply"),
					};
					console.log("TAKEOVER_NEW", c.kind, JSON.stringify(result));
					expect(result.error).toBeUndefined();
					expect(result.held).toBeGreaterThan(0);
					expect(result.otherClaimed).toBe(true);
					expect(result.leaseTakenOver).toBe(true);
					expect(result.finalFirst).toBe(true);
					expect(result.finalSecond).toBe(true);
					expect(result.moved).toBe(true);
					expect(result.finalHeader).not.toBe(id);
					expect(result.originalHasTurns).toBe(false);
				} finally {
					gate.resolve();
					restore();
					releaseOther?.();
					await w.close();
				}
			});
		}
	});
}
