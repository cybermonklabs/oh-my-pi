/**
 * `OMP_SESSION_SQL_LEASE_HOLDER` names the holder the SQL session store claims sessions as, so whoever starts omp
 * knows the holder its lease rows name (INFRA-9380's actor PID 1 compares it with `omp session store-check`).
 * Exactly 32 lower-case hexadecimal digits is a holder; unset leaves the store a random one; any other value, an
 * empty one or one with surrounding whitespace included, refuses start, and refuses `store-check`, before any
 * connection (INFRA-9495 `fd-omp-direct-tls`).
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	checkSessionStore,
	resolveSessionStorage,
	SessionStorageConfigError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

const VARIABLE = "OMP_SESSION_SQL_LEASE_HOLDER";
const HOLDER = "0123456789abcdef0123456789abcdef";
const SESSION = "01a1f700-0000-7000-8000-0000000c0e01";
const PG_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

/** A TCP listener that counts the connections it accepts and ends each at once. */
function countingListener() {
	let connections = 0;
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				connections++;
				socket.end();
			},
			data() {},
		},
	});
	return { port: listener.port, connections: () => connections, stop: () => listener.stop(true) };
}

describe(VARIABLE, () => {
	const cleanup: Array<() => void> = [];
	afterEach(() => {
		for (const step of cleanup.splice(0).reverse()) step();
	});

	/**
	 * Open the sql storage (`resolve`) or run `store-check`'s read (`check`) on a listener with `holder` set
	 * (`undefined`: unset); what was thrown, if anything, and the connections seen.
	 */
	async function start(holder: string | undefined, via: "resolve" | "check") {
		const listener = countingListener();
		cleanup.push(listener.stop);
		const dir = TempDir.createSync("@omp-holder-env-");
		cleanup.push(() => dir.removeSync());
		const dsnFile = dir.join("dsn");
		await Bun.write(dsnFile, `postgres://omp@127.0.0.1:${listener.port}/omp?sslmode=disable&connect_timeout=5`);
		const env: Record<string, string> = { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
		if (holder !== undefined) env[VARIABLE] = holder;
		const opening =
			via === "resolve"
				? resolveSessionStorage({ settings: Settings.isolated(), env })
				: checkSessionStore({ settings: Settings.isolated(), env, sessionId: SESSION });
		const thrown = await opening.then(
			() => undefined,
			(err: unknown) => err,
		);
		return { thrown, connections: listener.connections() };
	}

	const refused = [
		["upper-case digits", HOLDER.toUpperCase()],
		["31 digits", HOLDER.slice(1)],
		["33 digits", `${HOLDER}0`],
		["a digit outside hexadecimal", `${HOLDER.slice(1)}g`],
		["a holder with a space before it", ` ${HOLDER}`],
		["a holder with a newline after it", `${HOLDER}\n`],
		["spaces only", "   "],
		["an empty value", ""],
	] as const;

	for (const via of ["resolve", "check"] as const) {
		for (const [what, value] of refused) {
			it(`${via}: refuses ${what} before any connection`, async () => {
				const { thrown, connections } = await start(value, via);
				expect(thrown).toBeInstanceOf(SessionStorageConfigError);
				expect((thrown as Error).message).toContain(VARIABLE);
				expect(connections).toBe(0);
			}, 30_000);
		}

		for (const [what, value] of [
			["a holder", HOLDER],
			["unset", undefined],
		] as const) {
			it(`${via}: control: ${what} goes on to connect`, async () => {
				const { thrown, connections } = await start(value, via);
				expect(connections).toBeGreaterThan(0);
				if (via === "resolve") {
					// The store fails to open on a listener that ends every connection, for a reason other than the holder.
					expect(thrown).toBeInstanceOf(Error);
					expect((thrown as Error).message).not.toContain(VARIABLE);
				} else {
					// store-check reports a store that could not open; it throws only for a configuration fault.
					expect(thrown).toBeUndefined();
				}
			}, 30_000);
		}
	}
});

describe.skipIf(!PG_URL)(`${VARIABLE} on PostgreSQL`, () => {
	/**
	 * A database of its own, the store opened through `resolveSessionStorage` with `holder`: the holder its lease row
	 * names, and `lease.holder` of `store-check` run with the same environment.
	 */
	async function claimedAs(holder: string | undefined): Promise<{ row?: string; check?: string }> {
		const name = `omp_holder_env_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
		const server = new SQL(PG_URL!);
		await server.unsafe(`CREATE DATABASE ${name}`);
		const url = new URL(PG_URL!);
		url.pathname = `/${name}`;
		const admin = new SQL(url.toString());
		const dir = TempDir.createSync("@omp-holder-env-pg-");
		try {
			const dsnFile = dir.join("dsn");
			await Bun.write(dsnFile, url.toString());
			const env: Record<string, string> = { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile };
			if (holder !== undefined) env[VARIABLE] = holder;
			const store = (await resolveSessionStorage({ settings: Settings.isolated(), env })) as SqlSessionStorage;
			const file = path.join(dir.path(), "sessions", `2026-12-29T00-00-00-000Z_${SESSION}.jsonl`);
			const release = await store.acquireSessionClaim?.(SESSION, file, { waitMs: 5000 });
			expect(release).toBeInstanceOf(Function);
			await store.drain();
			const [row] = (await admin.unsafe("SELECT holder FROM omp_session_leases WHERE session_id = $1", [
				SESSION,
			])) as Array<{ holder: string }>;
			const report = await checkSessionStore({ settings: Settings.isolated(), env, sessionId: SESSION });
			expect(report.read).toBe("row");
			release?.();
			return { row: row?.holder, check: report.lease?.holder };
		} finally {
			await admin.end().catch(() => undefined);
			try {
				// Not swallowed: a database left on the server fails the case. Only the drop's own login connects to it,
				// so the drop can end every connection on it.
				await server.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
			} finally {
				await server.end().catch(() => undefined);
				dir.removeSync();
			}
		}
	}

	it("claims sessions as the holder the variable names, which store-check reports as stored", async () => {
		expect(await claimedAs(HOLDER)).toEqual({ row: HOLDER, check: HOLDER });
	}, 60_000);

	it("control: unset, the store claims as a holder of its own, which fails the exact match", async () => {
		const { row, check } = await claimedAs(undefined);
		expect(row).toBeString();
		expect(check).toBe(row);
		expect(row).not.toBe(HOLDER);
	}, 60_000);
});
