import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { SESSION_LEASE_HEARTBEAT_MS } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { TempDir } from "@oh-my-pi/pi-utils";
import { POSTGRES_TRANSACTION_POOLER, until } from "./sql-session-lease-fixture";

const POSTGRES_DSN = process.env.OMP_TEST_POSTGRES_DSN;
const POOL_MAX = 2;
const IDLE_WAIT_TIMEOUT_MS = 25_000;
const POLL_INTERVAL_MS = 50;

interface ConnectionCountRow {
	count: number | bigint | string;
}

interface ConnectionPidRow {
	pid: number | bigint | string;
}

function connectionDsn(): { applicationName: string; dsn: string } {
	if (!POSTGRES_DSN) throw new Error("OMP_TEST_POSTGRES_DSN is required");
	const dsn = new URL(POSTGRES_DSN);
	const applicationName = `omp-session-storage-pool-${crypto.randomUUID()}`;
	dsn.searchParams.set("application_name", applicationName);
	return { applicationName, dsn: dsn.toString() };
}

async function connectionCount(monitor: SQL, applicationName: string): Promise<number> {
	const rows = (await monitor.unsafe("SELECT count(*) AS count FROM pg_stat_activity WHERE application_name = $1", [
		applicationName,
	])) as ConnectionCountRow[];
	return Number(rows[0]?.count ?? 0);
}

async function connectionPids(monitor: SQL, applicationName: string): Promise<number[]> {
	const rows = (await monitor.unsafe("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [
		applicationName,
	])) as ConnectionPidRow[];
	return rows.map(row => Number(row.pid));
}

/**
 * Polls wall-clock time because Bun.SQL owns this real PostgreSQL client's idle
 * reaper; fake Bun timers cannot advance it.
 */
async function waitForConnectionCount(monitor: SQL, applicationName: string, expected: number): Promise<void> {
	const deadline = Date.now() + IDLE_WAIT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if ((await connectionCount(monitor, applicationName)) === expected) return;
		await Bun.sleep(POLL_INTERVAL_MS);
	}
	throw new Error(`timed out waiting for ${expected} PostgreSQL connections for ${applicationName}`);
}

// Direct connection only: it counts the client's own server connections, which a transaction pooler replaces with
// its own.
describe.skipIf(!POSTGRES_DSN || POSTGRES_TRANSACTION_POOLER)("SQL session storage PostgreSQL pool", () => {
	it("bounds connections, releases them when idle, and writes after the server terminates them", async () => {
		const { applicationName, dsn } = connectionDsn();
		const monitor = new SQL(POSTGRES_DSN as string, { max: 1 });
		using directory = TempDir.createSync("@pi-session-storage-postgres-pool-");
		const dsnFile = `${directory.path()}/dsn`;
		await Bun.write(dsnFile, dsn);

		try {
			const storage = await resolveSessionStorage({
				settings: Settings.isolated({ "session.storage": "sql", "session.sql.dsnFile": dsnFile }),
				env: {},
			});
			// Named by its session id, so the store fences each write by that id's lease without a claim held: a claim's
			// heartbeat would keep the pool's connections busy, and a store that claims sessions writes no id-less
			// session it holds no claim on.
			const sessionPath = `/sessions/project/2026-12-01T00-00-00-000Z_${Bun.randomUUIDv7()}.jsonl`;
			await storage.writeText(sessionPath, "first\n");
			await storage.drain();

			expect(await connectionCount(monitor, applicationName)).toBeLessThanOrEqual(POOL_MAX);

			await waitForConnectionCount(monitor, applicationName, 0);
			await storage.writeText(sessionPath, "after idle\n");
			await storage.drain();
			expect(await storage.readText(sessionPath)).toBe("after idle\n");

			const pids = await connectionPids(monitor, applicationName);
			expect(pids).not.toHaveLength(0);
			await Promise.all(pids.map(pid => monitor.unsafe("SELECT pg_terminate_backend($1)", [pid])));
			await waitForConnectionCount(monitor, applicationName, 0);

			await storage.writeText(sessionPath, "after termination\n");
			await storage.drain();
			expect(await storage.readText(sessionPath)).toBe("after termination\n");
		} finally {
			await monitor.end();
		}
	}, 35_000);

	it("reuses the PostgreSQL connection pool across three lease heartbeats", async () => {
		const { applicationName, dsn } = connectionDsn();
		const monitor = new SQL(POSTGRES_DSN as string, { max: 1 });
		using directory = TempDir.createSync("@pi-session-storage-postgres-heartbeat-");
		const dsnFile = `${directory.path()}/dsn`;
		await Bun.write(dsnFile, dsn);
		const sessionId = Bun.randomUUIDv7();
		let release: (() => void) | undefined;
		try {
			const storage = await resolveSessionStorage({
				settings: Settings.isolated({ "session.storage": "sql", "session.sql.dsnFile": dsnFile }),
				env: {},
			});
			release =
				(await storage.acquireSessionClaim?.(
					sessionId,
					`${directory.path()}/2026-12-01T00-00-00-000Z_${sessionId}.jsonl`,
				)) ?? undefined;
			expect(release).toBeFunction();

			const warmPids = new Set(await connectionPids(monitor, applicationName));
			expect(warmPids.size).toBe(POOL_MAX);
			const heartbeat = async () => {
				const rows = await monitor.unsafe<{ heartbeat_at: string | bigint }[]>(
					"SELECT heartbeat_at FROM public.omp_session_leases WHERE session_id = $1",
					[sessionId],
				);
				return Number(rows[0]?.heartbeat_at ?? 0);
			};
			let lastHeartbeat = await heartbeat();
			expect(lastHeartbeat).toBeGreaterThan(0);
			for (let beat = 1; beat <= 3; beat++) {
				const previous = lastHeartbeat;
				await until(
					async () => {
						lastHeartbeat = await heartbeat();
						return lastHeartbeat > previous;
					},
					SESSION_LEASE_HEARTBEAT_MS + 5_000,
					{ what: `PostgreSQL lease heartbeat ${beat}`, pollMs: 100 },
				);
				const currentPids = await connectionPids(monitor, applicationName);
				expect(currentPids).not.toHaveLength(0);
				// The spare may expire, but a heartbeat must not open a new connection.
				expect(currentPids.filter(pid => !warmPids.has(pid))).toEqual([]);
			}
			release?.();
			release = undefined;
			await storage.drain();
		} finally {
			release?.();
			await monitor.end();
		}
	}, 50_000);
});
