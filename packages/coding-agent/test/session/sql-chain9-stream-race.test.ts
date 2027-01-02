/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md, sections 1, 4, 7 and 8): a streamed whole write (writeLinesAtomic,
 * the backend's writeFullStream) commits its swap and loses its `COMMIT` answer, and another store replaces the body
 * before the settle. The answer comes from the request's receipt, which names the streamed write's own revision and
 * not the other store's; the other store's body stays, and the owner's next write is refused by its pin, so the owner
 * never writes over that body. It keeps the race of the deleted d74fbfe7 row
 * (sql-session-backend-read-race.test.ts:143) under the receipt rule.
 *
 * Arms: "settled at once" (PostgreSQL, MySQL, MariaDB): the other store writes while the settle at once waits before
 * its `void` insert; on SQLite every store of one process runs its backend calls in one queue (SqlSessionStorage's
 * #exclusive), so no other store lands there. "Settled by the retry" (every engine): the settle at once fails, the other
 * store writes, and the retry with the handle settles.
 */
import { describe, expect, it } from "bun:test";
import type { JournalOutcome } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import {
	type SessionWriteAnswer,
	SessionWriteConflictError,
	SessionWriteHandle,
	SessionWriteOutcomeUnknownError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { faulted, line, requestIds, session } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const ARMS = ["settled at once", "settled by the retry"] as const;

/** What a call answered: its outcome or its error's name, the result of an outcome, and the handle either carried. */
interface Outcome {
	readonly answer: string;
	readonly result: JournalOutcome["result"] | undefined;
	readonly handle: SessionWriteHandle | undefined;
}

async function outcomeOf(promise: Promise<SessionWriteAnswer | JournalOutcome | undefined | void>): Promise<Outcome> {
	try {
		const answered = await promise;
		return {
			answer: answered ? answered.outcome : "ok",
			result: answered ? answered.result : undefined,
			handle: answered && "handle" in answered ? answered.handle : undefined,
		};
	} catch (error) {
		const handle = error instanceof Error && "handle" in error ? error.handle : undefined;
		return {
			answer: error instanceof Error ? error.name : String(error),
			result: undefined,
			handle: handle instanceof SessionWriteHandle ? handle : undefined,
		};
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 streamed swap race (${adapter})`, () => {
		for (const arm of ARMS) {
			// On SQLite no other store of this process lands between the lost COMMIT and the settle at once (see above).
			if (adapter === "sqlite" && arm === "settled at once") continue;
			it(`Streamed swap race (r6 sections 1 and 7), ${arm}: a streamed whole write's COMMIT answer is lost and another store replaces the body before the settle; the answer is replayed from the receipt with the streamed write's own revision, the other store's body stays, and the owner's next write is refused`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(180 + ARMS.indexOf(arm));
				const { store, fault } = await faulted(db, adapter, s.file);
				const peer = await db.open({ claims: false });
				const owner = {};
				const created = transcript(s.id, "the created session", db.dir.path()).split(/(?<=\n)/);
				// The owner's create installs its pin with the stored bytes (r6 section 7, 01:43Z).
				await store.writeLinesAtomic(s.file, created, { expectedSize: null, pinOwner: owner });
				if (store.holdsPin?.(s.file, owner) !== true) throw new Error("UNKNOWN: the owner's create left no pin");
				const own = [...created, line("o1", "the owner's streamed rewrite"), line("o2", "its last line")];
				const ownText = own.join("");
				const peerText = transcript(s.id, "the other store's body", db.dir.path()) + line("p1", "the other store");
				const replace = async () => {
					await peer.refresh({ paths: [s.file] });
					await peer.writeText(s.file, peerText);
					await peer.drain(s.file);
				};
				const from = fault.sent.length;
				fault.armed = true;
				let answered: Outcome;
				if (arm === "settled at once") {
					let replaced = false;
					fault.holdSettle = async () => {
						if (replaced) return;
						replaced = true;
						await replace();
					};
					answered = await outcomeOf(store.writeLinesAtomic(s.file, own, { pinOwner: owner }));
					fault.holdSettle = undefined;
					if (!replaced) throw new Error("UNKNOWN: no settle ran after the lost COMMIT answer");
				} else {
					fault.blockSettle = true;
					const first = await outcomeOf(store.writeLinesAtomic(s.file, own, { pinOwner: owner }));
					fault.blockSettle = false;
					if (first.answer !== SessionWriteOutcomeUnknownError.name || !first.handle) {
						throw new Error(`UNKNOWN: the streamed write answered ${first.answer}, not unknown with a handle`);
					}
					await replace();
					answered = await outcomeOf(
						store.writeLinesAtomic(s.file, own, { pinOwner: owner, retry: first.handle }),
					);
				}
				fault.armed = false;
				const [id] = requestIds(fault, from);
				if (fault.lost !== 1 || !id)
					throw new Error(`UNKNOWN: the swap's COMMIT answer was not lost (${fault.lost})`);
				// Read before the owner's next write, whose transaction deletes a released receipt (r6 section 4b).
				const [receiptRow] = await db.sql(`SELECT state, result FROM ${db.table}_reqs WHERE request_id = @1`, [id]);
				const receiptResult =
					typeof receiptRow?.result === "string" ? JSON.parse(receiptRow.result) : receiptRow?.result;
				const peerRevision = await peer.readStoredRevision?.(s.file);
				if (!peerRevision || peerRevision === "absent")
					throw new Error("UNKNOWN: no row after the other store's write");
				const tag = answered.result?.tag;
				const whose =
					tag === undefined
						? "no tag"
						: String(tag) === String(receiptResult?.tag)
							? "the receipt's"
							: String(tag) === String(peerRevision.tag)
								? "the other store's"
								: `another: ${String(tag)}`;
				const next = await outcomeOf(
					store.writeLinesAtomic(s.file, [...own, line("o3", "the owner's next write")], { pinOwner: owner }),
				);
				await store.drain(s.file).catch(() => undefined);
				const row = await db.row(s.file);
				expect({
					answer: answered.answer,
					receipt: receiptRow?.state,
					tag: whose,
					size: answered.result?.size,
					receiptSize: receiptResult?.size,
					peerTagDiffers: String(peerRevision.tag) !== String(receiptResult?.tag),
					next: next.answer,
					stored:
						row?.content === peerText
							? "the other store's body"
							: row?.content === ownText
								? "the owner's"
								: "other",
				}).toEqual({
					answer: "replayed",
					receipt: "done",
					tag: "the receipt's",
					size: Buffer.byteLength(ownText),
					receiptSize: Buffer.byteLength(ownText),
					peerTagDiffers: true,
					next: SessionWriteConflictError.name,
					stored: "the other store's body",
				});
			}, 60_000);
		}
	});
}
