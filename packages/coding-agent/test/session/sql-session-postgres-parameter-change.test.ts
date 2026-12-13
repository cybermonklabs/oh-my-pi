/**
 * Stock PostgreSQL has no `google_db_advisor.test_hook`, which Cloud SQL hid
 * from logins and refused with 42501 during maintenance on 2026-12-13. The
 * client here substitutes `dynamic_library_path` for that one parameter,
 * without changing the store's inventory or production code. PostgreSQL
 * decides visibility and privileges: `dynamic_library_path` is visible only
 * with `pg_read_all_settings` and settable by a non-superuser only with
 * `GRANT SET ON PARAMETER`. Each phase checks those facts as the login.
 *
 * One live store writes, reads, claims sessions and beats through four phases:
 * listed and settable, hidden and refused, relisted and refused, and settable
 * again. In the settable phases a read outside each opening proves a hostile
 * value existed, and a read inside proves the database's reset_val applies.
 * This file also runs unchanged at the baseline tag as a negative control.
 *
 * `OMP_TEST_SQL_POSTGRES_URL` reaches the test database directly or through
 * PgBouncer, which must accept a new role with a password. Unset, the case
 * skips. `OMP_TEST_SQL_POSTGRES_ADMIN_URL` must reach that database directly
 * as a superuser, to create the role, change grants and remove test objects.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { rejection, until } from "./sql-session-lease-fixture";

const STORE_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;
const PARAMETER = "google_db_advisor.test_hook";
const STAND_IN = "dynamic_library_path";
const LEFT_VALUE = "/omp-left-setting:$libdir";
const REPAIR_WARNING = "SqlSessionStorage closed a PostgreSQL connection it cannot repair";
const LEASE = { expiryMs: 3000, heartbeatMs: 200 };
const WAIT_MS = 10_000;

type Row = Record<string, unknown>;

function session(n: number): { id: string; file: string; header: string } {
	const id = `01a1f5a0-0000-7000-8000-00000000000${n}`;
	return { id, file: `/sessions/p/2026-12-13T10-18-15-000Z_${id}.jsonl`, header: `{"type":"session","id":"${id}"}\n` };
}
const FIRST = session(1);
const SECOND = session(2);
const THIRD = session(3);

function line(n: number): string {
	return `{"type":"message","id":"m${n}"}\n`;
}

interface Setting {
	readonly pid: unknown;
	readonly read_only: unknown;
	readonly setting: unknown;
	readonly reset_val: unknown;
}

interface Opening {
	readonly before: Setting;
	readonly inside: Setting;
}

interface StandIn {
	readonly client: SqlSessionStorageClient;
	leave: boolean;
	active: number;
	readonly openings: Opening[];
}

function standIn(client: SQL): StandIn {
	const state: StandIn = {
		leave: false,
		active: 0,
		openings: [],
		client: {
			options: client.options,
			unsafe: () => Promise.reject(new Error("the store sent a statement outside a reserved connection")),
			transaction: () => Promise.reject(new Error("the store opened a transaction outside a reserved connection")),
			async reserve() {
				const connection = await client.reserve();
				const observe = async (): Promise<Setting> => {
					const [row] = (await connection.unsafe(
						"SELECT pg_catalog.pg_backend_pid() AS pid, " +
							"pg_catalog.current_setting('transaction_read_only') AS read_only, setting, reset_val " +
							`FROM pg_catalog.pg_settings WHERE name = '${STAND_IN}'`,
					)) as Setting[];
					if (!row) throw new Error(`pg_settings did not list ${STAND_IN} while leaving a hostile value`);
					return row;
				};
				let before: Setting | undefined;
				const leaving = state.leave;
				if (leaving) {
					state.active++;
					try {
						await connection.unsafe(`SET ${STAND_IN} = '${LEFT_VALUE}'`);
						before = await observe();
					} catch (err) {
						state.active--;
						await connection.close();
						throw err;
					}
				}
				return {
					async unsafe(query, values) {
						const result = await connection.unsafe(
							query.replaceAll(PARAMETER, STAND_IN),
							values?.map(value => (value === PARAMETER ? STAND_IN : value)),
						);
						if (query.startsWith("BEGIN ") && before) {
							state.openings.push({ before, inside: await observe() });
						}
						// The unchanged baseline reads parameter names into its opening cache.
						for (const row of result as unknown[]) {
							if (row !== null && typeof row === "object" && "name" in row && row.name === STAND_IN) {
								row.name = PARAMETER;
							}
						}
						return result;
					},
					release: () => {
						if (leaving) state.active--;
						return connection.release();
					},
					close: () => {
						if (leaving) state.active--;
						return connection.close();
					},
				};
			},
		},
	};
	return state;
}

function expectReset(openings: readonly Opening[]): void {
	for (const { before, inside } of openings) {
		expect(before.setting).toBe(LEFT_VALUE);
		expect(before.setting).not.toBe(before.reset_val);
		expect(inside.setting).toBe(inside.reset_val);
		expect(inside.setting).not.toBe(LEFT_VALUE);
	}
	// A transaction-mode pooler can move between backends outside BEGIN; both
	// modes must also prove a reset on the backend that held the hostile value.
	for (const readOnly of ["on", "off"]) {
		expect(openings.some(({ before, inside }) => inside.read_only === readOnly && before.pid === inside.pid)).toBe(
			true,
		);
	}
}

function failure(operation: Promise<unknown>): Promise<unknown> {
	return operation.then(
		() => undefined,
		(err: unknown) => err,
	);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe.skipIf(!STORE_URL)("a PostgreSQL session store while the server changes its parameters", () => {
	it("keeps writing, reading, claiming and beating as visibility and SET privileges change and return", async () => {
		if (!ADMIN_URL)
			throw new Error("set OMP_TEST_SQL_POSTGRES_ADMIN_URL: the case grants and revokes as a superuser");
		const suffix = `${process.pid}_${Date.now().toString(36)}`;
		const login = `"omp_parameters_${suffix}"`;
		const password = crypto.randomUUID();
		const table = `omp_parameters_${suffix}`;
		const leaseTable = `${table}_lease`;
		const loginUrl = new URL(STORE_URL ?? "");
		loginUrl.username = encodeURIComponent(`omp_parameters_${suffix}`);
		loginUrl.password = encodeURIComponent(password);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const refusals = (from: number): Row[] =>
			warn.mock.calls
				.slice(from)
				.filter(([message, context]) => message === REPAIR_WARNING && (context as Row).sqlstate === "42501")
				.map(([, context]) => context as Row);
		const admin = new SQL(ADMIN_URL, { max: 1 });
		const asLogin = new SQL(loginUrl.toString(), { max: 1 });
		const client = new SQL(loginUrl.toString(), { max: 4 });
		let storage: SqlSessionStorage | undefined;
		try {
			await admin.unsafe(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'`);
			await admin.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${login}`);
			await admin.unsafe(`GRANT pg_read_all_settings TO ${login}`);
			await admin.unsafe(`GRANT SET ON PARAMETER ${STAND_IN} TO ${login}`);
			const access = async () => {
				const [row] = (await asLogin.unsafe(
					`SELECT (SELECT count(*) FROM pg_catalog.pg_settings WHERE name = '${STAND_IN}')::int AS listed, ` +
						`pg_catalog.has_parameter_privilege('${STAND_IN}', 'SET') AS settable`,
				)) as Row[];
				return { listed: row?.listed === 1, settable: row?.settable === true };
			};
			const heartbeatAt = async (sessionId: string): Promise<number> => {
				const [row] = (await admin.unsafe(`SELECT heartbeat_at FROM "public".${leaseTable} WHERE session_id = $1`, [
					sessionId,
				])) as Row[];
				return Number(row?.heartbeat_at ?? 0);
			};
			const beats = async (sessionId: string) => {
				const before = await heartbeatAt(sessionId);
				expect(before).toBeGreaterThan(0);
				await until(async () => (await heartbeatAt(sessionId)) > before, WAIT_MS, {
					what: `a heartbeat of ${sessionId}`,
					pollMs: 50,
				});
			};

			expect(await access()).toEqual({ listed: true, settable: true });
			const wire = standIn(client);
			storage = await SqlSessionStorage.create({
				client: wire.client,
				table,
				leaseTable,
				claims: true,
				lease: LEASE,
			});
			const store = storage;
			const claim = store.acquireSessionClaim;
			if (!claim) throw new Error("a store that claims sessions has acquireSessionClaim");
			wire.leave = true;
			await claim(FIRST.id, FIRST.file);
			await store.writeText(FIRST.file, FIRST.header);
			const writer = store.openWriter(FIRST.file);
			await writer.append(line(1));
			await writer.flush();
			expect(await store.readText(FIRST.file)).toBe(`${FIRST.header}${line(1)}`);
			await beats(FIRST.id);
			wire.leave = false;
			// A reservation that read leave before it turned false could send its SET after the revoke and be refused.
			await until(() => wire.active === 0, WAIT_MS, { what: "the hostile-value reservations to end", pollMs: 10 });
			expectReset(wire.openings.splice(0));

			const hidden = warn.mock.calls.length;
			await admin.unsafe(`REVOKE pg_read_all_settings FROM ${login}`);
			await admin.unsafe(`REVOKE SET ON PARAMETER ${STAND_IN} FROM ${login}`);
			expect(await access()).toEqual({ listed: false, settable: false });
			expect(
				await rejection(asLogin.begin(transaction => transaction.unsafe(`SET LOCAL ${STAND_IN} TO DEFAULT`))),
			).toMatchObject({ errno: "42501" });
			expect(await failure(writer.append(line(2)).then(() => writer.flush()))).toBeUndefined();
			expect(await store.readText(FIRST.file)).toBe(`${FIRST.header}${line(1)}${line(2)}`);
			expect(await failure(claim(SECOND.id, SECOND.file))).toBeUndefined();
			expect(await failure(store.writeText(SECOND.file, SECOND.header))).toBeUndefined();
			expect(await failure(store.writeText(SECOND.file, `${SECOND.header}${line(3)}`))).toBeUndefined();
			expect(await store.readText(SECOND.file)).toBe(`${SECOND.header}${line(3)}`);
			await beats(FIRST.id);
			await beats(SECOND.id);
			for (const { id } of [FIRST, SECOND]) expect(store.sessionClaimLost?.(id)).toBe(false);
			expect(refusals(hidden)).toEqual([]);

			const relisted = warn.mock.calls.length;
			await admin.unsafe(`GRANT pg_read_all_settings TO ${login}`);
			expect(await access()).toEqual({ listed: true, settable: false });
			expect(
				await rejection(asLogin.begin(transaction => transaction.unsafe(`SET LOCAL ${STAND_IN} TO DEFAULT`))),
			).toMatchObject({ errno: "42501" });
			expect(await failure(writer.append(line(4)).then(() => writer.flush()))).toBeUndefined();
			expect(await failure(claim(THIRD.id, THIRD.file))).toBeUndefined();
			expect(await failure(store.writeText(THIRD.file, THIRD.header))).toBeUndefined();
			expect(await store.readText(FIRST.file)).toBe(`${FIRST.header}${line(1)}${line(2)}${line(4)}`);
			expect(await failure(store.writeText(THIRD.file, `${THIRD.header}${line(5)}`))).toBeUndefined();
			expect(await store.readText(THIRD.file)).toBe(`${THIRD.header}${line(5)}`);
			for (const { id } of [FIRST, SECOND, THIRD]) {
				await beats(id);
				expect(store.sessionClaimLost?.(id)).toBe(false);
			}
			expect(refusals(relisted)).toEqual([]);

			await admin.unsafe(`GRANT SET ON PARAMETER ${STAND_IN} TO ${login}`);
			expect(await access()).toEqual({ listed: true, settable: true });
			wire.openings.length = 0;
			wire.leave = true;
			expect(await failure(writer.append(line(6)).then(() => writer.flush()))).toBeUndefined();
			expect(await failure(store.writeText(SECOND.file, `${SECOND.header}${line(3)}${line(7)}`))).toBeUndefined();
			expect(await store.readText(FIRST.file)).toBe(`${FIRST.header}${line(1)}${line(2)}${line(4)}${line(6)}`);
			expect(await store.readText(SECOND.file)).toBe(`${SECOND.header}${line(3)}${line(7)}`);
			expect(await store.readText(THIRD.file)).toBe(`${THIRD.header}${line(5)}`);
			for (const { id } of [FIRST, SECOND, THIRD]) {
				await beats(id);
				expect(store.sessionClaimLost?.(id)).toBe(false);
			}
			wire.leave = false;
			await until(() => wire.active === 0, WAIT_MS, { what: "the hostile-value reservations to end", pollMs: 10 });
			expectReset(wire.openings.splice(0));
			expect(await failure(writer.close())).toBeUndefined();
		} finally {
			await storage?.releaseHeldClaims?.().catch(() => undefined);
			await storage?.drain().catch(() => undefined);
			await client.close();
			await asLogin.close();
			await admin.unsafe(`DROP OWNED BY ${login}`).catch(() => undefined);
			await admin.unsafe(`DROP ROLE IF EXISTS ${login}`).catch(() => undefined);
			await admin.close();
		}
	}, 90_000);
});
