/**
 * A session claim's reply bound counts the time the store waited while this process's event loop was free: a stall of
 * the loop (synchronous work, or the process not scheduled) is left out of it. A claim the server answers is not
 * refused because this process stalled, and a server that does not answer is refused at the bound plus this process's
 * own stalls.
 *
 * Each case plants the claim of a new session, which the session's first write waits for: the claim SessionManager
 * starts when it creates the session, armed before it can start. A trigger on the lease table holds the claim's write
 * of its lease row (its `INSERT`) on the server for the case's time (`serverMs`) when the row names this process, and
 * then records the server's clock in a table of its own, which commits with the claim. Right before the `INSERT` goes
 * out, the case reads the server's clock on the claim's connection. This process stalls synchronously at the point the
 * case names. Each case checks its plant on the server's clock: what needs the claim's commit only where the claim was
 * taken, so a claim refused (as an older store refuses it) fails the case's assertion, not its plant. The connection
 * cases stall once the pool gave a connection reserved after arming, before the store has it: the first one (the
 * claim's header read's), or, on MySQL and MariaDB, the claim's own, reserved after its header read, whose wait for
 * it reads the claim's end of sends. Each checks that the claim sent its statements on that connection. The silent
 * server's case reads the claim's give-up where the store sees it: its bound closes the claim's connection, which ends
 * the `INSERT`.
 *
 * A child process runs a claim down each way its bound ends (its answer, its give-up, a statement that throws, and
 * the store's shutdown while its statement is held) and then ends by itself: no claim ticker is left, and none keeps it
 * alive.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	STILL,
	userTurn,
} from "./sql-session-lease-fixture";

/**
 * The bound of the claim a session's first write makes: the claim's lock bound (`LEASE_CLAIM_LOCK_BOUND_MS`, 5 s) and
 * the reply's grace (`LEASE_REPLY_GRACE_MS`, 1 s).
 */
const CLAIM_BOUND_MS = 6_000;
/** How far apart this process's clock and the server's may read one moment for a case's plant check. */
const CLOCK_SLACK_MS = 150;
/**
 * How long past the bound and the stall a refused claim may settle: the bound's give-up, and on MySQL and MariaDB the
 * store's end of the attempt on the server and its check (`LEASE_RELEASE_BOUND_MS`, 2 s).
 */
const REFUSAL_SLACK_MS = 2_500;
/** The entry each case's batch appends. */
const ENTRY = "claim loop stall entry";

/** What a case does to the claim's write of its lease row, once armed. */
interface Plant {
	/** How long the server holds the claim's `INSERT`, by a trigger on the lease table, before it writes the row. */
	serverMs?: number;
	/**
	 * This process's synchronous stall, `forMs` long: `afterMs` after the store issued the `INSERT`, or with `afterMs`
	 * 0 in the issuing run itself, before the `INSERT` can go out.
	 */
	stall?: { afterMs: number; forMs: number };
	/**
	 * This process's synchronous stall, this long, once the pool gave a connection reserved after arming, before the
	 * store has it: the first one (the claim's header read's), or with `afterHeaderRead` the first one reserved after
	 * the claim's header read went out (on MySQL the claim's own, whose wait for it reads the claim's end of sends).
	 */
	reserveStallMs?: number;
	afterHeaderRead?: boolean;
	/** The case runs on MySQL and MariaDB alone. */
	mysqlOnly?: boolean;
}

const MODES = {
	control: {},
	"stall holds the send up": { serverMs: 0, stall: { afterMs: 0, forMs: CLAIM_BOUND_MS + 500 } },
	"answer during the stall": { serverMs: 1_000, stall: { afterMs: 200, forMs: CLAIM_BOUND_MS + 500 } },
	"connection during the stall": { reserveStallMs: CLAIM_BOUND_MS + 500 },
	"claim's connection during the stall": {
		reserveStallMs: CLAIM_BOUND_MS + 500,
		afterHeaderRead: true,
		mysqlOnly: true,
	},
	overlap: { serverMs: 7_000, stall: { afterMs: 500, forMs: 3_000 } },
	"silent server": { serverMs: 12_000, stall: { afterMs: 500, forMs: 3_000 } },
} satisfies Record<string, Plant>;
type Mode = keyof typeof MODES;

