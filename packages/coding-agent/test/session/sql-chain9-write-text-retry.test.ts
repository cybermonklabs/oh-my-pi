/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md, section 2): every public call that can answer unknown takes its
 * retry handle back. A `writeText` whose `COMMIT` answer is lost and whose settle at once cannot run answers unknown
 * with a handle; the same call with that handle answers the request's outcome from its receipt, as `writeTextAtomic`
 * does with it, and sends no journal write. Each arm on SQLite, PostgreSQL, MySQL and MariaDB (where the MySQL URL
 * names one).
 */
import { describe, expect, it } from "bun:test";
import { SessionWriteOutcomeUnknownError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { answerOf, faulted, journalWrites, receipts, requestIds, seed, session } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

/** The call that retries `writeText`'s request with its handle: `writeText` itself, and the control. */
const RETRIES = ["writeText", "writeTextAtomic (the control)"] as const;

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 writeText's retry handle (${adapter})`, () => {
		for (const retryWith of RETRIES) {
			it(`writeText retry (r6 section 2), through ${retryWith}: writeText's answer is lost and its first settle fails; the retry with its handle answers replayed, with the same handle, and sends no journal write`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(170 + RETRIES.indexOf(retryWith));
				await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const body = transcript(s.id, "the rewrite whose answer is lost", db.dir.path());
				fault.armed = true;
				fault.blockSettle = true;
				const first = await answerOf(store.writeText(s.file, body));
				fault.armed = false;
				fault.blockSettle = false;
				const [id] = requestIds(fault);
				if (fault.lost !== 1 || first.answer !== SessionWriteOutcomeUnknownError.name || !first.handle || !id) {
					throw new Error(
						`UNKNOWN: writeText's answer was not lost with its settle blocked (lost ${fault.lost}, answer ${first.answer})`,
					);
				}
				const beforeRetry = fault.sent.length;
				const retry = await answerOf(
					retryWith === "writeText"
						? store.writeText(s.file, body, { retry: first.handle })
						: store.writeTextAtomic(s.file, body, { retry: first.handle }),
				);
				const retryWrites = journalWrites(fault, s.file, beforeRetry);
				const retryRequests = requestIds(fault, beforeRetry);
				await store.drain(s.file).catch(() => undefined);
				const row = await db.row(s.file);
				expect({
					retry: retry.answer,
					sameHandle: retry.handle === first.handle,
					retryWrites,
					retryRequests,
					receipt: (await receipts(db)).get(id),
					stored: row?.content === body,
				}).toEqual({
					retry: "replayed",
					sameHandle: true,
					retryWrites: 0,
					// The settle of the first request's id, and no other request.
					retryRequests: [id],
					receipt: "done",
					stored: true,
				});
			}, 60_000);
		}
	});
}
