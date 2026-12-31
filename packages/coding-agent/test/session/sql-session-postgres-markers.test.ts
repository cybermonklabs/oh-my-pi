/**
 * The PostgreSQL marker census. A one-message transaction cannot bind values, so the store renders each `@name`
 * marker of a statement as a literal of the type it declares for that name. This census prepares every
 * PostgreSQL statement the store builds on a real server, reads the parameter types the server infers
 * (`pg_prepared_statements.parameter_types`), and requires one type per marker name across all statements, so that
 * one map of name to type can serve every statement.
 *
 * Runs only when `OMP_TEST_SQL_POSTGRES_URL` names a server.
 */
import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { SqlSessionStorage, sqlSessionStorageQueriesForTest } from "../../src/session/sql-session-storage";

const pgUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;

interface CensusStatement {
	readonly where: string;
	readonly sql: string;
	readonly params: readonly string[];
}

function isStatement(value: unknown): value is CensusStatement & { template: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"sql" in value &&
		"params" in value &&
		"template" in value &&
		typeof value.sql === "string" &&
		Array.isArray(value.params)
	);
}

/** Every statement reachable from the built queries: fields, array items, and builders called with a count of 2. */
function collect(value: unknown, where: string, out: CensusStatement[], seen: Set<unknown>): void {
	if (value === null || value === undefined || seen.has(value)) return;
	if (typeof value === "function") {
		let built: unknown;
		try {
			built = (value as (count: number) => unknown)(2);
		} catch {
			return;
		}
		collect(built, `${where}(2)`, out, seen);
		return;
	}
	if (typeof value !== "object") return;
	seen.add(value);
	if (isStatement(value)) {
		out.push({ where, sql: value.sql, params: value.params });
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) => collect(item, `${where}[${index}]`, out, seen));
		return;
	}
	for (const [key, item] of Object.entries(value)) collect(item, where ? `${where}.${key}` : key, out, seen);
}

/** A marker family: the name with its trailing digits made `#` (`p0`, `p1` are `p#`). */
const family = (name: string): string => name.replace(/\d+$/, "#");

describe.skipIf(!pgUrl)("PostgreSQL marker census", () => {
	it("gives every marker name one type across the store's PostgreSQL statements", async () => {
		const table = `census_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const leaseTable = `${table}_leases`;
		const client = new SQL(pgUrl!, { max: 2 });
		const store = await SqlSessionStorage.create({ client, table, leaseTable });
		const statements: CensusStatement[] = [];
		collect(sqlSessionStorageQueriesForTest("postgres", table, leaseTable, "public"), "", statements, new Set());
		const connection = await client.reserve();
		const types = new Map<string, Map<string, string[]>>();
		const refused: string[] = [];
		let prepared = 0;
		try {
			for (const [index, statement] of statements.entries()) {
				if (statement.params.length === 0) continue;
				const name = `census_${index}`;
				try {
					await connection.unsafe(`PREPARE ${name} AS ${statement.sql}`);
				} catch (err) {
					refused.push(`${statement.where}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
					continue;
				}
				prepared++;
				const [row] = (await connection.unsafe(
					`SELECT CAST(parameter_types AS text[]) AS types FROM pg_catalog.pg_prepared_statements WHERE name = '${name}'`,
				)) as Array<{ types: string[] }>;
				await connection.unsafe(`DEALLOCATE ${name}`);
				statement.params.forEach((param, i) => {
					const type = row?.types[i] ?? "missing";
					const byType = types.get(family(param)) ?? new Map<string, string[]>();
					byType.set(type, [...(byType.get(type) ?? []), statement.where]);
					types.set(family(param), byType);
				});
			}
		} finally {
			connection.release();
			for (const name of [table, `${table}_parts`, `${table}_ids`, `${table}_blobs`, `${table}_refs`, leaseTable]) {
				await client.unsafe(`DROP TABLE IF EXISTS public.${name} CASCADE`).catch(() => undefined);
			}
			await store.drain().catch(() => undefined);
			await client.close();
		}
		const map = Object.fromEntries([...types].map(([name, byType]) => [name, [...byType.keys()]]));
		console.log(`census: ${statements.length} statements, ${prepared} prepared with markers`);
		console.log(`census map: ${JSON.stringify(map)}`);
		console.log(`census refused: ${JSON.stringify(refused)}`);
		const conflicts = [...types].filter(([, byType]) => byType.size > 1);
		for (const [name, byType] of conflicts) {
			console.log(`census conflict @${name}: ${JSON.stringify(Object.fromEntries(byType))}`);
		}
		expect(prepared).toBeGreaterThan(20);
		expect(refused).toEqual([]);
		expect(conflicts.map(([name]) => name)).toEqual([]);
	});
});