const isHeaderRead = (query: string) => query.startsWith("SELECT 0 AS kind, 0 AS start_offset, CASE WHEN");

/** Milliseconds since the epoch on the server's clock, as one row's `at_ms`. */
const SERVER_NOW = {
	postgres: "SELECT extract(epoch from clock_timestamp()) * 1000 AS at_ms",
	mysql: "SELECT UNIX_TIMESTAMP(SYSDATE(6)) * 1000 AS at_ms",
};

/** The `at_ms` of the first row of a statement's answer, `NaN` when it has none. */
function firstAtMs(rows: unknown): number {
	const [row] = Array.isArray(rows) ? rows : [];
	return row && typeof row === "object" && "at_ms" in row ? Number(row.at_ms) : Number.NaN;
}

/**
 * Hold the claim's `INSERT` of the lease row for `serverMs` on the server when the row names this process, then
 * record the server's clock in `<lease table>_plant`, in the claim's transaction. Returns what drops it.
 */
async function plantTrigger(db: LeaseDb, serverMs: number): Promise<() => Promise<void>> {
	const lease = db.leaseTable;
	const seconds = serverMs / 1_000;
	if (db.adapter === "postgres") {
		await db.sql(`CREATE TABLE ${lease}_plant (at_ms float8 NOT NULL)`);
		// The store's statements run under a search_path of their own: the function names the fixture's schema itself.
		const [schema] = await db.sql("SELECT current_schema() AS name");
		await db.sql(
			`CREATE FUNCTION ${lease}_plant() RETURNS trigger LANGUAGE plpgsql ` +
				`SET search_path = "${String(schema?.name)}", pg_catalog AS $$ BEGIN ` +
				`IF NEW.pid = ${process.pid} THEN PERFORM pg_sleep(${seconds}); ` +
				`INSERT INTO ${lease}_plant (at_ms) VALUES (extract(epoch from clock_timestamp()) * 1000); END IF; ` +
				"RETURN NEW; END $$",
		);
		await db.sql(
			`CREATE TRIGGER ${lease}_plant BEFORE INSERT ON ${lease} FOR EACH ROW EXECUTE FUNCTION ${lease}_plant()`,
		);
		return async () => {
			await db.sql(`DROP FUNCTION IF EXISTS ${lease}_plant() CASCADE`);
			await db.sql(`DROP TABLE IF EXISTS ${lease}_plant`);
		};
	}
	await db.sql(`CREATE TABLE ${lease}_plant (at_ms DOUBLE NOT NULL) ENGINE=InnoDB`);
	await db.sql(
		`CREATE TRIGGER ${lease}_plant BEFORE INSERT ON ${lease} FOR EACH ROW BEGIN ` +
			`IF NEW.pid = ${process.pid} THEN DO SLEEP(${seconds}); ` +
			`INSERT INTO ${lease}_plant (at_ms) VALUES (UNIX_TIMESTAMP(SYSDATE(6)) * 1000); END IF; END`,
	);
	return async () => {
		await db.sql(`DROP TRIGGER IF EXISTS ${lease}_plant`);
		await db.sql(`DROP TABLE IF EXISTS ${lease}_plant`);
	};
}

/** The store's client, with the claim's lease-row write planted once armed, and what the plant measured. */
class Planted {
	armed = false;
	/** When the store issued the claim's `INSERT`, once armed: a `performance.now()` time. */
	issuedAt: number | undefined;
	/** The server's clock right before the `INSERT` went out (ms since the epoch). */
	sentAfter: number | undefined;
	/** This process's stall, `performance.now()` times. */
	stalled: { from: number; to: number } | undefined;
	/**
	 * When the claim's planted `INSERT` ended for the store, a `performance.now()` time: its answer, or its failure when
	 * the claim's bound gave up and closed its connection.
	 */
	insertEnded: { at: number; answered: boolean } | undefined;
	/** The statements the store sent on the connection the pool gave during the stall (`reserveStallMs`). */
	readonly onStalledConnection: string[] = [];
	#reserveStalled = false;
	/** Whether the claim's header read went out since arming. */
	#headerReadSent = false;

