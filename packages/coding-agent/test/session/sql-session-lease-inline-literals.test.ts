/**
 * Which statements of the store write a session id into their text, and whether the settings audit says so.
 *
 * The audit exempts `backslash_quote` and `standard_conforming_strings` because no string literal the store
 * sends holds a backslash. That reason has to name every statement that writes a value in rather than binding
 * it, or a later reader cannot check it: the lease heartbeat's one message does, and so does the lease fence
 * of a write whose session id is canonical (a fence of any other id binds its values).
 *
 * PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it: the inline fence is PostgreSQL's.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { PG_SESSION_SETTINGS } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const CANONICAL = "01a2a555-4043-7000-8000-0000000008a0";
const NONCANONICAL = "noncanonical-'\\id";

it.skipIf(!URL_ENV)("the settings reason names every statement that writes a session id in", async () => {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const statements: { inline: boolean; bound: boolean }[] = [];
	let active: string | undefined;
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (active !== undefined && query.includes("FOR SHARE") && query.includes(db.leaseTable)) {
				statements.push({ inline: query.includes(`'${active}'`), bound: values?.includes(active) ?? false });
			}
			return connection.unsafe(query, values);
		},
	});
	const store = await db.open({
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: work => base.transaction(work),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		}),
	});
	const releases: (() => void)[] = [];
	try {
		for (const [index, id] of [CANONICAL, NONCANONICAL].entries()) {
			const file = path.join(db.dir.path(), "sessions", `${index}.jsonl`);
			const release = await store.acquireSessionClaim?.(id, file);
			if (typeof release !== "function") throw new Error("UNKNOWN: the lease was not acquired");
			releases.push(release);
			await store.writeText(file, transcript(id, "warm"));
			active = id;
			const writer = store.openWriter(file, { flags: "a" });
			await writer.append(`${JSON.stringify({ type: "message", id: "m2" })}\n`);
			await writer.close();
			active = undefined;
		}
		const exemption = PG_SESSION_SETTINGS.find(setting => setting.name === "backslash_quote")?.kind;
		if (exemption?.kind !== "exempt") throw new Error("UNKNOWN: backslash_quote carries no exemption to read");
		console.log(JSON.stringify({ statements, reason: exemption.reason }));
		// Seen nothing is not a pass: the canonical fence wrote its id in and the other one bound it.
		expect(statements).toEqual([
			{ inline: true, bound: false },
			{ inline: false, bound: true },
		]);
		expect(exemption.reason).toContain("lease heartbeat");
		expect(exemption.reason).toContain("lease fence");
	} finally {
		for (const release of releases) release();
		await store.drain();
	}
});
