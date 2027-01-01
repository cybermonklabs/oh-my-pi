/**
 * Which statements carry the lease table's name as a string literal, and whether the PostgreSQL settings
 * audit's `backslash_quote` and `standard_conforming_strings` exemption names them.
 *
 * The exemption holds because no literal the store writes into a statement holds a backslash, so the reason
 * must name each statement that writes one. The lease table's name is a literal only in the key of a session
 * advisory lock (`pg_catalog.textcat('"public".<lease table>:', @sid)`), which the claim's
 * `pg_try_advisory_xact_lock` and the fence's lock send (shared for a claimed session, exclusive for any other).
 * The fence of every write sends its lock in its fence text, written in with the session's id, claimed or not;
 * the claim binds its values. The heartbeat's one message names that table as an IDENTIFIER and writes in only
 * holder tokens and session ids. A reason that puts the table's name in the heartbeat describes a statement that
 * does not exist, and leaves the statements that do carry it unnamed.
 *
 * This records every statement a store sends on PostgreSQL while it claims two sessions, one canonical id and
 * one not, writes and appends to each, writes and appends to a third, canonical, that it does not claim, and runs
 * a beat, then reads the single-quoted literals of each.
 * PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it: no other dialect takes an advisory lock.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { PG_SESSION_SETTINGS } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, reserveWrapped, transcript, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const CANONICAL = crypto.randomUUID();
const NONCANONICAL = "lock-key-noncanonical-id";
/** A session no claim holds: its writes' fence texts send the exclusive lock with the id written in too. */
const UNCLAIMED = crypto.randomUUID();
/** A single-quoted string literal, with `''` for a quote inside one. */
const LITERAL = /'(?:[^']|'')*'/g;

it.skipIf(!URL_ENV)("the exemption reason names the statements that write the lease table's name in", async () => {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const sent: { query: string; values: readonly unknown[] }[] = [];
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			sent.push({ query, values: values ?? [] });
			return connection.unsafe(query, values);
		},
	});
	const store = await db.open({
		lease: { expiryMs: 20_000, heartbeatMs: 1000 },
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => {
				sent.push({ query, values: values ?? [] });
				return base.unsafe(query, values);
			},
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
			const writer = store.openWriter(file, { flags: "a" });
			await writer.append(`${JSON.stringify({ type: "message", id: "m2" })}\n`);
			await writer.close();
		}
		// Named as a session's file, so the store fences it under that session's lease (sessionLeaseId).
		const unclaimed = path.join(db.dir.path(), "sessions", `2026-12-31T00-00-00-000Z_${UNCLAIMED}.jsonl`);
		await store.writeText(unclaimed, transcript(UNCLAIMED, "warm"));
		const unclaimedWriter = store.openWriter(unclaimed, { flags: "a" });
		await unclaimedWriter.append(`${JSON.stringify({ type: "message", id: "m2" })}\n`);
		await unclaimedWriter.close();
		await until(() => sent.some(s => s.query.includes("SKIP LOCKED") && s.query.includes(db.leaseTable)), 9000, {
			what: "a beat",
		});
		const literals = (query: string): string[] => query.match(LITERAL) ?? [];
		const heartbeat = sent.filter(s => s.query.includes("SKIP LOCKED") && s.query.includes(db.leaseTable));
		// A session lock keys on this lease table and the session id (`textcat`); the lock start-up takes for
		// the store's tables keys on a fixed number and names no table, so it reads neither way.
		const sessionLocks = sent.filter(s => s.query.includes("advisory_xact_lock") && s.query.includes("textcat"));
		const otherLocks = sent.filter(s => s.query.includes("advisory_xact_lock") && !s.query.includes("textcat"));
		const withTableLiteral = sent.filter(s => literals(s.query).some(l => l.includes(db.leaseTable)));
		const exemption = PG_SESSION_SETTINGS.find(setting => setting.name === "backslash_quote")?.kind;
		if (exemption?.kind !== "exempt") throw new Error("UNKNOWN: backslash_quote carries no exemption to read");
		console.log(
			JSON.stringify({
				statements: sent.length,
				heartbeatLiterals: heartbeat.map(s => literals(s.query)),
				sessionLocks: sessionLocks.map(s => ({ literals: literals(s.query), bound: s.values.length })),
				otherLocks: otherLocks.map(s => ({ literals: literals(s.query), bound: s.values.length })),
				tableLiteralStatements: withTableLiteral.map(s => s.query.slice(0, 240)),
				reason: exemption.reason,
			}),
		);
		// Seen nothing is not a pass: the instrument read statements, and it read literals in the beat's.
		expect(sent.length).toBeGreaterThan(10);
		expect(heartbeat.length).toBeGreaterThan(0);
		expect(heartbeat.some(s => literals(s.query).some(l => l.includes(CANONICAL)))).toBe(true);
		// The facts the reason must describe: the beat names its lease table as an identifier only, while every
		// session lock carries that name as a literal in its key, and no other statement carries it at all.
		expect(heartbeat.every(s => !literals(s.query).some(l => l.includes(db.leaseTable)))).toBe(true);
		expect(sessionLocks.length).toBeGreaterThan(0);
		expect(sessionLocks.every(s => literals(s.query).includes(`'"public".${db.leaseTable}:'`))).toBe(true);
		// The claim's lock binds its id; every fence's lock is written in, by the fence text of each write, claimed
		// (shared) or not (exclusive), which carries that session's id as a literal too.
		const claimLocks = sessionLocks.filter(s => s.query.includes("pg_try_advisory_xact_lock"));
		const fenceLocks = sessionLocks.filter(s => /pg_advisory_xact_lock(?:_shared)?\(/.test(s.query));
		expect(claimLocks.length).toBeGreaterThan(0);
		expect(claimLocks.every(s => s.values.length > 0)).toBe(true);
		expect(fenceLocks.length).toBeGreaterThan(0);
		expect(fenceLocks.filter(s => s.values.length > 0).map(s => s.query.slice(0, 120))).toEqual([]);
		for (const id of [CANONICAL, NONCANONICAL, UNCLAIMED]) {
			expect({ id, writtenIn: fenceLocks.some(s => literals(s.query).includes(`'${id}'`)) }).toEqual({
				id,
				writtenIn: true,
			});
		}
		expect(otherLocks.every(s => !literals(s.query).some(l => l.includes(db.leaseTable)))).toBe(true);
		expect(withTableLiteral.every(s => s.query.includes("textcat"))).toBe(true);
		// So the reason must not put that literal in the heartbeat, and must name each lock that carries it: the
		// claim's, the fence's lock, and the fence text of a write that sends that lock written in.
		expect(exemption.reason).not.toContain("heartbeat's lease table name");
		expect(exemption.reason).toMatch(/session lock|advisory lock|lock key/i);
		expect(exemption.reason).toContain("pg_try_advisory_xact_lock");
		expect(exemption.reason).toContain("fence's lock");
		expect(exemption.reason).toContain("fence text of a write");
	} finally {
		for (const release of releases) release();
		await store.drain();
	}
});