	constructor(
		readonly db: LeaseDb,
		readonly plant: Plant,
	) {}

	#isClaimInsert(query: string): boolean {
		return query.includes(this.db.leaseTable) && /\bINSERT INTO\b/.test(query);
	}

	/** A statement of the claim: its header read, its lease statements, or one tagged with its attempt's token. */
	isClaimStatement(query: string): boolean {
		return (
			isHeaderRead(query) ||
			query.includes("omp-claim-") ||
			(query.includes(this.db.leaseTable) &&
				/pg_try_advisory_xact_lock|FOR UPDATE NOWAIT|\bINSERT INTO\b/.test(query))
		);
	}

	#stall(ms: number): void {
		const from = performance.now();
		Bun.sleepSync(ms);
		this.stalled = { from, to: performance.now() };
	}

	executor(target: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				if (this.armed && isHeaderRead(query)) this.#headerReadSent = true;
				if (!this.armed || this.issuedAt !== undefined || !this.#isClaimInsert(query)) {
					return target.unsafe(query, values);
				}
				this.sentAfter = firstAtMs(
					await target.unsafe(SERVER_NOW[this.db.adapter === "postgres" ? "postgres" : "mysql"]),
				);
				this.issuedAt = performance.now();
				const { stall } = this.plant;
				// Started now: the driver sends it once the event loop turns, so a stall in this run holds the send up.
				const answer = Promise.resolve(target.unsafe(query, values));
				answer.then(
					() => {
						this.insertEnded = { at: performance.now(), answered: true };
					},
					() => {
						this.insertEnded = { at: performance.now(), answered: false };
					},
				);
				if (stall && stall.afterMs === 0) this.#stall(stall.forMs);
				else if (stall) setTimeout(() => this.#stall(stall.forMs), stall.afterMs);
				return answer;
			},
		};
	}

	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const exec = (connection: SqlSessionStorageTransaction) => this.executor(connection);
		const reserve = reserveWrapped(client, exec).reserve;
		const reserveStalling = async (): Promise<SqlSessionStorageReservedConnection> => {
			if (!reserve) throw new Error("UNKNOWN: the client has no reserve()");
			const connection = await reserve();
			const ms = this.plant.reserveStallMs;
			if (ms === undefined || !this.armed || this.#reserveStalled) return connection;
			if (this.plant.afterHeaderRead && !this.#headerReadSent) return connection;
			this.#reserveStalled = true;
			this.#stall(ms);
			const sent = this.onStalledConnection;
			return {
				unsafe: (query, params) => {
					sent.push(query);
					return connection.unsafe(query, params);
				},
				release: () => connection.release(),
				close: () => connection.close(),
			};
		};
		return {
			options: client.options,
			unsafe: (query, values) => exec(client).unsafe(query, values),
			transaction: work => client.transaction(transaction => work(exec(transaction))),
			...(reserve ? { reserve: reserveStalling } : {}),
			end: () => client.end?.() ?? Promise.resolve(),
		};
	}

	/**
	 * What is wrong with the plant as the case ran it, on the two clocks; `undefined` when it ran as planned. `taken`:
	 * the claim committed, and with it the trigger's record of when the server let the `INSERT` go (`ranAt`).
	 * `gaveUpAt`: when a refused claim's bound gave up, a `performance.now()` time.
	 */
	misplanted(taken: boolean, ranAt: number | undefined, gaveUpAt: number | undefined): string | undefined {
		const { serverMs, stall, reserveStallMs } = this.plant;
		const stalled = this.stalled;
		if (reserveStallMs !== undefined) {
			if (!stalled) return "the stall did not run";
			if (stalled.to - stalled.from < reserveStallMs)
				return `the stall took ${Math.round(stalled.to - stalled.from)} ms`;
			// Whether the claim used that connection is the case's assertion: an older store drops the attempt.
			return undefined;
		}
		if (!stall || serverMs === undefined) return undefined;
		if (!stalled || this.issuedAt === undefined) return "the stall did not run";
		if (stalled.to - stalled.from < stall.forMs) return `the stall took ${Math.round(stalled.to - stalled.from)} ms`;
		const sentAfter = this.sentAfter;
		if (sentAfter === undefined || !Number.isFinite(sentAfter))
			return "the server's clock before the INSERT did not answer";
		const from = performance.timeOrigin + stalled.from;
		const to = performance.timeOrigin + stalled.to;
		const read = (at: number) =>
			`${Math.round(at - from)} ms from the stall's start (stall 0..${Math.round(to - from)} ms)`;
		// The INSERT went out after `sentAfter`, and in every case that stalls later, before the stall.
		if (stall.afterMs > 0 && sentAfter > from - CLOCK_SLACK_MS) return `the INSERT went out at ${read(sentAfter)}`;
		if (!taken) {
			// A refusal where the server is to hold the INSERT past the bound plus the stall: the server could not have
			// answered before the bound gave up. In the other cases a refusal is the case's finding (an older store's).
			if (serverMs < CLAIM_BOUND_MS + stall.forMs) return undefined;
			if (gaveUpAt === undefined) return "the claim's INSERT did not end";
			const gaveUp = performance.timeOrigin + gaveUpAt;
			return sentAfter + serverMs < gaveUp + CLOCK_SLACK_MS
				? `the server could have let the INSERT go at ${read(sentAfter + serverMs)}, before the give-up at ${read(gaveUp)}`
				: undefined;
		}
		if (ranAt === undefined || !Number.isFinite(ranAt))
			return "the trigger recorded nothing in a claim that committed";
		if (stall.afterMs === 0) {
			// The stall held the send up: the server ran the INSERT once the stall had ended.
			return ranAt > to - CLOCK_SLACK_MS ? undefined : `the server ran the INSERT at ${read(ranAt)}`;
		}
		if (serverMs + stall.afterMs < stall.forMs) {
			// The server let the INSERT go and answered while this process stalled.
			return ranAt > from + CLOCK_SLACK_MS && ranAt < to - CLOCK_SLACK_MS
				? undefined
				: `the server let the INSERT go at ${read(ranAt)}`;
		}
		// The server worked through the whole stall.
		return ranAt > to + CLOCK_SLACK_MS ? undefined : `the server let the INSERT go at ${read(ranAt)}`;
	}
}

