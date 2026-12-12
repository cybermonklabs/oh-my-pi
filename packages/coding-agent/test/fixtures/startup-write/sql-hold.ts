import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SQL } from "bun";
import type { ProbeRecord, WriteControl } from "./write-control";

type BunSql = InstanceType<typeof SQL>;

/** The reserved-connection shape a fork PostgreSQL store requires; upstream never calls it. */
interface ReservedConnection extends SqlSessionStorageTransaction {
	release(): void;
	close(): Promise<void>;
}

type GatedSqlClient = SqlSessionStorageClient & { reserve(): Promise<ReservedConnection> };

const MUTATION = /^\s*(?:WITH\b[\s\S]*?\b)?(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|MERGE)\b/i;

function classify(query: string, table: string): string {
	if (/^\s*WITH\b/i.test(query) && query.includes(`${table}_parts`)) return "append";
	if (query.startsWith(`INSERT INTO ${table} (path, content, mtime_ms) VALUES`)) return "append";
	if (query.includes("DO NOTHING")) return "create-if-missing";
	if (/^\s*UPDATE\b/i.test(query) && /\bSET content\b/.test(query)) return "size-checked-update";
	if (query.includes(`${table}_parts`)) return "staged-part";
	return "full";
}

/** The fork's streamed full write stages parts under `<path>#staging-…` before one final swap. */
const STAGING = "#staging-";

/**
 * Wrap one real Bun SQL client for a host's own SqlSessionStorage. Every content
 * statement whose bound values carry the target marker is held or refused before it
 * is forwarded, on the pooled client, transaction handles and each reserved connection.
 * A reserved connection's later COMMIT is the acknowledgement point for lost-reply faults.
 * Release/close always reach the same real connection. Imports no workspace values.
 */
export function gateSqlClient(
	client: BunSql,
	table: string,
	control: WriteControl,
	record: ProbeRecord,
	...ownedTables: string[]
): GatedSqlClient {
	// Staging paths whose parts carried the target; the later swap publishes them without note text.
	const stagedTargets = new Set<string>();
	const gate = (executor: SqlSessionStorageTransaction, transactional: boolean): SqlSessionStorageTransaction => {
		let carried: string | undefined;
		return {
			async unsafe(query: string, values: unknown[] = []): Promise<SqlSessionStorageResult> {
				if (MUTATION.test(query) && ![table, ...ownedTables].some(name => query.includes(name))) {
					throw new Error("Refusing a SQL mutation outside the probe-owned tables");
				}
				record("sql_statement", { query: query.slice(0, 240), transactional });
				if (carried && /(?:^|;)\s*COMMIT\b/i.test(query)) {
					const file = carried;
					carried = undefined;
					return control.commit(file, () => executor.unsafe(query, values));
				}
				if (/(?:^|;)\s*ROLLBACK\b/i.test(query)) carried = undefined;
				const paths = values.filter(
					(value): value is string => typeof value === "string" && value.startsWith("/") && !value.includes("\n"),
				);
				const swapped = /^\s*UPDATE\b/i.test(query) ? paths.find(value => stagedTargets.has(value)) : undefined;
				if (swapped) {
					const file = paths.find(value => value !== swapped && !value.includes(STAGING));
					if (!file) throw new Error("Unrecognized staged swap without a live session path; no verdict is valid");
					stagedTargets.delete(swapped);
					const result = await control.publish(
						file,
						`staged ${swapped}`,
						"staged-swap",
						() => executor.unsafe(query, values),
						transactional,
						true,
					);
					if (transactional) carried = file;
					return result;
				}
				const body = values.find(value => typeof value === "string" && value.includes(control.marker));
				if (typeof body !== "string" || !MUTATION.test(query)) return executor.unsafe(query, values);
				const file = paths[0];
				if (!file) throw new Error("Unrecognized SQL publication without a session path; no verdict is valid");
				if (file.includes(STAGING)) {
					// Staged parts publish nothing until the swap; hold them, never acknowledge them.
					stagedTargets.add(file);
					return control.publish(file, body, "staged-part", () => executor.unsafe(query, values), true);
				}
				const result = await control.publish(
					file,
					body,
					classify(query, table),
					() => executor.unsafe(query, values),
					transactional,
				);
				if (transactional) carried = file;
				return result;
			},
		};
	};
	const pooled = gate(client, false);
	return {
		options: { adapter: "postgres" },
		unsafe: (query, values) => pooled.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(gate(transaction, true))),
		end: () => client.end(),
		async reserve() {
			const connection = await client.reserve();
			const gated = gate(connection, true);
			return {
				unsafe: (query, values) => gated.unsafe(query, values),
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
}

/**
 * Independent read through a separate, unwrapped client: root row, then fork parts in
 * offset order. One statement, so PostgreSQL reads both from a single snapshot.
 */
export async function readSqlBacking(reader: BunSql, table: string, file: string): Promise<string> {
	const [{ parts }] = (await reader.unsafe("SELECT to_regclass($1) IS NOT NULL AS parts", [
		`${table}_parts`,
	])) as Array<{
		parts: boolean;
	}>;
	const appended = parts
		? ` || coalesce((SELECT string_agg(p.content, '' ORDER BY p.start_offset) FROM ${table}_parts p WHERE p.path = r.path), '')`
		: "";
	const rows = (await reader.unsafe(
		`SELECT coalesce(r.content, '')${appended} AS content FROM ${table} r WHERE r.path = $1`,
		[file],
	)) as Array<{ content: string }>;
	return rows[0]?.content ?? "";
}
