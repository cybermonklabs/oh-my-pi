/**
 * The store's logs of a failed lease step (a heartbeat, a read of a lease row, a release) name the failure by its
 * operation, phase, SQLSTATE, backend PID and Bun's error code, never by the driver's message: a driver's or a
 * pooler's text can quote a connection string, and the logger writes what it is given.
 */
import { expect, spyOn, test } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import {
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	until,
} from "./sql-session-lease-fixture";

const ID = "01a1f000-0000-7000-8000-00000000c1a1";
/** Driver text as a driver or a pooler could word a failure: it quotes the server it tried. */
const DRIVER_TEXT = "connection to postgres://db.example:5432/sessions failed (lease log probe)";
const HEARTBEAT_FAILED = "SqlSessionStorage lease heartbeat failed";
const READ_FAILED = "SqlSessionStorage could not read a session lease";
const RELEASE_FAILED = "SqlSessionStorage could not release a session lease";

/** Whether `value` (a string, an error's message or cause, or anything an array or object holds) holds `text`. */
function holds(value: unknown, text: string, depth = 0): boolean {
	if (depth > 8) return false;
	if (typeof value === "string") return value.includes(text);
	if (value instanceof Error) return value.message.includes(text) || holds(value.cause, text, depth + 1);
	if (Array.isArray(value)) return value.some(item => holds(item, text, depth + 1));
	if (value !== null && typeof value === "object")
		return Object.values(value).some(item => holds(item, text, depth + 1));
	return false;
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	test.skipIf(!url || (adapter === "postgres" && POSTGRES_TRANSACTION_POOLER))(
		`a failed lease step on ${adapter} is logged by its codes, and no log at any level holds the driver's text`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			const code = adapter === "postgres" ? "ERR_POSTGRES_SERVER_ERROR" : "ERR_MYSQL_SERVER_ERROR";
			// A server error worded with driver text, as each driver shapes one.
			const failure = () =>
				Object.assign(
					new Error(DRIVER_TEXT),
					adapter === "postgres"
						? { name: "PostgresError", code, errno: "XX000", severity: "ERROR" }
						: { name: "MySQLError", code, errno: 1105, sqlState: "HY000" },
				);
			let failing = false;
			// Every statement that names the lease table fails while `failing`, before it reaches the server.
			const failingLeases = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				unsafe(query, values) {
					if (failing && query.includes(db.leaseTable)) return Promise.reject(failure());
					return executor.unsafe(query, values);
				},
			});
			const storage = await db.open({
				lease: { expiryMs: 600_000, heartbeatMs: 100 },
				wrap: (client): SqlSessionStorageClient => ({
					options: client.options,
					unsafe: (query, values) => failingLeases(client).unsafe(query, values),
					transaction: callback => client.transaction(transaction => callback(failingLeases(transaction))),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, failingLeases),
				}),
			});
			const spies = [
				spyOn(logger, "debug").mockImplementation(() => {}),
				spyOn(logger, "info").mockImplementation(() => {}),
				spyOn(logger, "warn").mockImplementation(() => {}),
				spyOn(logger, "error").mockImplementation(() => {}),
			];
			const calls = () => spies.flatMap(spy => spy.mock.calls);
			const logged = (message: string) => calls().filter(([text]) => text === message);
			try {
				const file = db.dir.join(`2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				const release = await storage.acquireSessionClaim?.(ID, file);
				expect(release).toBeFunction();
				failing = true;
				await until(() => logged(HEARTBEAT_FAILED).length > 0, 10_000, { what: "a failed heartbeat's log" });
				expect(await storage.sessionClaimHolder?.(ID)).toBeUndefined();
				release?.();
				await until(() => logged(RELEASE_FAILED).length > 0, 10_000, { what: "a failed release's log" });
				// A control: the injected failure reached each of these logs, which name it by its code.
				for (const message of [HEARTBEAT_FAILED, READ_FAILED, RELEASE_FAILED]) {
					expect(logged(message).map(([, context]) => context)).toContainEqual(expect.objectContaining({ code }));
				}
				expect(calls().filter(args => holds(args, DRIVER_TEXT))).toEqual([]);
			} finally {
				failing = false;
				for (const spy of spies) spy.mockRestore();
			}
		},
		30_000,
	);
}