async function openSession(cleanup: AsyncDisposableStack, adapter: "postgres" | "mysql", url: string, plant: Plant) {
	const temp = TempDir.createSync("@omp-claim-loop-stall-");
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = await openLeaseDb(adapter, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const planted = new Planted(db, plant);
	const store: SqlSessionStorage = await db.open({
		lease: STILL,
		poolMax: SESSION_SQL_POOL_MAX,
		wrap: client => planted.wrap(client),
	});
	// SessionManager.create claims the new session at once, in the background (its write-path claim): the claim a
	// session's first write waits for, and the one the plant meets. The store is open (db.open loads it), so the
	// trigger has its table; the plant is armed before the claim can start.
	if (plant.serverMs !== undefined) {
		const drop = await plantTrigger(db, plant.serverMs);
		cleanup.defer(() => drop().catch(() => undefined));
	}
	planted.armed = true;
	const started = performance.now();
	const cwd = temp.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	const notices: string[] = [];
	manager.onPersistenceError(error => notices.push(error.message));
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no file");
	return { db, store, manager, file, notices, planted, started };
}

const NAMES: Record<Mode, string> = {
	control: "control: a session's first write whose claim answers at once lands, and the claim is held",
	"stall holds the send up":
		"takes a claim whose write of its lease row a stall of this process past the claim's bound held up before it went out, and lands the write",
	"answer during the stall":
		"takes a claim whose write of its lease row the server answered during a stall of this process past the claim's bound, and lands the write",
	"connection during the stall":
		"takes a claim whose first connection the pool gave during a stall of this process past the end of the claim's sends, and lands the write",
	"claim's connection during the stall":
		"takes a claim whose own connection the pool gave during a stall of this process past the end of the claim's sends, and lands the write",
	overlap:
		"takes a claim the server answers past the bound while this process stalled during the server's work: the stall is left out",
	"silent server":
		"refuses a claim the server does not answer once the store waited the bound with its event loop free: at the bound plus this process's stall",
};

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	for (const mode of Object.keys(MODES) as Mode[]) {
		if (dialect === "postgres" && "mysqlOnly" in MODES[mode]) continue;
		const plant: Plant = MODES[mode];
		it.skipIf(!url)(
			`${NAMES[mode]} (${adapter})`,
			async () => {
				// If this regresses, a claim the server answered is refused, and the session's write fails as a store
				// outage, whenever this process stalls past the claim's bound (a CLI's start-up does, on a loaded
				// machine); or a server that never answers holds the claim as long as this process keeps stalling.
				await using cleanup = new AsyncDisposableStack();
				const { db, store, manager, file, notices, planted, started } = await openSession(
					cleanup,
					dialect,
					url ?? "",
					plant,
				);
				const batch = manager
					.appendEntriesAtomically(() => manager.appendMessage(userTurn(ENTRY)))
					.then(
						() => "persisted",
						(error: Error) => `rejected: ${error.message}`,
					);
				const result = await Promise.race([batch, Bun.sleep(30_000).then(() => "unsettled after 30 s")]);
				const settledAt = performance.now();
				const ended = planted.insertEnded;
				const since = (at: number | undefined) => (at === undefined ? "-" : `${Math.round(at - started)}`);
				console.log(
					`claim-loop-stall ${adapter} ${mode}: ${result.slice(0, 80)}; ms from arming: INSERT issued ${since(planted.issuedAt)}, ` +
						`ended ${since(ended?.at)} (${ended?.answered ? "answered" : "failed"}), stall ${since(planted.stalled?.from)}..` +
						`${since(planted.stalled?.to)}, batch settled ${since(settledAt)}` +
						(plant.reserveStallMs === undefined
							? ""
							: `; on the connection given during the stall: ${JSON.stringify(planted.onStalledConnection.map(query => query.replace(/\s+/g, " ").slice(0, 50)))}`),
				);
				if (plant.serverMs !== undefined && planted.issuedAt === undefined) {
					throw new Error(
						`UNKNOWN: the batch ended (${result}) before its claim's write of the lease row went out`,
					);
				}
				const taken = result === "persisted";
				const [ran] =
					plant.serverMs !== undefined && taken ? await db.sql(`SELECT at_ms FROM ${db.leaseTable}_plant`) : [];
				const misplanted = planted.misplanted(
					taken,
					ran === undefined ? undefined : Number(ran.at_ms),
					ended?.answered === false ? ended.at : undefined,
				);
				if (misplanted) throw new Error(`UNKNOWN: the plant did not run as planned: ${misplanted}`);
				const stored = ((await db.row(file))?.content ?? "").includes(ENTRY);
				const sessionId = manager.getSessionId();
				if (mode === "silent server") {
					// The claim's bound gives up once the store waited the whole bound with its event loop free: at the
					// bound plus the stall, and before the server's answer. It closes the claim's connection, which ends
					// the INSERT for the store. (The write then runs the claim again, under a bound of its own.)
					const stall = plant.stall?.forMs ?? 0;
					const earliest = CLAIM_BOUND_MS + stall - 500;
					const latest = Math.min(CLAIM_BOUND_MS + stall + REFUSAL_SLACK_MS, plant.serverMs ?? 0);
					const gaveUpMs = ended && !ended.answered ? ended.at - started : undefined;
					expect({
						refused: result.startsWith("rejected"),
						reported: notices.length > 0,
						stored,
						gaveUp:
							gaveUpMs !== undefined && gaveUpMs >= earliest && gaveUpMs < latest
								? "after the bound plus the stall"
								: `${gaveUpMs === undefined ? "never" : Math.round(gaveUpMs)} ms`,
					}).toEqual({ refused: true, reported: true, stored: false, gaveUp: "after the bound plus the stall" });
					return;
				}
				// In the connection case the claim's own attempt sends its statements on the connection the pool gave
				// during the stall. (An older store drops that attempt as one whose sends ran out; the write then runs
				// the claim again on another connection and lands, so the write alone cannot tell.)
				const connection =
					plant.reserveStallMs === undefined
						? {}
						: { claimUsedIt: planted.onStalledConnection.some(query => planted.isClaimStatement(query)) };
				expect({
					result,
					stored,
					notices,
					claimLost: store.sessionClaimLost?.(sessionId),
					leaseRows: (await db.leases(sessionId)).length,
					...connection,
				}).toEqual({
					result: "persisted",
					stored: true,
					notices: [],
					claimLost: false,
					leaseRows: 1,
					...(plant.reserveStallMs === undefined ? {} : { claimUsedIt: true }),
				});
			},
			60_000,
		);
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	it.skipIf(!url)(
		`a process ends by itself after its claims answered, gave up, threw and met the store's shutdown, with no claim ticker left (${adapter})`,
		async () => {
			// If this regresses, a claim's ticker runs on after its claim ended, and one left referenced keeps a CLI
			// process alive after its work is done.
			await using db = await openLeaseDb(adapter, url ?? "");
			const child = Bun.spawn(
				[process.execPath, `${import.meta.dir}/sql-claim-loop-ticker-child.ts`, db.table, db.leaseTable],
				{ env: { ...process.env, FN_DSN: db.dsn }, stdout: "pipe", stderr: "pipe" },
			);
			let out = "";
			let doneAt: number | undefined;
			const reading = (async () => {
				const decoder = new TextDecoder();
				for await (const chunk of child.stdout) {
					out += decoder.decode(chunk, { stream: true });
					if (doneAt === undefined && out.includes("TICKER-DONE")) doneAt = performance.now();
				}
			})();
			const exited = await Promise.race([child.exited, Bun.sleep(40_000).then(() => "running after 40 s")]);
			const exitedAt = performance.now();
			if (typeof exited === "string") child.kill(9);
			await reading;
			const stderr = await new Response(child.stderr).text();
			const line = out.split("\n").find(text => text.startsWith("TICKER-REPORT "));
			if (!line) throw new Error(`UNKNOWN: the child printed no report (exit ${exited}): ${out}\n${stderr}`);
			const report = JSON.parse(line.slice("TICKER-REPORT ".length)) as {
				paths: Array<{ path: string; outcome: string; live: number; reached: boolean; settledWhileHeld?: boolean }>;
				tickers: number;
				notUnreferenced: number;
			};
			if (report.tickers === 0) throw new Error(`UNKNOWN: no claim ticker was ever started: ${line}`);
			// Each planted path ran as planned: its claim sent the planted statement, and the give-up path's write settled
			// while that statement was still held, so its bound gave up.
			const byPath = new Map(report.paths.map(entry => [entry.path, entry]));
			const unplanted = ["give-up", "throw", "shutdown"].filter(path => !byPath.get(path)?.reached);
			if (unplanted.length > 0)
				throw new Error(`UNKNOWN: the claim never sent its planted statement on ${unplanted}: ${line}`);
			if (byPath.get("give-up")?.settledWhileHeld !== true) {
				throw new Error(`UNKNOWN: the give-up path's write did not settle while its statement was held: ${line}`);
			}
			expect({
				exit: exited,
				endedBy:
					doneAt !== undefined && exitedAt - doneAt < 2_000 ? "itself, promptly" : `${doneAt} -> ${exitedAt}`,
				live: report.paths.map(({ path, live }) => `${path}: ${live}`),
				notUnreferenced: report.notUnreferenced,
			}).toEqual({
				exit: 0,
				endedBy: "itself, promptly",
				live: ["answer: 0", "give-up: 0", "throw: 0", "shutdown: 0"],
				notUnreferenced: 0,
			});
		},
		60_000,
	);
}
