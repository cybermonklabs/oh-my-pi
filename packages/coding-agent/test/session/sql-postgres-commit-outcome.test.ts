/**
 * An append whose COMMIT went to PostgreSQL and whose connection then ended without telling whether it committed
 * is not run again: an append is not idempotent. The store reports it as a closed connection (outcome unknown),
 * both when the connection is cut after COMMIT went out, with no server error, and when a FATAL other than 25P03
 * (here 57P01, `pg_terminate_backend`) answers the COMMIT. Each case has a control: a client that reports that
 * end as the server's end of an idle transaction (25P03), which the store runs again, fails it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as net from "node:net";
import * as path from "node:path";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { type LeaseDb, openLeaseDb, STILL, transcript, until, userTurn } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "01a1f000-0000-7000-8000-000000000c01";
const LINE_ID = "after-commit";

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-commit-", `2026-12-28T00-00-00-000Z_${ID}.jsonl`);
}

/** The append combines the opening and the held-writer fence in its first round trip. */
function appendFence(db: LeaseDb): RegExp {
	return new RegExp(
		`^BEGIN .*FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = .* FOR (?:KEY )?SHARE`,
	);
}

async function append(storage: SqlSessionStorage, file: string): Promise<unknown> {
	const writer = storage.openWriter(file);
	try {
		await writer.append(
			`${JSON.stringify({ type: "message", id: LINE_ID, parentId: "m1", timestamp: "2026-12-28T00:00:01.000Z", message: userTurn(LINE_ID) })}\n`,
		);
		return null;
	} catch (error) {
		return error;
	} finally {
		await writer.close().catch(() => undefined);
	}
}

/** The code and SQLSTATE of the store's error, and those of its cause. */
function outcome(error: unknown): { code: unknown; errno: unknown; cause?: { code: unknown; errno: unknown } } {
	if (!(error instanceof Error)) return { code: error, errno: undefined };
	const read = (value: unknown) =>
		value instanceof Error
			? { code: "code" in value ? value.code : undefined, errno: "errno" in value ? value.errno : undefined }
			: { code: value, errno: undefined };
	return { ...read(error), ...(error.cause === undefined ? {} : { cause: read(error.cause) }) };
}

interface Attempts {
	/** Appends that reached their fence: one per run of the append's transaction. */
	fenced: number;
}

/**
 * The store's client, counting the append's runs. `beforeCommit` runs right before the append's COMMIT is sent.
 * `reportAsIdleEnd` is the control: the append's COMMIT that fails as a closed connection fails instead as the
 * server's end of an idle transaction (SQLSTATE 25P03), which the store runs again on a new connection.
 */
function observed(
	client: SqlSessionStorageClient,
	fence: RegExp,
	attempts: Attempts,
	{ beforeCommit, reportAsIdleEnd = false }: { beforeCommit?: () => void; reportAsIdleEnd?: boolean },
): SqlSessionStorageClient {
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("PostgreSQL test clients must support reserve()");
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		async reserve(): Promise<SqlSessionStorageReservedConnection> {
			const connection = await reserve();
			let isAppend = false;
			return {
				async unsafe(query, values) {
					if (!isAppend && fence.test(query)) {
						isAppend = true;
						attempts.fenced++;
					}
					const commit = isAppend && query.trim() === "COMMIT";
					if (commit) beforeCommit?.();
					try {
						return await connection.unsafe(query, values);
					} catch (error) {
						if (commit && reportAsIdleEnd && outcome(error).code === "ERR_POSTGRES_CONNECTION_CLOSED") {
							throw Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), {
								code: "ERR_POSTGRES_SERVER_ERROR",
								errno: "25P03",
								severity: "FATAL",
							});
						}
						throw error;
					}
				},
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
}

