import { SQL } from "bun";
import { expect, it, vi } from "bun:test";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const ids = ["0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e51", "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e52"];
const fileOf = (id: string) => `/sessions/open-abort/2026-12-29T09-00-00-000Z_${id}.jsonl`;

/** A store opened on first use whose first CREATE TABLE answer is held until `answer()`. */
function heldOpen(url: string, table: string, leaseTable: string) {
	const client = new SQL(url, { max: 4 });
	const schema = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let matched = false;
	const exec = async (connection: SqlSessionStorageTransaction, sql: string, values?: unknown[]) => {
		const result = await connection.unsafe(sql, values);
		if (!matched && /CREATE TABLE/i.test(sql)) {
			matched = true;
			schema.resolve();
			await gate.promise;
		}
		return result;
	};
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (sql, values) => exec(client, sql, values),
		transaction: work =>
			client.transaction(transaction => work({ unsafe: (sql, values) => exec(transaction, sql, values) })),
		async reserve() {
			const connection = await client.reserve();
			return {
				unsafe: (sql, values) => exec(connection, sql, values),
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
	const storage = SqlSessionStorage.createOnFirstUse(
		{ client: wrapped, table, leaseTable, claims: true },
		error => new Error("session database could not be opened", { cause: error }),
	);
	const reached = async () => {
		const ok = await Promise.race([schema.promise.then(() => true), Bun.sleep(8000).then(() => false)]);
		if (!ok) throw new Error("UNKNOWN: the first-use open never sent a CREATE TABLE through the held transport");
	};
	return { client, storage, reached, answer: () => gate.resolve() };
}

const settle = <T>(promise: Promise<T>) =>
	promise.then(
		value => ({ state: "resolved" as const, value, error: undefined as Error | undefined }),
		(error: Error) => ({ state: "rejected" as const, value: undefined, error }),
	);

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;

	it.skipIf(!url)(
		`${adapter}: an aborted caller stops waiting for a held first-use open, and a caller without a signal still gets the open's result`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { client, storage, reached, answer } = heldOpen(url ?? "", db.table, db.leaseTable);
			const controller = new AbortController();
			const first = settle(
				storage.acquireSessionClaim!(ids[0], fileOf(ids[0]), { waitMs: 35_000, signal: controller.signal }),
			);
			const second = settle(storage.acquireSessionClaim!(ids[1], fileOf(ids[1]), { waitMs: 35_000 }));
			try {
				await reached();
				controller.abort(new Error("session disposed"));
				const firstResult = await Promise.race([
					first,
					Bun.sleep(2000).then(() => ({ state: "still pending" as const, value: undefined, error: undefined })),
				]);
				const secondEarly = await Promise.race([
					second.then(r => r.state),
					Bun.sleep(50).then(() => "still pending"),
				]);
				console.info(
					JSON.stringify({
						adapter,
						first: firstResult.state,
						name: firstResult.error?.name,
						message: firstResult.error?.message,
						secondEarly,
					}),
				);
				expect(firstResult.state).toBe("rejected");
				expect(firstResult.error?.name).toBe("SqlSessionOpenWaitAbortedError");
				expect(firstResult.error?.message).toContain(
					"session claim stopped waiting for the session database to open (session disposed)",
				);
				expect(secondEarly).toBe("still pending");
				answer();
				const secondResult = await Promise.race([
					second,
					Bun.sleep(15_000).then(() => ({ state: "still pending" as const, value: undefined, error: undefined })),
				]);
				console.info(JSON.stringify({ adapter, second: secondResult.state, error: secondResult.error?.message }));
				expect(secondResult.state).toBe("resolved");
				expect(typeof secondResult.value).toBe("function");
				(secondResult.value as () => void)();
			} finally {
				answer();
				await first;
				const late = await second;
				if (late.state === "resolved" && typeof late.value === "function") (late.value as () => void)();
				await storage.drain().catch(() => undefined);
				await client.end();
			}
		},
		60_000,
	);

	it.skipIf(!url)(
		`${adapter}: a first-use open held past the start-up notice logs one line naming the statement, once for every caller`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const warn = vi.spyOn(logger, "warn");
			const { client, storage, reached, answer } = heldOpen(url ?? "", db.table, db.leaseTable);
			const claims = ids.map(id => settle(storage.acquireSessionClaim!(id, fileOf(id), { waitMs: 60_000 })));
			try {
				await reached();
				await Bun.sleep(30_000 + 2_000);
				const lines = warn.mock.calls.filter(([message]) => message === "SqlSessionStorage open still waiting");
				console.info(JSON.stringify({ adapter, lines }));
				expect(lines).toHaveLength(1);
				expect(String((lines[0]?.[1] as { statement?: unknown } | undefined)?.statement)).toMatch(/CREATE TABLE/i);
			} finally {
				warn.mockRestore();
				answer();
				for (const claim of claims) {
					const result = await claim;
					if (result.state === "resolved" && typeof result.value === "function") (result.value as () => void)();
				}
				await storage.drain().catch(() => undefined);
				await client.end();
			}
		},
		60_000,
	);
}
