/**
 * A PostgreSQL database shared by the tests of one file. It is a module of its own because it registers bun:test
 * hooks, and sql-session-lease-fixture is also loaded outside the test runner, by the child process script
 * sql-session-delete-staging-process.ts.
 */
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { afterAll, beforeAll } from "bun:test";
import { cliDatabase } from "../session/sql-session-lease-fixture";

/**
 * One {@link cliDatabase} for every test of the calling file, when `url` is set: created before the file's first test
 * and dropped after its last, outside any test's deadline, since on a loaded server a CREATE DATABASE, or a DROP
 * DATABASE ... WITH (FORCE) whose barrier waits for every backend of the server, can take minutes. The tests that
 * share it give their sessions paths of their own.
 */
export function fileCliDatabase(adapter: SqlSessionStorageAdapter, url: string | undefined): { readonly dsn: string } {
	let db: Awaited<ReturnType<typeof cliDatabase>> | undefined;
	beforeAll(async () => {
		if (url) db = await cliDatabase(adapter, url);
	}, 600_000);
	afterAll(async () => {
		await db?.[Symbol.asyncDispose]();
	}, 600_000);
	return {
		get dsn() {
			if (!db) throw new Error("This file has no database: its server URL is unset.");
			return db.dsn;
		},
	};
}