/** A TCP forwarder to `url`'s server that, once armed, passes the client's next write on and then cuts the client. */
async function cuttingProxy(url: string) {
	const target = new URL(url);
	let armed = false;
	let cuts = 0;
	const sockets = new Set<net.Socket>();
	const server = net.createServer(client => {
		const upstream = net.connect(
			Number(target.port || 5432),
			target.hostname === "localhost" ? "127.0.0.1" : target.hostname,
		);
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.on("error", () => undefined);
			socket.on("close", () => sockets.delete(socket));
		}
		client.on("close", () => upstream.end());
		upstream.on("close", () => client.destroy());
		client.on("data", (chunk: Buffer) => {
			if (!armed) return void upstream.write(chunk);
			// The server gets the whole write and then the end of its input; the client gets no answer, no error.
			armed = false;
			cuts++;
			upstream.end(chunk);
			client.destroy();
		});
		upstream.on("data", (chunk: Buffer) => {
			if (!client.destroyed) client.write(chunk);
		});
	});
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = server.address();
	const proxied = new URL(url);
	if (proxied.hostname !== "localhost") proxied.hostname = "127.0.0.1";
	proxied.port = String(typeof address === "object" && address !== null ? address.port : 0);
	return {
		url: proxied.href,
		arm: () => {
			armed = true;
		},
		cuts: () => cuts,
		async [Symbol.asyncDispose]() {
			const closed = Promise.withResolvers<void>();
			for (const socket of sockets) socket.destroy();
			server.close(() => closed.resolve());
			await closed.promise;
		},
	};
}

/** How many times the append's line is stored in `file`. */
async function stored(db: LeaseDb, file: string): Promise<number> {
	const row = await db.row(file);
	return (row?.content ?? "").split(`"id":"${LINE_ID}"`).length - 1;
}

