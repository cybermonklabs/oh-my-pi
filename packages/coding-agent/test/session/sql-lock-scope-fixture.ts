/**
 * Helpers for the tests that check which rows a SQL session write locks on MySQL: probes of other transactions' locks,
 * the isolation level of the store's transactions, and a read view that holds InnoDB's purge back.
 */
import { SQL } from "bun";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { reserveWrapped } from "./sql-session-lease-fixture";

/** Which of `rows` (a table and a path) another transaction holds a lock on: a `NOWAIT` lock of each fails. */
export async function heldRows(
	probe: SQL,
	table: string,
	rows: Array<[string, string]>,
): Promise<Record<string, boolean>> {
	const held: Record<string, boolean> = {};
	for (const [name, path] of rows) {
		const key = `${name.slice(table.length) || "session"} ${path}`;
		try {
			await probe.transaction(transaction =>
				transaction.unsafe(`SELECT path FROM ${name} WHERE path = ? FOR UPDATE NOWAIT`, [path]),
			);
			held[key] = false;
		} catch (error) {
			if (!/NOWAIT is set/.test(String(error))) throw error;
			held[key] = true;
		}
	}
	return held;
}

/** A session's row and its parts, as {@link heldRows} probes them. */
export const rowAndParts = (table: string, path: string): Array<[string, string]> => [
	[table, path],
	[`${table}_parts`, path],
];

/** `client`, which runs `after` after each statement of its transactions, before the statement's result returns. */
export function afterStatements(
	client: SqlSessionStorageClient,
	after: (query: string, values: unknown[]) => Promise<void> | void,
): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback =>
			client.transaction(transaction =>
				callback({
					async unsafe(query, values) {
						const result = await transaction.unsafe(query, values);
						await after(query, [...(values ?? [])]);
						return result;
					},
				}),
			),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => connection),
	};
}

/** `client`, whose transactions run at `level`, whatever the server's default level (MySQL). */
export function atLevel(
	client: SqlSessionStorageClient,
	level: "READ COMMITTED" | "REPEATABLE READ",
): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback =>
			client.transaction(async transaction => {
				// The client began the transaction at the session's level: begin it again, at `level`.
				await transaction.unsafe("ROLLBACK");
				await transaction.unsafe(`SET TRANSACTION ISOLATION LEVEL ${level}`);
				await transaction.unsafe("START TRANSACTION");
				return callback(transaction);
			}),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => connection),
	};
}

/**
 * Open a read view on a connection of its own, as any long transaction on the server does: InnoDB then purges no
 * row deleted after it opened. Answers the function that closes it.
 */
export async function holdPurge(dsn: string): Promise<() => Promise<void>> {
	const client = new SQL(dsn);
	const view = await client.reserve();
	// A consistent snapshot is a read view only at REPEATABLE READ.
	await view.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
	await view.unsafe("START TRANSACTION WITH CONSISTENT SNAPSHOT");
	return async () => {
		await view.unsafe("ROLLBACK");
		view.release();
		await client.close();
	};
}
