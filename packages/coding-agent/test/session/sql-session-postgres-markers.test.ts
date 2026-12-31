/**
 * The PostgreSQL marker census. A one-message transaction cannot bind values, so the store renders each `@name`
 * marker of a statement as a literal of the type `PG_MARKER_TYPES` declares for its family. This census prepares
 * every PostgreSQL statement the store builds on a real server and reads the parameter types the server infers
 * (`pg_prepared_statements.parameter_types`). It requires that the map gives each family one of the types the
 * server infers for it, that the map has an entry for every family but `content` (never rendered) and none for a
 * family no statement has, and that every statement without `content`, rendered with the map, prepares on the
 * server: so the map rests on the server's own reading, not on a reading of the SQL by hand.
 *
 * Runs only when `OMP_TEST_SQL_POSTGRES_URL` names a server.
 */
import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import {
	PG_MARKER_TYPES,
	pgMarkerFamily,
	pgRenderStatement,
} from "../../src/session/sql-session-postgres-group";
import type { PgLiteralType, PgLiteralValue } from "../../src/session/sql-session-postgres-literal";
import { SqlSessionStorage, sqlSessionStorageQueriesForTest } from "../../src/session/sql-session-storage";

const pgUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;

interface CensusStatement {
	readonly where: string;
	readonly sql: string;
	readonly params: readonly string[];
	readonly template: string;
}

/** The families no statement renders: transcript text and blob bytes go only in bound statements. */
const BOUND_ONLY = new Set(["content"]);

/** The renderer's type for a type name `pg_prepared_statements` gives. */
const SERVER_TYPES: Readonly<Record<string, PgLiteralType>> = {
	text: "text",
	bigint: "int8",
	integer: "int4",
	"text[]": "text[]",
};

/** A value of `type` for a rendered prepare (nothing runs, so any value of the type does). */
function sample(type: PgLiteralType): PgLiteralValue {
	if (type === "text[]") return ["census"];
	if (type === "text") return "census";
	if (type === "bool") return true;
	return 1;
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
		out.push({ where, sql: value.sql, params: value.params, template: value.template });
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) => collect(item, `${where}[${index}]`, out, seen));
		return;
	}
	for (const [key, item] of Object.entries(value)) collect(item, where ? `${where}.${key}` : key, out, seen);
}

const family = pgMarkerFamily;

describe.skipIf(!pgUrl)("PostgreSQL marker census", () => {
	it("renders every marker family as a type the server infers for it, and every rendered statement prepares", async () => {
		const table = `census_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const leaseTable = `${table}_leases`;
		const client = new SQL(pgUrl!, { max: 2 });
		const store = await SqlSessionStorage.create({ client, table, leaseTable });
		const statements: CensusStatement[] = [];
		collect(sqlSessionStorageQueriesForTest("postgres", table, leaseTable, "public"), "", statements, new Set());
		const connection = await client.reserve();
		const types = new Map<string, Map<string, string[]>>();
		const refused: string[] = [];
		const renderRefused: string[] = [];
		const boundOnly: string[] = [];
		let prepared = 0;
		let rendered = 0;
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
				// The same statement as a one-message transaction sends it: every marker a literal of the map's type.
				if (statement.params.some(param => BOUND_ONLY.has(family(param)))) {
					boundOnly.push(statement.where);
					continue;
				}
				const values: Record<string, PgLiteralValue> = {};
				for (const param of statement.params) {
					const type = PG_MARKER_TYPES[family(param)];
					if (type !== undefined) values[param] = sample(type);
				}
				try {
					await connection.unsafe(`PREPARE ${name}_r AS ${pgRenderStatement(statement, values)}`);
					await connection.unsafe(`DEALLOCATE ${name}_r`);
					rendered++;
				} catch (err) {
					renderRefused.push(
						`${statement.where}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
					);
				}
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
		console.log(`census rendered: ${rendered}; bound only: ${JSON.stringify(boundOnly)}`);
		console.log(`census render refused: ${JSON.stringify(renderRefused)}`);
		for (const [name, byType] of types) {
			if (byType.size > 1) console.log(`census several types @${name}: ${JSON.stringify(Object.fromEntries(byType))}`);
		}
		// Each family the map renders gets a type the server infers for it somewhere (`len` and `take` stand inside
		// explicit integer casts where the server infers `integer`; the rendered prepare covers those statements).
		const wrong = [...types]
			.filter(([name]) => !BOUND_ONLY.has(name))
			.filter(([name, byType]) => {
				const declared = PG_MARKER_TYPES[name];
				return declared === undefined || ![...byType.keys()].some(type => SERVER_TYPES[type] === declared);
			})
			.map(([name, byType]) => `${name}: map ${PG_MARKER_TYPES[name] ?? "none"}, server ${[...byType.keys()]}`);
		const unused = Object.keys(PG_MARKER_TYPES).filter(name => !types.has(name));
		expect(prepared).toBeGreaterThan(20);
		expect(refused).toEqual([]);
		expect(wrong).toEqual([]);
		expect(unused).toEqual([]);
		expect(renderRefused).toEqual([]);
		expect(rendered).toBe(prepared - boundOnly.length);
	});
});
