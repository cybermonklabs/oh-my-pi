/**
 * Rows of a path's queue in a store that takes receipts: a later write settles an earlier ambiguous request first,
 * before any attempt of its own, and fails `not sent` (`SessionWriteNotSentError`, with the earlier unknown outcome as
 * its cause) while that settle cannot decide, and the earlier request stays quarantined; requests queued in one tick
 * chain on the caught tail, so each runs its own settle-first and its own attempt.
 */
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionWriteNotSentError,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type Answer,
	answerOf,
	count,
	faulted,
	journalWrite,
	journalWrites,
	line,
	receipts,
	requestIds,
	seed,
	session,
	settledYet,
} from "./sql-chain9-fixture";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, until, userTurn } from "./sql-session-lease-fixture";

/** The cause of `answer`'s error, when it is an unknown outcome with a handle. */
function unknownCause(answer: Answer): SessionWriteOutcomeUnknownError | undefined {
	const error = answer.error;
	if (!(error instanceof Error) || !(error.cause instanceof SessionWriteOutcomeUnknownError)) return undefined;
	return error.cause;
}

/** `owner` pins `file` at the revision the row holds, with its bytes. */
async function pinRow(db: LeaseDb, store: SqlSessionStorage, file: string, owner: object): Promise<void> {
	const row = (await db.row(file))!;
	const revision = await store.readStoredRevision!(file);
	if (revision === "absent") throw new Error("UNKNOWN: the seed is absent");
	store.pinRevision!(
		file,
		{ ...revision, stored: new Bun.CryptoHasher("sha256").update(row.content), title: { title: undefined } },
		owner,
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`Path queue of receipt requests (${adapter})`, () => {
		it("An earlier request's settle stays undecided across two later writes; each fails not sent with the earlier unknown as its cause and nothing is sent; once the settle decides, the next write goes", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(31);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const X = line("u3-x", "the append whose answer is lost");
			const Y = [1, 2, 3].map(n => line(`u3-y${n}`, `later write ${n}`));
			const writer = store.openWriter(s.file);
			fault.armed = true;
			fault.blockSettle = true;
			const first = await answerOf(writer.append(X));
			const from = fault.sent.length;
			const later = [await answerOf(writer.append(Y[0]!)), await answerOf(writer.append(Y[1]!))];
			const sentWhileUndecided = journalWrites(fault, s.file, from);
			const quarantined = first.handle ? await settledYet(first.handle.outcome) : "no handle";
			fault.blockSettle = false;
			const next = await answerOf(writer.append(Y[2]!));
			const outcome = first.handle ? await answerOf(first.handle.outcome) : undefined;
			await writer.close().catch(() => undefined);
			const row = await db.row(s.file);
			expect({
				first: first.answer,
				later: later.map(answer => answer.answer),
				causes: later.map(answer => unknownCause(answer)?.handle === first.handle),
				sentWhileUndecided,
				quarantined,
				next: next.answer,
				outcome: outcome?.answer,
				copies: [X, ...Y].map(text => count(row?.content, text)),
				exact: row?.content === seeded + X + Y[2],
			}).toEqual({
				first: SessionWriteOutcomeUnknownError.name,
				later: [SessionWriteNotSentError.name, SessionWriteNotSentError.name],
				causes: [true, true],
				sentWhileUndecided: 0,
				quarantined: "pending",
				next: "written",
				outcome: "replayed",
				copies: [1, 0, 0, 1],
				exact: true,
			});
		}, 60_000);

		// Two appends queued in one tick, the first's answer lost: the second runs its own settle-first of the first,
		// then its own attempt, which is refused not sent when the first ended `void` or stays undecided.
		// `void-immediate`: the first request's immediate settle answers `void`. `void-settle-first`: the first stays
		// `unknown`, and the second's own settle-first answers `void`. `done`: the second's settle-first answers `done`.
		// `undecided`: every settle blocked.
		for (const arm of ["done", "void-immediate", "void-settle-first", "undecided"] as const) {
			it(`Queued in one tick: two appends queued in one tick, the first's answer lost; arm ${arm}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(
					arm === "done" ? 32 : arm === "void-immediate" ? 33 : arm === "void-settle-first" ? 35 : 34,
				);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const X = line(`tick-x-${arm}`, "the first append, whose answer is lost");
				const Y = line(`tick-y-${arm}`, "the second append, queued in the same tick");
				// The owner pins the row, as the manager does.
				const owner = {};
				await pinRow(db, store, s.file, owner);
				const writer = store.openWriter(s.file, { pinOwner: owner });
				const voided = arm === "void-immediate" || arm === "void-settle-first";
				// The first settle is the first request's immediate one; the second, the second request's settle-first.
				let settles = 0;
				fault.holdSettle = async () => {
					settles++;
					fault.blockSettle = arm === "undecided" || (settles === 1 && arm !== "void-immediate");
				};
				fault.armed = true;
				fault.rollBack = voided;
				const from = fault.sent.length;
				const [first, second] = await Promise.all([answerOf(writer.append(X)), answerOf(writer.append(Y))]);
				fault.holdSettle = undefined;
				fault.blockSettle = false;
				const ids = requestIds(fault, from);
				const stored = await receipts(db);
				const atRefusal = await db.row(s.file);
				// The owner, having heard both answers, sends the lines again as new requests (the store forms no
				// successor for a store-API call: the caller decides), in order.
				const successor = voided
					? [await answerOf(writer.append(X)), await answerOf(writer.append(Y))].map(answer => answer.answer)
					: "not sent";
				await writer.close().catch(() => undefined);
				const row = await db.row(s.file);
				const named = (content: string | undefined) =>
					content === seeded
						? "unchanged"
						: content === seeded + X
							? "first only"
							: content === seeded + X + Y
								? "both, in order"
								: "other";
				expect({
					first: first.answer,
					second: second.answer,
					cause:
						second.error instanceof Error && second.error.cause instanceof Error
							? second.error.cause.name
							: "none",
					causeHandle: arm === "undecided" ? unknownCause(second)?.handle === first.handle : "not compared",
					// `done`: not compared (SQLite deletes the first's released receipt at the second's write).
					// Otherwise the first request's receipt alone: the second sent nothing, so its id reached no receipt gate.
					receipts: arm === "done" ? "not compared" : ids.map(id => stored.get(id) ?? "none"),
					atRefusal: named(atRefusal?.content),
					successor,
					row: named(row?.content),
				}).toEqual({
					first: arm === "void-immediate" ? SessionWriteVoidError.name : SessionWriteOutcomeUnknownError.name,
					second: arm === "done" ? "written" : SessionWriteNotSentError.name,
					cause:
						arm === "done" ? "none" : voided ? SessionWriteVoidError.name : SessionWriteOutcomeUnknownError.name,
					causeHandle: arm === "undecided" ? true : "not compared",
					receipts: arm === "done" ? "not compared" : voided ? ["void"] : ["done"],
					atRefusal: arm === "done" ? "both, in order" : voided ? "unchanged" : "first only",
					successor: voided ? ["written", "written"] : "not sent",
					row: arm === "undecided" ? "first only" : "both, in order",
				});
			}, 60_000);
		}

		for (const arm of ["void-immediate", "void-settle-first"] as const) {
			it(`Queued in one tick, manager arm ${arm}: the second request is refused not sent before it is sent; the manager hears it before its successor is queued; the successor stores both turns once, in order`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const { store, fault } = await faulted(db, adapter, "");
				const manager = SessionManager.create(db.dir.path(), db.dir.join("tick"), store, {
					suppressBreadcrumb: true,
				});
				manager.appendMessage(userTurn("the manager's first turn"));
				await manager.ensureOnDisk();
				await manager.flush();
				const file = manager.getSessionFile()!;
				fault.match = journalWrite(file);
				// Every append request the manager queues, and each one's answer, in the order they happen.
				const log: Array<{ request: number; answer?: Answer }> = [];
				const queue = store._queueAppend.bind(store);
				Object.defineProperty(store, "_queueAppend", {
					configurable: true,
					value: (...args: Parameters<typeof store._queueAppend>) => {
						const queued = queue(...args);
						const request = log.filter(event => event.answer === undefined).length;
						log.push({ request });
						void answerOf(queued.settled).then(answer => log.push({ request, answer }));
						return queued;
					},
				});
				let settles = 0;
				fault.holdSettle = async () => {
					settles++;
					fault.blockSettle = settles === 1 && arm === "void-settle-first";
				};
				fault.armed = true;
				fault.rollBack = true;
				const X = "the first queued turn";
				const Y = "the second queued turn";
				manager.appendMessage(userTurn(X));
				manager.appendMessage(userTurn(Y));
				await until(
					async () => {
						await manager.flush().catch(() => undefined);
						const content = (await db.row(file))?.content;
						return content?.includes(X) === true && content.includes(Y);
					},
					30_000,
					{ what: "the successor's write of both turns" },
				);
				fault.holdSettle = undefined;
				const row = (await db.row(file))!;
				await manager.close().catch(() => undefined);
				const answerOfRequest = (request: number) =>
					log.find(event => event.request === request && event.answer)?.answer;
				const heardAt = log.findIndex(event => event.request === 1 && event.answer);
				const successorAt = log.findIndex(event => event.request === 2 && !event.answer);
				const second = answerOfRequest(1);
				expect({
					first: answerOfRequest(0)?.answer,
					second: second?.answer,
					cause:
						second?.error instanceof Error && second.error.cause instanceof Error
							? second.error.cause.name
							: "none",
					heardBeforeSuccessor: heardAt >= 0 && successorAt > heardAt,
					copies: [count(row.content, X), count(row.content, Y)],
					inOrder: row.content.indexOf(X) < row.content.indexOf(Y),
				}).toEqual({
					first: arm === "void-immediate" ? SessionWriteVoidError.name : SessionWriteOutcomeUnknownError.name,
					second: SessionWriteNotSentError.name,
					cause: SessionWriteVoidError.name,
					heardBeforeSuccessor: true,
					copies: [1, 1],
					inOrder: true,
				});
			}, 60_000);
		}
	});
}
