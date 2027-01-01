/**
 * Child of sql-claim-loop-stall.test.ts. Runs one session claim down each way a claim's bound ends: its answer, its
 * give-up (its lease statement held past the bound), a lease statement that throws, and the store's shutdown
 * (`releaseHeldClaims`, as an exclusive stop runs it, then `drain`) while its lease statement is held. After each, it
 * reads how many of the store's claim tickers (the 50 ms intervals the store starts) still run, and at the end how
 * many were never unreferenced. It then closes its client and ends without `process.exit`, so a ticker left
 * referenced keeps it alive.
 */
import { SQL } from "bun";
import {
	type SqlSessionStorageClient,
	SqlSessionStorage,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

const [table, leaseTable] = Bun.argv.slice(2);
const dsn = process.env.FN_DSN;
if (!table || !leaseTable || !dsn) throw new Error("UNKNOWN: missing child database parameters");

/** The store's claim tickers: each one started, and those not cleared yet. */
const tickers: Array<{ unreferenced: boolean }> = [];
const live = new Set<unknown>();
const startInterval = globalThis.setInterval;
const stopInterval = globalThis.clearInterval;
globalThis.setInterval = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
	const timer = startInterval(callback, ms, ...args);
	if (ms === 50 && (new Error().stack ?? "").includes("sql-session-storage")) {
		const entry = { unreferenced: false };
		tickers.push(entry);
		live.add(timer);
		const unref = timer.unref.bind(timer);
		timer.unref = () => {
			entry.unreferenced = true;
			return unref();
		};
	}
	return timer;
}) as typeof setInterval;
// The store reads `setInterval` and `clearInterval` from the global object when it calls them, so it sees these.
globalThis.clearInterval = ((timer?: Parameters<typeof clearInterval>[0]) => {
	live.delete(timer);
	stopInterval(timer);
}) as typeof clearInterval;

/**
 * A canonical session id, as real sessions have (on PostgreSQL the store writes an append's lease fence into its text
 * only for such an id), joined from its parts so that the source holds no session id.
 */
const canonicalId = (last: string): string => ["0196f0d2", "6b1e", "7c4a", "9f3e", last].join("-");
const ids = {
	answer: canonicalId("2d5a8b7c6e51"),
	"give-up": canonicalId("2d5a8b7c6e52"),
	throw: canonicalId("2d5a8b7c6e53"),
	shutdown: canonicalId("2d5a8b7c6e54"),
};
type Path = keyof typeof ids;
/** What the claim's lease statement of a session does: throw, or wait to be let go. */
const plans = new Map<string, Path>([
	[ids["give-up"], "give-up"],
	[ids.throw, "throw"],
	[ids.shutdown, "shutdown"],
]);
/** The planted statements the store sent. */
const reachedPaths = new Set<Path>();
const reached = { "give-up": Promise.withResolvers<void>(), shutdown: Promise.withResolvers<void>() };
const letGo = { "give-up": Promise.withResolvers<void>(), shutdown: Promise.withResolvers<void>() };

const isClaimLease = (query: string): boolean =>
	query.includes(leaseTable) &&
	(query.includes("pg_try_advisory_xact_lock") ||
		(/^SELECT holder, CASE WHEN/.test(query) && query.includes("FOR UPDATE NOWAIT")));

/**
 * Whether `query` with `values` names session `id`: PostgreSQL binds it as a value; MySQL writes it into the text,
 * as `_utf8mb4 X'<hex>'`.
 */
const names = (query: string, values: readonly unknown[] | undefined, id: string): boolean =>
	(values ?? []).includes(id) || query.includes(id) || query.includes(Buffer.from(id, "utf8").toString("hex"));

const exec = (target: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
	unsafe: async (query, values) => {
		if (isClaimLease(query)) {
			const id = [...plans.keys()].find(sid => names(query, values, sid));
			const path = id === undefined ? undefined : plans.get(id);
			if (id !== undefined && path !== undefined) {
				plans.delete(id);
				reachedPaths.add(path);
				if (path === "throw") throw new Error("planted failure of the claim's lease statement");
				if (path === "give-up" || path === "shutdown") {
					reached[path].resolve();
					await letGo[path].promise;
				}
			}
		}
		return target.unsafe(query, values);
	},
});

const client = new SQL(dsn, { max: 4 });
const base: SqlSessionStorageClient = client;
const wrapped: SqlSessionStorageClient = {
	options: base.options,
	unsafe: (query, values) => exec(base).unsafe(query, values),
	transaction: work => base.transaction(transaction => work(exec(transaction))),
	reserve: async () => {
		const connection = await base.reserve?.();
		if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
		return { unsafe: exec(connection).unsafe, release: () => connection.release(), close: () => connection.close() };
	},
	end: () => base.end?.() ?? Promise.resolve(),
};
const storage = await SqlSessionStorage.create({
	client: wrapped,
	table,
	leaseTable,
	claims: true,
	lease: { expiryMs: 600_000, heartbeatMs: 300_000 },
});

const report: Array<{ path: Path; outcome: string; live: number; reached: boolean; settledWhileHeld?: boolean }> = [];
const write = (path: Path): Promise<string> => {
	const id = ids[path];
	const file = `/sessions/ticker/${id}.jsonl`;
	storage.claimSession?.(id, file);
	return storage.writeText(file, `${JSON.stringify({ type: "session", id })}\n`).then(
		() => "written",
		(err: Error) => `failed: ${err.message}`,
	);
};
const entry = (path: Path, outcome: string, extra: { settledWhileHeld?: boolean } = {}) => ({
	path,
	outcome,
	live: live.size,
	reached: reachedPaths.has(path),
	...extra,
});

report.push(entry("answer", await write("answer")));

// The held statement outlasts the claim's bound, which gives up while it is still held; then it is let go.
const givenUp = write("give-up");
await reached["give-up"].promise;
let held = true;
const givenUpOutcome = await givenUp.then(outcome => ({ outcome, whileHeld: held }));
report.push(entry("give-up", givenUpOutcome.outcome, { settledWhileHeld: givenUpOutcome.whileHeld }));
held = false;
letGo["give-up"].resolve();

report.push(entry("throw", await write("throw")));

// The store shuts down while the claim's statement is held; the statement is let go once the shutdown began.
const shuttingDown = write("shutdown");
await reached.shutdown.promise;
const shutdown = (storage.releaseHeldClaims?.() ?? Promise.resolve()).then(
	() => storage.drain(),
	(err: Error) => `shutdown failed: ${err.message}`,
);
await Bun.sleep(200);
letGo.shutdown.resolve();
const shutdownOutcome = `${await shuttingDown}; ${(await shutdown) ?? "shut down"}`;
report.push(entry("shutdown", shutdownOutcome));

await client.close();
console.log(
	`TICKER-REPORT ${JSON.stringify({
		paths: report,
		tickers: tickers.length,
		notUnreferenced: tickers.filter(ticker => !ticker.unreferenced).length,
	})}`,
);
console.log("TICKER-DONE");
