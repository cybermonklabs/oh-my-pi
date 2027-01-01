/**
 * A beat renews a lease whose id holds non-ASCII characters whatever the connection's `client_encoding`.
 *
 * The beat sends its whole transaction as one simple query. PostgreSQL converts a whole message from the
 * connection's `client_encoding` as it reads it, before it runs any statement of that message, so the opening's
 * `SET LOCAL client_encoding = 'UTF8'` in the same message is too late for the message's own bytes. An id
 * written in raw therefore had each of its UTF-8 bytes read as one character of that encoding, matched no row,
 * and the store reported a lease it holds lost. The id goes in as its UTF-8 bytes in hex instead
 * (`pgLeaseIdLiteral`), which is ASCII, and the server decodes it.
 *
 * Both cases also set `standard_conforming_strings = off` and `backslash_quote = off`, the two settings whose
 * audit exemption says no literal the store sends holds a backslash.
 *
 * Real timers: the subject is a real server reading a real connection's bytes. PostgreSQL only, as
 * `OMP_TEST_SQL_POSTGRES_URL` names it.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, until } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
/**
 * An id with a non-ASCII letter, an emoji, a backslash, a quote and control characters, inside it: the store refuses
 * an id with white space at an edge.
 */
const QUOTED_ID = "café-🚀-\\'\n\t-x";
/** A canonical id, which every beat writes in as a plain literal. */
const PLAIN_ID = "lease-encoding-plain";

/**
 * Claim `id` (`QUOTED_ID` unless given) through a store whose every connection reads its messages as `encoding`,
 * wait for a beat that names the admitted row, and answer whether that beat moved its heartbeat and whether the
 * store still holds the claim. The row's stored bytes are read back first, so a beat that renewed nothing cannot
 * pass.
 */
async function renewAtClientEncoding(encoding: "UTF8" | "LATIN1", id = QUOTED_ID) {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const file = path.join(db.dir.path(), "sessions", "quoted-id.jsonl");
	const passes: { encoding: string; singleMessage: boolean }[] = [];
	let armed = false;
	const storage = await db.open({
		lease: { expiryMs: 20_000, heartbeatMs: 2000 },
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: work => base.transaction(work),
			end: () => base.end?.() ?? Promise.resolve(),
			async reserve() {
				const connection = await base.reserve?.();
				if (!connection) throw new Error("PostgreSQL fixture requires reserve()");
				await connection.unsafe(
					`SET client_encoding = '${encoding}'; SET standard_conforming_strings = off; SET backslash_quote = off`,
				);
				const [setting] = (await connection.unsafe("SHOW client_encoding")) as Array<{
					client_encoding: string;
				}>;
				return {
					async unsafe(query, values) {
						const answer = await connection.unsafe(query, values);
						if (armed && query.includes("SKIP LOCKED") && query.includes(db.leaseTable)) {
							passes.push({
								encoding: setting?.client_encoding ?? "UNKNOWN",
								singleMessage: query.endsWith("COMMIT"),
							});
						}
						return answer;
					},
					release: () => connection.release(),
					close: () => connection.close(),
				};
			},
		}),
	});
	const release = await storage.acquireSessionClaim?.(id, file);
	try {
		expect(typeof release).toBe("function");
		const heartbeat = async () =>
			(
				await db.sql(
					`SELECT heartbeat_at::text AS at, encode(convert_to(session_id, 'UTF8'), 'hex') AS bytes ` +
						`FROM ${db.leaseTable} WHERE session_id = @1`,
					[id],
				)
			)[0];
		const before = await heartbeat();
		// The row holds the id's own UTF-8 bytes: a beat that misses it misses a row that is there.
		expect(before?.bytes).toBe(Buffer.from(id, "utf8").toString("hex"));
		armed = true;
		await until(() => passes.length > 0, 6000, { what: "a beat naming the admitted quoted lease" });
		const after = await heartbeat();
		console.log(
			JSON.stringify({ encoding, id, pass: passes[0], before, after, lost: storage.sessionClaimLost?.(id) }),
		);
		expect(passes[0]?.encoding).toBe(encoding);
		expect(passes[0]?.singleMessage).toBe(true);
		return { advanced: Number(after?.at) > Number(before?.at), lost: storage.sessionClaimLost?.(id) };
	} finally {
		armed = false;
		release?.();
		await storage.drain();
	}
}

describe.skipIf(!URL_ENV)("a lease id that is not a plain literal, by client encoding", () => {
	it("control: renews it on a UTF8 connection", async () => {
		expect(await renewAtClientEncoding("UTF8")).toEqual({ advanced: true, lost: false });
	}, 60_000);

	it("renews the same lease on a LATIN1 connection, which reads the message before the opening", async () => {
		expect(await renewAtClientEncoding("LATIN1")).toEqual({ advanced: true, lost: false });
	}, 60_000);

	// The instrument on the same LATIN1 connection, with an id every beat writes in as a plain ASCII literal: it
	// sees a one-message beat renew the row whatever the beat does with an id that is not one, so a red row above
	// is that id's, not the instrument's.
	it("control: renews a plain-literal lease on a LATIN1 connection", async () => {
		expect(await renewAtClientEncoding("LATIN1", PLAIN_ID)).toEqual({ advanced: true, lost: false });
	}, 60_000);
});
