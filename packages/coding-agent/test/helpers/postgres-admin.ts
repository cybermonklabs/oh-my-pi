/**
 * The PostgreSQL login a test makes its roles through. The store's login
 * (`OMP_TEST_SQL_POSTGRES_URL`) may have no CREATEROLE, as a managed server's
 * store login has none. So a case that makes a role makes, grants and drops it
 * through `OMP_TEST_SQL_POSTGRES_ADMIN_URL`, a superuser of the same server and
 * database, and is skipped when that variable is unset.
 */
import { SQL } from "bun";

/** `OMP_TEST_SQL_POSTGRES_ADMIN_URL`: a superuser of the store's server, on the store's database. */
export const POSTGRES_ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;

/** A client of {@link POSTGRES_ADMIN_URL}. */
export type PostgresAdmin = InstanceType<typeof SQL>;

/** What runs a statement as the admin: a {@link PostgresAdmin}, or a fixture's client of the admin URL. */
export interface AdminStatements {
	unsafe(query: string, values?: unknown[]): Promise<unknown>;
}

const announced = new Set<string>();

/**
 * Whether `cases`, cases that make a role, are skipped: they are when OMP_TEST_SQL_POSTGRES_ADMIN_URL is unset. A
 * run against PostgreSQL (OMP_TEST_SQL_POSTGRES_URL set) then says so once for `cases`, so its output gives the
 * reason they did not run.
 */
export function skipsWithoutAdmin(cases: string): boolean {
	if (POSTGRES_ADMIN_URL) return false;
	if (process.env.OMP_TEST_SQL_POSTGRES_URL && !announced.has(cases)) {
		announced.add(cases);
		console.warn(`skipped, needs OMP_TEST_SQL_POSTGRES_ADMIN_URL (they make a role): ${cases}`);
	}
	return true;
}

/** A client of {@link POSTGRES_ADMIN_URL}, on `database` when given (a database the test made), else on its own. */
export function openPostgresAdmin(database?: string): PostgresAdmin {
	if (!POSTGRES_ADMIN_URL) throw new Error("this case makes a role: set OMP_TEST_SQL_POSTGRES_ADMIN_URL");
	const url = new URL(POSTGRES_ADMIN_URL);
	if (database !== undefined) url.pathname = `/${database}`;
	return new SQL(url.toString(), { max: 1 });
}

/**
 * Drop `role` when `drops` is disposed: first what it owns in the admin's database and the grants it holds there
 * (`DROP OWNED BY`), then the role. Each is a step of its own, so the role goes even if the first throws. Register
 * right after the role is made, so a statement that fails after that still drops it.
 */
export function dropRoleOnDispose(drops: AsyncDisposableStack, admin: AdminStatements, role: string): void {
	// The stack runs the last deferred first.
	drops.defer(async () => {
		await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
	});
	drops.defer(async () => {
		await admin.unsafe(`DROP OWNED BY ${role}`);
	});
}

/**
 * Give `role` the password `loginUrl` carries, when the role has none. A role
 * made without a password cannot log in where the server asks for one
 * (scram-sha-256, as over TLS to a managed server), and the test logs in as the
 * role with that URL. A role made with a password keeps it. `admin` runs as a
 * superuser: only a superuser may read `pg_authid`.
 */
export async function giveLoginPassword(admin: AdminStatements, role: string, loginUrl: string): Promise<void> {
	const password = decodeURIComponent(new URL(loginUrl).password);
	if (password === "") return;
	const [row] = (await admin.unsafe(
		"SELECT rolpassword IS NULL AS none FROM pg_catalog.pg_authid WHERE rolname = $1",
		[role],
	)) as Array<{ none: boolean }>;
	if (row?.none) await admin.unsafe(`ALTER ROLE ${role} PASSWORD '${password.replaceAll("'", "''")}'`);
}