describe.skipIf(!URL_ENV)(
	"SqlSessionStorage on PostgreSQL, an append whose COMMIT went out and whose connection ended",
	() => {
		const url = URL_ENV ?? "";
		const originalAgentDir = getAgentDir();
		let agentDir: TempDir | undefined;
		beforeEach(() => {
			agentDir = TempDir.createSync("@omp-sql-commit-outcome-");
			setAgentDir(agentDir.path());
		});
		afterEach(() => {
			setAgentDir(originalAgentDir);
			agentDir?.removeSync();
		});

		/** Claim the session and seed it, through `dsn`, then append once with the client `observed` gives. */
		async function appendAfterSeed(
			db: LeaseDb,
			options: {
				dsn?: string;
				beforeCommit?: () => void;
				reportAsIdleEnd?: boolean;
				afterSeed?: () => Promise<void>;
			},
		) {
			const attempts: Attempts = { fenced: 0 };
			const fence = appendFence(db);
			const storage = await db.open({
				lease: STILL,
				dsn: options.dsn,
				wrap: client => observed(client, fence, attempts, options),
			});
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(typeof release).toBe("function");
			await storage.writeText(file, transcript(ID, "seed"));
			await options.afterSeed?.();
			attempts.fenced = 0;
			const error = await append(storage, file);
			release?.();
			return { attempts, error, file };
		}

		describe("cut after COMMIT went out, with no server error", () => {
			async function cutAfterCommit(reportAsIdleEnd: boolean) {
				await using db = await openLeaseDb("postgres", url);
				await using proxy = await cuttingProxy(url);
				const { attempts, error, file } = await appendAfterSeed(db, {
					dsn: proxy.url,
					beforeCommit: () => proxy.arm(),
					reportAsIdleEnd,
				});
				// The server ran the COMMIT it was sent, after the client was cut: wait for its row.
				await until(async () => (await stored(db, file)) > 0, 5000, { what: "the cut COMMIT to land" }).catch(
					() => undefined,
				);
				return {
					cuts: proxy.cuts(),
					outcome: outcome(error),
					fenced: attempts.fenced,
					stored: await stored(db, file),
				};
			}

			const EXPECTED = {
				cuts: 1,
				outcome: { code: "ERR_POSTGRES_CONNECTION_CLOSED", errno: undefined },
				fenced: 1,
				stored: 1,
			};

			it("is not run again, and fails as a closed connection: the line the server committed is stored once", async () => {
				expect(await cutAfterCommit(false)).toMatchObject(EXPECTED);
			}, 60_000);

			it("control: a client that reports the cut as the server's end of an idle transaction runs it again", async () => {
				const seen = await cutAfterCommit(true);
				expect(seen.fenced).toBe(2);
				expect(seen).not.toMatchObject(EXPECTED);
			}, 60_000);
		});

		describe("a FATAL other than 25P03 in answer to COMMIT (pg_terminate_backend, 57P01)", () => {
			/**
			 * A deferred constraint trigger on the content table holds the first COMMIT after it is armed in
			 * `pg_sleep`, under an application name the test finds it by; a sequence, which no rollback sets back,
			 * counts the COMMITs it saw.
			 */
			async function stallFirstCommit(db: LeaseDb): Promise<{ marker: string; drop: () => Promise<void> }> {
				const marker = `${db.table}_stalled`;
				await db.sql(`CREATE SEQUENCE ${db.table}_commits`);
				await db.sql(
					`CREATE FUNCTION ${db.table}_stall() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
						// The store's opening empties search_path: name the sequence with its schema.
						`IF pg_catalog.nextval('"public".${db.table}_commits') = 1 THEN ` +
						`PERFORM pg_catalog.set_config('application_name', '${marker}', true); PERFORM pg_catalog.pg_sleep(60); ` +
						"END IF; RETURN NULL; END $$",
				);
				await db.sql(
					`CREATE CONSTRAINT TRIGGER ${db.table}_stall AFTER INSERT OR UPDATE ON ${db.table} ` +
						`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${db.table}_stall()`,
				);
				return {
					marker,
					drop: async () => {
						await db.sql(`DROP TRIGGER IF EXISTS ${db.table}_stall ON ${db.table}`);
						await db.sql(`DROP FUNCTION IF EXISTS ${db.table}_stall()`);
						await db.sql(`DROP SEQUENCE IF EXISTS ${db.table}_commits`);
					},
				};
			}

			async function terminatedInCommit(reportAsIdleEnd: boolean) {
				await using db = await openLeaseDb("postgres", url);
				let stall: { marker: string; drop: () => Promise<void> } | undefined;
				const terminated: number[] = [];
				try {
					let terminating: Promise<void> | undefined;
					const { attempts, error, file } = await appendAfterSeed(db, {
						reportAsIdleEnd,
						afterSeed: async () => {
							stall = await stallFirstCommit(db);
						},
						beforeCommit: () => {
							const marker = stall?.marker;
							terminating ??= until(
								async () => {
									const rows = await db.sql(
										"SELECT pid, pg_catalog.pg_terminate_backend(pid) AS ended FROM pg_catalog.pg_stat_activity " +
											"WHERE application_name = @1 AND wait_event = 'PgSleep' AND query = 'COMMIT'",
										[marker],
									);
									for (const row of rows) if (row.ended === true) terminated.push(Number(row.pid));
									return terminated.length > 0;
								},
								10_000,
								{ what: "the append's COMMIT to stall in the trigger" },
							);
						},
					});
					await terminating;
					return {
						terminated: terminated.length,
						outcome: outcome(error),
						fenced: attempts.fenced,
						stored: await stored(db, file),
					};
				} finally {
					await stall?.drop();
				}
			}

			const EXPECTED = {
				terminated: 1,
				outcome: {
					code: "ERR_POSTGRES_CONNECTION_CLOSED",
					errno: undefined,
					cause: { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P01" },
				},
				fenced: 1,
				stored: 0,
			};

			it("is not run again, and fails as a closed connection whose cause is that FATAL; the server stored nothing", async () => {
				expect(await terminatedInCommit(false)).toEqual(EXPECTED);
			}, 60_000);

			it("control: a client that reports it as the server's end of an idle transaction runs it again, and it lands", async () => {
				const seen = await terminatedInCommit(true);
				expect({ fenced: seen.fenced, stored: seen.stored }).toEqual({ fenced: 2, stored: 1 });
				expect(seen).not.toEqual(EXPECTED);
			}, 60_000);
		});
	},
);
