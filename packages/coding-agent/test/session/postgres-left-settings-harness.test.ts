/**
 * `reachesPostgresDirectly`, which picks the PostgreSQL tests' leg (direct or pooled), reads it from what the
 * endpoint answers, not from ports: the admin URL, PostgreSQL itself, reads direct even through a mapped port
 * (Docker's), and a PgBouncer URL reads pooled.
 *
 * Variables (each case is skipped without its own):
 * - `OMP_TEST_SQL_POSTGRES_ADMIN_URL`: PostgreSQL itself, as the settings test names it.
 * - `OMP_TEST_SQL_POSTGRES_POOL4_URL`: a PgBouncer entry, as the settings test names it.
 */
import { expect, it } from "bun:test";
import { reachesPostgresDirectly } from "./postgres-left-settings-harness";

const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;
const POOL4_URL = process.env.OMP_TEST_SQL_POSTGRES_POOL4_URL;

it.skipIf(!ADMIN_URL)("reads PostgreSQL itself as reached directly, whatever port maps to it", async () => {
	expect(await reachesPostgresDirectly(ADMIN_URL!)).toBe(true);
});

it.skipIf(!POOL4_URL)("control: reads a PgBouncer entry as not reached directly", async () => {
	expect(await reachesPostgresDirectly(POOL4_URL!)).toBe(false);
});
