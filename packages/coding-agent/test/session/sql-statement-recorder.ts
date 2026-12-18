/**
 * A client wrapper for the SQL session store tests that count what a store reads: every statement the
 * store sends, with the values it bound, on the client, in its transactions and on its reserved
 * connections (PostgreSQL sends every statement on one).
 */
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { reserveWrapped } from "./sql-session-lease-fixture";

/** A statement a store sent, and the values it bound. */
export interface SentStatement {
	sql: string;
	values: unknown[];
}

/**
 * `client`, recording each statement in `sent` while `recording()` holds; with `answer`, a statement it
 * answers (returns rows for) is not sent to the server; with `before`, each statement waits for what
 * `before` does first (another connection's write, say).
 */
export function recordingClient(
	client: SqlSessionStorageClient,
	sent: SentStatement[] | ((statement: SentStatement) => void),
	options: {
		recording?: () => boolean;
		answer?: (sql: string) => unknown[] | undefined;
		before?: (sql: string, values: readonly unknown[]) => Promise<void> | undefined;
	} = {},
): SqlSessionStorageClient {
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (options.recording?.() !== false) {
				const statement = { sql: query, values: [...(values ?? [])] };
				if (typeof sent === "function") sent(statement);
				else sent.push(statement);
			}
			const send = () => {
				const answered = options.answer?.(query);
				if (answered !== undefined)
					return Promise.resolve(Object.assign(answered, { command: "SELECT", count: 0 }));
				return executor.unsafe(query, values);
			};
			const waiting = options.before?.(query, values ?? []);
			return waiting ? waiting.then(send) : send();
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}
