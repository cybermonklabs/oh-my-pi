/**
 * CHAIN9 (design r6, chain9-request-identity.r6.md) section 12 rows that the other CHAIN9 files did not hold: the
 * rows carried from r2 and r3 and the oracle's rows. Each runs on SQLite, PostgreSQL, MySQL and MariaDB (MariaDB where
 * the MySQL URL names one) unless it names fewer, through the real store, with the lost-reply fault of
 * `sql-lost-reply-fault.ts`.
 */
import { describe, expect, it, vi } from "bun:test";
import * as journalRevision from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { type JournalPin, NO_JOURNAL_TAG } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SessionWriteAnswer,
	SessionWriteConflictError,
	SessionWriteOutcomeUnknownError,
	SessionWriteVoidError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type Answer,
	answerOf,
	count,
	faulted,
	indexSize,
	journalWrite,
	journalWrites,
	line,
	receipts,
	requestIds,
	seed,
	session,
} from "./sql-chain9-fixture";
import { type LostReply, lostReplyClient, lostReplyFault, WRITES } from "./sql-lost-reply-fault";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, until, userTurn } from "./sql-session-lease-fixture";

/** The stored revision of `file` as `store` reads it; a row the case needs, so "absent" fails the case. */
async function revisionOf(store: SqlSessionStorage, file: string): Promise<JournalPin> {
	const revision = await store.readStoredRevision!(file);
	if (revision === "absent") throw new Error(`UNKNOWN: ${file} has no row`);
	return revision;
}

/** A pin as a case reports it: its size, and whether it names a revision, or "none". */
function pinState(pin: { size: number; tag: string } | undefined, revision?: JournalPin): string {
	if (!pin) return "none";
	if (pin.tag === NO_JOURNAL_TAG) return `${pin.size}, no revision`;
	if (revision && pin.tag === revision.tag && pin.size === revision.size) return `${pin.size}, the restored revision`;
	return `${pin.size}, a revision`;
}

/** The receipt result statement of a journal write (r6 section 4, step 4), on every dialect. */
function receiptResult(query: string): boolean {
	return (
		query.includes("_reqs") &&
		(/^\s*UPDATE\b[\s\S]*\bSET result\b/i.test(query) ||
			/^\s*INSERT INTO\b[^(]*\(request_id, state, result\)/i.test(query))
	);
}

/** A store of `db` whose client records every statement and can hold the receipt result statement of a write. */
async function holdingResult(db: LeaseDb, adapter: SqlSessionStorageAdapter) {
	const fault: LostReply = lostReplyFault(adapter, receiptResult);
	const store = await db.open({ claims: false, wrap: client => lostReplyClient(client, adapter, fault) });
	return { store, fault };
}

/**
 * `call`, whose journal write commits with its reply lost and whose settle at once fails, as on a connection that
 * ended: it answers unknown with its handle, and its outcome stays open until a later settle or a retry with the
 * handle decides it.
 */
async function lostUndecided(fault: LostReply, call: () => Promise<SessionWriteAnswer | void>): Promise<Answer> {
	const before = fault.lost;
	fault.armed = true;
	fault.holdSettle = async () => {
		fault.blockSettle = fault.lost > before;
	};
	try {
		return await answerOf(call());
	} finally {
		fault.holdSettle = undefined;
		fault.blockSettle = false;
		fault.armed = false;
	}
}

/**
 * Calls a hook in the synchronous step of the next `admit()` of `owner`'s request after `arm`. `admit()` reads the
 * token of the owner's slot (indexed-session-storage.ts `#tokensHold` through `#tokenOf`), which gets the owner's
 * slots from a `WeakMap` keyed by the owner, or from a `Map` keyed by the owner in a build that holds owners strongly.
 * No other code reads a map by that key while an attempt runs its statements. `Map.prototype.get` and
 * `WeakMap.prototype.get` are put back on dispose.
 */
function admissionSpy(owner: object) {
	const mapGet = Map.prototype.get;
	const weakMapGet = WeakMap.prototype.get;
	let hook: (() => void) | undefined;
	let fired = 0;
	const read = (key: unknown): void => {
		if (!hook || key !== owner) return;
		const run = hook;
		hook = undefined;
		fired++;
		run();
	};
	Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
		read(key);
		return mapGet.call(this, key);
	};
	WeakMap.prototype.get = function (this: WeakMap<WeakKey, unknown>, key: WeakKey) {
		read(key);
		return weakMapGet.call(this, key);
	};
	return {
		arm(run: () => void): void {
			hook = run;
		},
		get fired(): number {
			return fired;
		},
		[Symbol.dispose](): void {
			Map.prototype.get = mapGet;
			WeakMap.prototype.get = weakMapGet;
		},
	};
}

/** A `COMMIT` the server runs late, once armed (see {@link lateCommitClient}). */
interface LateCommit {
	armed: boolean;
	/** The statements whose transaction's `COMMIT` is held. */
	readonly match: (query: string, values: readonly unknown[]) => boolean;
	/** Once a `COMMIT` is held: sends it, and resolves "committed" or the name of the error it answered. */
	send?: () => Promise<string>;
}

/**
 * `client` whose reserved connections can hold one `COMMIT` back (r6 section 4, S1). Once `late` is armed, the
 * `COMMIT` of the next transaction that ran a statement `late.match` accepts is not sent: the store gets a lost
 * connection at once, as when the connection drops after the `COMMIT` went out and before the server ran it. The
 * server keeps that transaction open, with its locks and its uncommitted rows, until `late.send()` sends the `COMMIT`.
 * The store's close of that connection answers at once; the connection closes after the held `COMMIT` answered.
 */
function lateCommitClient(
	client: SqlSessionStorageClient,
	adapter: SqlSessionStorageAdapter,
	late: LateCommit,
): SqlSessionStorageClient {
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("UNKNOWN: the client has no reserve()");
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		async reserve() {
			const connection = await reserve();
			let matched = false;
			let held: Promise<string> | undefined;
			return {
				async unsafe(query, values) {
					if (/^\s*(?:BEGIN|START TRANSACTION)\b/i.test(query)) matched = false;
					if (/^\s*COMMIT\s*;?\s*$/i.test(query) && matched && late.armed) {
						late.armed = false;
						const go = Promise.withResolvers<void>();
						const sent = go.promise
							.then(() => connection.unsafe("COMMIT"))
							.then(
								() => "committed",
								(error: unknown) => (error instanceof Error ? error.name : String(error)),
							);
						held = sent;
						late.send = () => {
							go.resolve();
							return sent;
						};
						const code =
							adapter === "postgres" ? "ERR_POSTGRES_CONNECTION_CLOSED" : "ERR_MYSQL_CONNECTION_CLOSED";
						throw Object.assign(new Error("the connection dropped before the server ran the COMMIT"), { code });
					}
					const rows = await connection.unsafe(query, values);
					if (late.match(query, values ?? [])) matched = true;
					return rows;
				},
				release: () => connection.release(),
				close: () => {
					if (!held) return connection.close();
					void held.finally(() => connection.close().catch(() => undefined));
					return Promise.resolve();
				},
			};
		},
	};
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 section 12 rows (${adapter})`, () => {
		/**
		 * The immediate settle is historical (r6 section 12): the settle of a write whose answer was lost runs after
		 * the commit, so what it reads is history. The settle is held; another store appends; the settle answers `done`,
		 * so the call answers `replayed`, and the index marks the path unconfirmed (r6 section 5) until a reconcile reads
		 * the row with the other store's line. SQLite runs every store of one process in one queue (`#exclusive`), so no
		 * other store can append while the settle is held there: the row skips SQLite.
		 */
		it.skipIf(adapter === "sqlite")(
			"The immediate settle is historical (r6 section 12): the settle held after the commit, another store appends, the settle answers done: replayed, the path unconfirmed, and a reconcile reads the other store's line",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(201);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const peer = await db.open({ claims: false });
				const peerWriter = peer.openWriter(s.file);
				const X = line("x201", "the append whose answer is lost");
				const Y = line("y201", "the other store's append while the settle is held");
				const reached = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				fault.holdSettle = async () => {
					reached.resolve();
					await gate.promise;
				};
				fault.armed = true;
				const writer = store.openWriter(s.file);
				const pending = answerOf(writer.append(X));
				await Promise.race([reached.promise, pending]);
				fault.holdSettle = undefined;
				const held = fault.lost === 1;
				const peerAnswer = await answerOf(peerWriter.append(Y));
				gate.resolve();
				const first = await pending;
				if (!held) throw new Error(`UNKNOWN: the append's answer was not lost (${first.answer})`);
				const before = indexSize(store, s.file);
				await store.reconcile!([s.file]);
				const after = indexSize(store, s.file);
				await writer.close().catch(() => undefined);
				await peerWriter.close().catch(() => undefined);
				const row = await db.row(s.file);
				expect({
					peer: peerAnswer.answer,
					first: first.answer,
					before,
					after,
					row: row?.content === seeded + X + Y,
				}).toEqual({
					peer: "written",
					first: "replayed",
					before: "SessionIndexUnconfirmedError",
					after: row?.byteLen ?? "no row",
					row: true,
				});
			},
			60_000,
		);

		/**
		 * Replay installs no authority, read on the owner's slot (r6 section 12; section 7): an append whose answer is
		 * lost and whose settle at once answers `done` ends `replayed`. With no pin the slot stays empty; a tag-only pin
		 * becomes one that names no revision, so the owner's next pinned whole write is refused and the row stays; a pin
		 * that holds the bytes it names (proved) becomes a pin of the new revision with those bytes and the line.
		 */
		for (const arm of ["no pin", "tag-only pin", "proved pin"] as const) {
			it(`Replay installs no authority (r6 section 12), ${arm}: ${arm === "no pin" ? "no pin stays no pin" : arm === "tag-only pin" ? "the pin names no revision, and the owner's pinned whole write is refused" : "the pin names the new revision with its bytes, and the owner's whole write lands"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(arm === "no pin" ? 202 : arm === "tag-only pin" ? 203 : 204);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const owner = {};
				if (arm !== "no pin") {
					const revision = await revisionOf(store, s.file);
					store.pinRevision!(
						s.file,
						arm === "proved pin"
							? { ...revision, stored: new Bun.CryptoHasher("sha256").update(seeded) }
							: revision,
						owner,
					);
				}
				const X = line("x202", "the replayed append");
				const writer = store.openWriter(s.file, { pinOwner: owner });
				fault.armed = true;
				const first = await answerOf(writer.append(X));
				await writer.close().catch(() => undefined);
				if (fault.lost !== 1) throw new Error(`UNKNOWN: the append's answer was not lost (${first.answer})`);
				const pin = store.pinnedRevision!(s.file, owner);
				const stored = pin?.stored?.copy().digest("hex");
				const body = line("w202", "the owner's whole write");
				const whole =
					arm === "no pin"
						? undefined
						: await answerOf(
								store.writeTextAtomic(s.file, body, {
									expectedSize: Buffer.byteLength(seeded + X),
									pinOwner: owner,
								}),
							);
				const row = (await db.row(s.file))?.content;
				expect({
					first: first.answer,
					pin: pinState(pin),
					stored:
						stored === undefined
							? "none"
							: stored === new Bun.CryptoHasher("sha256").update(seeded + X).digest("hex")
								? "the seed and the line"
								: "other bytes",
					whole: whole?.answer ?? "none",
					row: row === body ? "the owner's" : row === seeded + X ? "the seed and the line" : row,
				}).toEqual({
					first: "replayed",
					...(arm === "no pin"
						? { pin: "none", stored: "none", whole: "none", row: "the seed and the line" }
						: arm === "tag-only pin"
							? {
									pin: `${Buffer.byteLength(seeded + X)}, no revision`,
									stored: "none",
									whole: SessionWriteConflictError.name,
									row: "the seed and the line",
								}
							: {
									pin: `${Buffer.byteLength(seeded + X)}, a revision`,
									stored: "the seed and the line",
									whole: "written",
									row: "the owner's",
								}),
				});
			}, 60_000);
		}

		/**
		 * A receipt answers for the revision its request left. The owner holds a pin of the seeded file, then appends a
		 * line: the append commits, its reply is lost and its settle at once fails, so its outcome stays open. Another
		 * store then changes the file: it appends a line, or it rewrites the file to other bytes of the same length, so
		 * the size alone cannot tell the change. A later settle, or a retry with the request's handle, answers
		 * `replayed` from the receipt and sends no journal write. The owner's pin then names the revision the append
		 * left, not the row's current one: a pin that holds the bytes it names keeps them (the seed and the line), and a
		 * tag-only pin names no revision at the size the append left. So the owner's next pinned whole write and its
		 * next append are refused, and the row keeps the other store's bytes at the revision that store left. With no
		 * other store's change (the control), the owner's whole write and its next append land. The other store changes
		 * the file after the first settle failed and before the next one runs, so the row runs on SQLite too.
		 */
		const receiptPins = ["a pin that holds the bytes it names", "a tag-only pin"] as const;
		const receiptChanges = [
			"another store appends a line",
			"another store rewrites the file to other bytes of the same length",
			"no other store changes the file (the control)",
		] as const;
		const receiptAnswers = ["settled later", "repeated with its retry handle"] as const;
		for (const how of receiptAnswers) {
			for (const pinned of receiptPins) {
				for (const change of receiptChanges) {
					const control = change === "no other store changes the file (the control)";
					if (control && pinned === "a tag-only pin") continue;
					const n =
						600 +
						receiptAnswers.indexOf(how) * 10 +
						receiptPins.indexOf(pinned) * 5 +
						receiptChanges.indexOf(change);
					it(`A receipt answers for the revision its request left, ${pinned}, ${change}, the append ${how}: ${control ? "replayed, the owner's pin names the revision the append left, and the owner's next whole write and append land" : "replayed, the owner's pin names the revision the append left, not the row's current one; the owner's next whole write and append are refused, and the row keeps the other store's bytes"}`, async () => {
						await using db = await openLeaseDb(adapter, url!);
						const s = session(n);
						const seeded = await seed(db, s.file, s.id);
						const { store, fault } = await faulted(db, adapter, s.file);
						const owner = {};
						const held = await revisionOf(store, s.file);
						store.pinRevision!(
							s.file,
							pinned === "a pin that holds the bytes it names"
								? { ...held, stored: new Bun.CryptoHasher("sha256").update(seeded) }
								: held,
							owner,
						);
						const text = "the owner's append whose reply is lost";
						const X = line(`x${n}`, text);
						const writer = store.openWriter(s.file, { pinOwner: owner });
						const first = await lostUndecided(fault, () => writer.append(X));
						if (fault.lost !== 1 || first.answer !== SessionWriteOutcomeUnknownError.name || !first.handle) {
							throw new Error(
								`UNKNOWN: the append did not commit with its reply lost and its outcome open (${first.answer}, ${fault.lost} lost)`,
							);
						}
						// The revision the append left at its commit, which its receipt records.
						const left = await revisionOf(store, s.file);
						if ((await db.row(s.file))?.content !== seeded + X || left.size !== Buffer.byteLength(seeded + X)) {
							throw new Error(`UNKNOWN: the append's line is not in the row after its commit (${left.size})`);
						}
						const peer = await db.open({ claims: false });
						const Y = line(`y${n}`, "the other store's line");
						// Other bytes of the same length as the seed and the line: the line's text in capitals.
						const rewrite = seeded + X.replace(text, text.toUpperCase());
						let theirs: string | undefined;
						if (change === "another store appends a line") {
							await peer.refresh({ paths: [s.file] });
							await peer.openWriter(s.file).append(Y);
							await peer.drain(s.file);
							theirs = seeded + X + Y;
						} else if (change === "another store rewrites the file to other bytes of the same length") {
							if (Buffer.byteLength(rewrite) !== left.size || rewrite === seeded + X) {
								throw new Error("UNKNOWN: the rewrite is not other bytes of the same length");
							}
							await peer.refresh({ paths: [s.file] });
							await peer.writeText(s.file, rewrite);
							await peer.drain(s.file);
							theirs = rewrite;
						}
						const current = await revisionOf(store, s.file);
						if (
							theirs !== undefined &&
							((await db.row(s.file))?.content !== theirs ||
								current.tag === left.tag ||
								current.size !== Buffer.byteLength(theirs))
						) {
							throw new Error(
								`UNKNOWN: the other store's change is not the row's current revision (${current.size}, ${current.tag === left.tag ? "the append's tag" : "another tag"})`,
							);
						}
						const from = fault.sent.length;
						let answered: Answer;
						if (how === "settled later") {
							const settled = await answerOf(store.settleRequests!([s.file]));
							if (settled.answer !== "ok")
								throw new Error(`UNKNOWN: the later settle failed (${settled.answer})`);
							answered = await answerOf(first.handle.outcome);
						} else {
							answered = await answerOf(writer.append(X, { retry: first.handle }));
						}
						const repeatWrites = journalWrites(fault, s.file, from);
						await writer.close().catch(() => undefined);
						const pin = store.pinnedRevision!(s.file, owner);
						const stored = pin?.stored?.copy().digest("hex");
						const body = line(`w${n}`, "the owner's whole write");
						const whole = await answerOf(
							store.writeTextAtomic(s.file, body, { expectedSize: left.size, pinOwner: owner }),
						);
						const Z = line(`z${n}`, "the owner's next append");
						const nextWriter = store.openWriter(s.file, { pinOwner: owner });
						const next = await answerOf(nextWriter.append(Z));
						await nextWriter.close().catch(() => undefined);
						const row = (await db.row(s.file))?.content;
						const after = await revisionOf(store, s.file);
						const pinSize =
							pin?.size === left.size
								? "the size the append left"
								: pin?.size === current.size
									? "the row's current size"
									: `${pin?.size}`;
						expect({
							answered: answered.answer,
							repeatWrites,
							pin: !pin
								? "none"
								: pin.tag === NO_JOURNAL_TAG
									? `${pinSize}, no revision`
									: pin.size === left.size && pin.tag === left.tag
										? "the revision the append left"
										: pin.size === current.size && pin.tag === current.tag
											? "the row's current revision"
											: `${pinSize}, another revision`,
							stored:
								stored === undefined
									? "none"
									: stored === new Bun.CryptoHasher("sha256").update(seeded + X).digest("hex")
										? "the seed and the line"
										: "other bytes",
							whole: whole.answer,
							next: next.answer,
							row:
								row === theirs
									? "the other store's bytes"
									: row === body + Z
										? "the owner's whole write and append"
										: row === body
											? "the owner's whole write"
											: row === (theirs ?? seeded + X) + Z
												? "the owner's append after the other store's bytes"
												: row,
							revision:
								after.size === current.size && after.tag === current.tag
									? "the revision before the owner's writes"
									: "a new revision",
						}).toEqual({
							answered: "replayed",
							repeatWrites: 0,
							pin:
								pinned === "a pin that holds the bytes it names"
									? "the revision the append left"
									: "the size the append left, no revision",
							stored: pinned === "a pin that holds the bytes it names" ? "the seed and the line" : "none",
							...(control
								? {
										whole: "written",
										next: "written",
										row: "the owner's whole write and append",
										revision: "a new revision",
									}
								: {
										whole: SessionWriteConflictError.name,
										next: SessionWriteConflictError.name,
										row: "the other store's bytes",
										revision: "the revision before the owner's writes",
									}),
						});
					}, 60_000);
				}
			}
		}

		/**
		 * Admission is one synchronous step (r6 section 12, m40; section 7): `admit()` and the `COMMIT` hand-off run
		 * with no await between them. A restore of the owner's pin queued as a microtask when `admit()` returns true runs
		 * after the `COMMIT` went: the recorder shows the `COMMIT` first, the write commits, and the restored pin stays
		 * (the write's pin update skips a slot whose token changed).
		 */
		it("Admission is one synchronous step (r6 section 12, m40): a restore queued as a microtask when admit() returns true runs after the COMMIT hand-off; the write commits and the restored pin stays", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(205);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await holdingResult(db, adapter);
			const owner = {};
			const revision = await revisionOf(store, s.file);
			store.pinRevision!(s.file, revision, owner);
			const X = line("x205", "the admitted append");
			const writer = store.openWriter(s.file, { pinOwner: owner });
			using spy = admissionSpy(owner);
			let commitFirst: boolean | undefined;
			let armedAt = -1;
			fault.holdWrite = async () => {
				armedAt = fault.sent.length;
				spy.arm(() =>
					queueMicrotask(() => {
						commitFirst = fault.sent.slice(armedAt).some(sent => /^\s*COMMIT\b/i.test(sent.query));
						store.pinRevision!(s.file, revision, owner);
					}),
				);
			};
			const first = await answerOf(writer.append(X));
			await writer.close().catch(() => undefined);
			if (armedAt < 0 || spy.fired !== 1 || commitFirst === undefined) {
				throw new Error(
					`UNKNOWN: the write's admission was not seen (held ${armedAt >= 0}, admissions ${spy.fired}, ${first.answer})`,
				);
			}
			const row = (await db.row(s.file))?.content;
			expect({
				first: first.answer,
				commitFirst,
				pin: pinState(store.pinnedRevision!(s.file, owner), revision),
				row: row === seeded + X,
			}).toEqual({
				first: "written",
				commitFirst: true,
				pin: `${revision.size}, the restored revision`,
				row: true,
			});
		}, 60_000);

		/**
		 * A restore at the callback-to-COMMIT barrier (r6 section 12, r2 row; r2 item 5): the owner's pin is restored while
		 * the write's last statement before its `COMMIT` (the receipt result) is on its way, after every statement of its
		 * work. Admission reads the new token, so the write rolls back as a pinned refusal: not sent, the row and the
		 * receipt table without it, the restored pin kept. r6 names MySQL and MariaDB (the store's callback transaction
		 * there, now the reserved connection's `START TRANSACTION ... COMMIT`); the same step holds on every engine.
		 */
		it("A restore at the callback-to-COMMIT barrier (r6 section 12, r2 row): the pin restored after the write's work and before its COMMIT rolls it back as a pinned refusal; the row, the receipts and the restored pin stay", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(206);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await holdingResult(db, adapter);
			const owner = {};
			const revision = await revisionOf(store, s.file);
			store.pinRevision!(s.file, revision, owner);
			const X = line("x206", "the append restored at its barrier");
			const writer = store.openWriter(s.file, { pinOwner: owner });
			let held = false;
			const from = fault.sent.length;
			fault.holdWrite = async () => {
				held = true;
				store.pinRevision!(s.file, revision, owner);
			};
			const first = await answerOf(writer.append(X));
			await writer.close().catch(() => undefined);
			if (!held) throw new Error(`UNKNOWN: the write's receipt result was never sent (${first.answer})`);
			const ids = requestIds(fault, from);
			const stored = await receipts(db);
			expect({
				first: first.answer,
				receipts: ids.map(id => stored.get(id) ?? "none"),
				row: (await db.row(s.file))?.content === seeded,
				pin: pinState(store.pinnedRevision!(s.file, owner), revision),
			}).toEqual({
				first: SessionWriteConflictError.name,
				receipts: ["none"],
				row: true,
				pin: `${revision.size}, the restored revision`,
			});
		}, 60_000);

		/**
		 * The commit proof is the `COMMIT` query, never a completion tag (r6 section 12; section 4; PostgreSQL): a
		 * deferred constraint trigger raises at the commit for a row that holds a marker. The append of a marked line
		 * runs every statement to its completion, and its `COMMIT` answers the error: the call is not `written`; the
		 * settle answers `void`; the row holds no line, no `done` receipt exists, and the path stays unconfirmed until a
		 * reconcile. Settle arm: a second deferred trigger raises at the commit of the settle's `void` row, so the settle
		 * answers `unknown` (never `void` or `done`); with that trigger gone, the retry's settle answers `void`. Control:
		 * an unmarked line is `written`. The one-message arm r6 names (the `COMMIT` in the same message as the other
		 * statements) has no journal write in CHAIN9: only the lease heartbeat sends a one-shot
		 * (sql-session-storage.ts `#postgres`, `work === undefined`).
		 */
		for (const arm of ["marked", "settle refused at its commit", "control"] as const) {
			it.skipIf(adapter !== "postgres")(
				`The commit proof is the COMMIT query (r6 section 12), ${arm}: ${arm === "marked" ? "the COMMIT answers the trigger's error after every statement completed: void, the row and the receipts without it, unconfirmed until a reconcile" : arm === "control" ? "an unmarked line is written" : "the settle's own COMMIT answers the error: unknown; without that trigger the retry settles void"}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const s = session(arm === "marked" ? 207 : arm === "control" ? 208 : 209);
					const seeded = await seed(db, s.file, s.id);
					// The triggers go in after the store opened: its start-up check refuses a table that has one (r6 section 13,
					// 00:42Z), as it should.
					const { store, fault } = await faulted(db, adapter, s.file);
					const marker = "COMMIT-PROOF-MARKER";
					const fn = `${db.table}_proof`;
					await db.sql(
						`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
							`IF position('${marker}' in NEW.content) > 0 THEN RAISE EXCEPTION 'the marked row fails at its commit'; END IF; ` +
							"RETURN NULL; END $$",
					);
					for (const table of [db.table, `${db.table}_parts`]) {
						await db.sql(
							`CREATE CONSTRAINT TRIGGER ${table}_proof AFTER INSERT OR UPDATE ON ${table} ` +
								`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
						);
					}
					if (arm === "settle refused at its commit") {
						await db.sql(
							`CREATE FUNCTION ${fn}_void() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
								`IF NEW.state = 'void' THEN RAISE EXCEPTION 'the void receipt fails at its commit'; END IF; ` +
								"RETURN NULL; END $$",
						);
						await db.sql(
							`CREATE CONSTRAINT TRIGGER ${db.table}_reqs_proof AFTER INSERT OR UPDATE ON ${db.table}_reqs ` +
								`DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}_void()`,
						);
					}
					const X = line("x207", arm === "control" ? "an unmarked line" : `a line that holds ${marker}`);
					const writer = store.openWriter(s.file);
					const from = fault.sent.length;
					const first = await answerOf(writer.append(X));
					const sent = fault.sent.slice(from).map(statement => statement.query);
					const [id] = requestIds(fault, from);
					const result = sent.findIndex(receiptResult);
					const reachedCommit = result >= 0 && sent.slice(result + 1).some(query => /^\s*COMMIT\b/i.test(query));
					const stored = await receipts(db);
					const receipt = id === undefined ? "no id" : (stored.get(id) ?? "none");
					const before = indexSize(store, s.file);
					let retry: string | undefined;
					if (arm === "settle refused at its commit") {
						await db.sql(`DROP TRIGGER ${db.table}_reqs_proof ON ${db.table}_reqs`);
						retry = (await answerOf(writer.append(X, { retry: first.handle }))).answer;
					}
					await store.reconcile!([s.file]);
					const after = indexSize(store, s.file);
					await writer.close().catch(() => undefined);
					const row = await db.row(s.file);
					expect({
						first: first.answer,
						reachedCommit,
						receipt,
						before,
						...(retry !== undefined && {
							retry,
							receiptAfterRetry: id === undefined ? "no id" : ((await receipts(db)).get(id) ?? "none"),
						}),
						after,
						row: row?.content === (arm === "control" ? seeded + X : seeded),
					}).toEqual({
						...(arm === "control"
							? { first: "written", reachedCommit: true, receipt: "done", before: Buffer.byteLength(seeded + X) }
							: arm === "marked"
								? {
										first: SessionWriteVoidError.name,
										reachedCommit: true,
										receipt: "void",
										before: "SessionIndexUnconfirmedError",
									}
								: {
										first: "SessionWriteOutcomeUnknownError",
										reachedCommit: true,
										receipt: "none",
										before: "SessionIndexUnconfirmedError",
										retry: SessionWriteVoidError.name,
										receiptAfterRetry: "void",
									}),
						after: row?.byteLen ?? "no row",
						row: true,
					});
				},
				60_000,
			);
		}

		/**
		 * The oracle's paired row (r6 section 12): the same input lines `[A, B, C]` through one writer under three request
		 * histories. Every answer is heard; `B`'s answer is lost after its commit, and its settle answers `done`
		 * (`replayed`); `B` is rolled back with its answer lost, and its settle answers `void`. Each history's bytes are
		 * its own (`B` is stored only where it committed), the index marks the path unconfirmed after a `replayed` or
		 * `void` `B` (r6 section 5), and after `C` the index holds the row's length.
		 */
		for (const history of ["every answer heard", "B replayed", "B void"] as const) {
			it(`The oracle's paired row (r6 section 12), ${history}: the row holds ${history === "B void" ? "the seed, A and C" : "the seed, A, B and C"}; the index ${history === "every answer heard" ? "follows each line" : "is unconfirmed after B"} and holds the row's length after C`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const n = history === "every answer heard" ? 210 : history === "B replayed" ? 211 : 212;
				const s = session(n);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const writer = store.openWriter(s.file);
				const [A, B, C] = ["a", "b", "c"].map(key => line(`${key}${n}`, `line ${key.toUpperCase()} of the pair`));
				const a = await answerOf(writer.append(A!));
				const afterA = indexSize(store, s.file);
				if (history !== "every answer heard") {
					fault.armed = true;
					fault.rollBack = history === "B void";
				}
				const b = await answerOf(writer.append(B!));
				if (history !== "every answer heard" && fault.lost !== 1) {
					throw new Error(`UNKNOWN: B's answer was not lost (${b.answer})`);
				}
				const afterB = indexSize(store, s.file);
				const c = await answerOf(writer.append(C!));
				const afterC = indexSize(store, s.file);
				await writer.close().catch(() => undefined);
				const bytes = seeded + A + (history === "B void" ? "" : B) + C;
				const row = await db.row(s.file);
				expect({
					a: a.answer,
					afterA,
					b: b.answer,
					afterB,
					c: c.answer,
					afterC,
					row: row?.content === bytes,
				}).toEqual({
					a: "written",
					afterA: Buffer.byteLength(seeded + A),
					b:
						history === "every answer heard"
							? "written"
							: history === "B replayed"
								? "replayed"
								: SessionWriteVoidError.name,
					afterB:
						history === "every answer heard" ? Buffer.byteLength(seeded + A + B) : "SessionIndexUnconfirmedError",
					c: "written",
					afterC: Buffer.byteLength(bytes),
					row: true,
				});
			}, 60_000);
		}

		/**
		 * The first equal line and the index (r6 section 12, the oracle's section-5 row; section 6): `X`'s answer is lost
		 * after its commit and its settle answers `done`. A new call with the same `X` and no handle is a new request: it
		 * is written, the row holds `X` twice, and the index holds the row's length with no reconcile called by the case.
		 */
		it("The first equal line and the index (r6 section 12, oracle section 5): a replayed X, then a new call with the same X: written, X twice, the index the row's length", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(213);
			const seeded = await seed(db, s.file, s.id);
			const { store, fault } = await faulted(db, adapter, s.file);
			const writer = store.openWriter(s.file);
			const X = line("x213", "the line written twice");
			fault.armed = true;
			const first = await answerOf(writer.append(X));
			if (fault.lost !== 1) throw new Error(`UNKNOWN: X's answer was not lost (${first.answer})`);
			const again = await answerOf(writer.append(X));
			const index = indexSize(store, s.file);
			await writer.close().catch(() => undefined);
			const row = await db.row(s.file);
			expect({
				first: first.answer,
				again: again.answer,
				times: count(row?.content, X),
				row: row?.content === seeded + X + X,
				index,
			}).toEqual({
				first: "replayed",
				again: "written",
				times: 2,
				row: true,
				index: row?.byteLen ?? "no row",
			});
		}, 60_000);

		/**
		 * Another path's receipt (r6 section 12, the oracle's section-5 row; sections 1 and 4): on `Q`, `X`'s answer is
		 * lost after its commit and its settle answers `done`. A new call with the same `X` on `P` is its own request:
		 * written, and `P`'s row holds `X`. An id derived from the payload would meet `Q`'s receipt and answer `replayed`
		 * with nothing written to `P`.
		 */
		it("Another path's receipt (r6 section 12, oracle section 5): X replayed on Q, then the same X on P: written, and P's row holds X", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const P = session(214);
			const Q = session(215);
			const seededP = await seed(db, P.file, P.id);
			const seededQ = await seed(db, Q.file, Q.id);
			const { store, fault } = await faulted(db, adapter, Q.file);
			const onQ = store.openWriter(Q.file);
			const onP = store.openWriter(P.file);
			const X = line("x214", "the same line on two paths");
			fault.armed = true;
			const q = await answerOf(onQ.append(X));
			if (fault.lost !== 1) throw new Error(`UNKNOWN: X's answer on Q was not lost (${q.answer})`);
			const p = await answerOf(onP.append(X));
			await onQ.close().catch(() => undefined);
			await onP.close().catch(() => undefined);
			const rowP = await db.row(P.file);
			const rowQ = await db.row(Q.file);
			expect({
				q: q.answer,
				p: p.answer,
				rowP: rowP?.content === seededP + X,
				rowQ: rowQ?.content === seededQ + X,
				indexP: indexSize(store, P.file),
			}).toEqual({
				q: "replayed",
				p: "written",
				rowP: true,
				rowQ: true,
				indexP: rowP?.byteLen ?? "no row",
			});
		}, 60_000);

		/**
		 * A frozen payload with an adoption during the settle (r6 section 12, r2 row; section 7): the owner pins the seed;
		 * its append `E1` commits, its answer is lost, and its settle is held. While it is held, the owner makes one pinned
		 * call of the path (one arm per store-API kind, and the writer's next append); a peer stores a change of the same
		 * length, and the owner adopts the peer's revision (`pinRevision`). A store-API call takes its tokens at call
		 * time, and there is no rebase of a frozen payload onto a new pin: the call is a pinned refusal, the peer's row
		 * stays where it is, the move's destination stays absent, and the adopted pin stays. SQLite runs every store of
		 * one process in one queue (`#exclusive`), so the peer cannot write while the settle is held there: the row skips
		 * SQLite.
		 */
		const frozenArms = ["whole write", "append", "title", "move", "unlink", "delete"] as const;
		for (const [index, arm] of frozenArms.entries()) {
			it.skipIf(adapter === "sqlite")(
				`A frozen payload with an adoption during the settle (r6 section 12, r2 row), ${arm}: the owner's ${arm} called while the settle is held, then a peer's change of the same length and the owner's adoption: a pinned refusal, the peer's row and the adopted pin stay`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const n = 216 + index * 2;
					const s = session(n);
					const dst = session(n + 1).file;
					const seeded = await seed(db, s.file, s.id);
					const { store, fault } = await faulted(db, adapter, s.file);
					const peer = await db.open({ claims: false });
					const owner = {};
					store.pinRevision!(s.file, await revisionOf(store, s.file), owner);
					const E1 = line(`e${n}`, "the owner's append whose answer is lost");
					const writer = store.openWriter(s.file, { pinOwner: owner });
					const reached = Promise.withResolvers<void>();
					const gate = Promise.withResolvers<void>();
					fault.holdSettle = async () => {
						reached.resolve();
						await gate.promise;
					};
					fault.armed = true;
					const lost = answerOf(writer.append(E1));
					await Promise.race([reached.promise, lost]);
					fault.holdSettle = undefined;
					if (fault.lost !== 1 || fault.settles > 0) {
						gate.resolve();
						throw new Error(`UNKNOWN: the settle of E1 was not held (${(await lost).answer})`);
					}
					// Called while the settle is held: its tokens are taken now.
					const pinned = { pinOwner: owner };
					const frozen = answerOf(
						arm === "whole write"
							? store.writeTextAtomic(s.file, seeded + line(`w${n}`, "the owner's whole write"), {
									expectedSize: Buffer.byteLength(seeded + E1),
									...pinned,
								})
							: arm === "append"
								? writer.append(line(`f${n}`, "the owner's next append"))
								: arm === "title"
									? store.updateSessionTitle(
											s.file,
											{ title: "the owner's title", updatedAt: "2026-12-31T00:00:00.000Z" },
											pinned,
										)
									: arm === "move"
										? store.rename(s.file, dst, pinned)
										: arm === "unlink"
											? store.unlink(s.file, pinned)
											: store.deleteSessionWithArtifacts(s.file, pinned).then(() => undefined),
					);
					const peerBody = seeded + E1.replace("whose answer is lost", "whose answer is LOST");
					await peer.writeText(s.file, peerBody);
					const peerTitle = (await db.row(s.file))?.title;
					await peer.drain();
					const adopted = await revisionOf(peer, s.file);
					store.pinRevision!(s.file, adopted, owner);
					gate.resolve();
					const first = await lost;
					const answer = await frozen;
					await writer.close().catch(() => undefined);
					const row = await db.row(s.file);
					expect({
						first: first.answer,
						frozen: answer.answer,
						pinned: answer.error instanceof SessionWriteConflictError && answer.error.pinned === true,
						row: row === undefined ? "no row" : row.content === peerBody ? "the peer's" : row.content,
						title: row?.title === peerTitle ? "the peer's" : row?.title,
						dst: (await db.row(dst)) === undefined ? "absent" : "present",
						pin: pinState(store.pinnedRevision!(s.file, owner), adopted),
					}).toEqual({
						first: "replayed",
						frozen: SessionWriteConflictError.name,
						pinned: true,
						row: "the peer's",
						title: "the peer's",
						dst: "absent",
						pin: `${adopted.size}, the restored revision`,
					});
				},
				60_000,
			);
		}

		/**
		 * A held publication whose body a peer stored meanwhile (r6 section 12, r2 row; section 6): a whole write is
		 * rolled back with its answer lost, and its settle is held. While it is held, a peer stores the same body. The
		 * settle answers `void`, so the call answers `SessionWriteVoidError` although the row equals the body: no
		 * failure is read back by bytes on a store that takes receipts. The path stays unconfirmed. SQLite skips the row,
		 * as above.
		 */
		it.skipIf(adapter === "sqlite")(
			"A held publication whose body a peer stored meanwhile (r6 section 12, r2 row): the whole write rolled back with its answer lost and its settle held, a peer stores the same body: void, the row the peer's, the path unconfirmed",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(218);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const peer = await db.open({ claims: false });
				const body = seeded + line("w218", "the publication a peer also stores");
				const reached = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				fault.holdSettle = async () => {
					reached.resolve();
					await gate.promise;
				};
				fault.armed = true;
				fault.rollBack = true;
				const pending = answerOf(store.writeTextAtomic(s.file, body));
				await Promise.race([reached.promise, pending]);
				fault.holdSettle = undefined;
				if (fault.lost !== 1 || fault.settles > 0) {
					gate.resolve();
					throw new Error(`UNKNOWN: the settle of the write was not held (${(await pending).answer})`);
				}
				await peer.writeText(s.file, body);
				await peer.drain();
				gate.resolve();
				const answer = await pending;
				const index = indexSize(store, s.file);
				const row = await db.row(s.file);
				expect({ answer: answer.answer, row: row?.content === body, index }).toEqual({
					answer: SessionWriteVoidError.name,
					row: true,
					index: "SessionIndexUnconfirmedError",
				});
			},
			60_000,
		);

		/**
		 * The manager never sends an ambiguous chunk again (r6 section 12, general mutants; section 8): a turn's append
		 * commits, its answer is lost, and the immediate settle cannot run (`blockSettle`), so the chunk's outcome is
		 * unknown and the flush reports it. The manager keeps the chunk's lines waiting for that request's outcome; it
		 * forms no new request for them. A settle by id (`settleRequests`, as the manager's own recovery calls it) then
		 * answers `done`: the row holds the turn once, and the next turn lands once after it. A manager that sent the
		 * chunk's lines again in a new request would store the turn twice.
		 */
		it("The manager never sends an ambiguous chunk again (r6 section 12, section 8): a turn's append commits with its answer lost and its settle blocked; a settle by id answers done; the turn stored once, and the next turn once after it", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const fault = lostReplyFault(adapter, () => false, { sqliteAfterCommit: true });
			const store = await db.open({ claims: false, wrap: client => lostReplyClient(client, adapter, fault) });
			const owner = SessionManager.create(db.dir.path(), db.dir.join("owner"), store, { suppressBreadcrumb: true });
			owner.appendMessage(userTurn("the owner's first turn"));
			await owner.ensureOnDisk();
			await owner.flush();
			const file = owner.getSessionFile()!;
			const ONE = "the turn whose append is ambiguous";
			const NEXT = "the turn after it";
			const outcome = (promise: Promise<unknown>) =>
				promise.then(
					() => "ok",
					(error: unknown) => (error instanceof Error ? error.name : String(error)),
				);
			fault.match = (query, values) =>
				WRITES.test(query) && values.some(value => typeof value === "string" && value.includes(ONE));
			fault.armed = true;
			fault.blockSettle = true;
			owner.appendMessage(userTurn(ONE));
			const flushed = await outcome(owner.flush());
			fault.blockSettle = false;
			if (fault.lost !== 1 || fault.blocked === 0) {
				throw new Error(`UNKNOWN: the turn's answer was not lost with its settle blocked (${flushed})`);
			}
			const settled = await outcome(store.settleRequests!([file]));
			await store.drain(file).catch(() => undefined);
			const afterSettle = count((await db.row(file))?.content, ONE);
			owner.appendMessage(userTurn(NEXT));
			const next = await outcome(owner.flush());
			await owner.close().catch(() => undefined);
			const content = (await db.row(owner.getSessionFile()!))?.content ?? "";
			expect({
				flushed,
				settled,
				afterSettle,
				stayed: owner.getSessionFile() === file,
				one: count(content, ONE),
				next: count(content, NEXT),
				inOrder: content.indexOf(ONE) < content.indexOf(NEXT),
				nextFlushed: next,
			}).toEqual({
				flushed: SessionWriteOutcomeUnknownError.name,
				settled: "ok",
				afterSettle: 1,
				stayed: true,
				one: 1,
				next: 1,
				inOrder: true,
				nextFlushed: "ok",
			});
		}, 60_000);

		/**
		 * Receipt rows through the real store, S1, overlap (r6 sections 4 and 12): a settle waits for an attempt that
		 * still runs. The attempt's `COMMIT` is handed over and its answer lost, and the server has not run it yet: the
		 * attempt's transaction still holds the id's lock (PostgreSQL) or key (MySQL and MariaDB) and its uncommitted
		 * `done` receipt. The immediate settle waits for that lock; the `COMMIT` then runs, and the settle reads `done`:
		 * the call answers `replayed`, and the row holds X once. A settle that did not wait would read no receipt and
		 * answer `void` for an attempt that then commits. SQLite runs the statements of one process in one queue on one
		 * connection, so no settle can run while a transaction is open there: the row skips SQLite.
		 *
		 * S3 (a late attempt after a settle) is the row "Receipt rows, S3 late attempt after a settle" below. S5 (a
		 * failed attempt) is the ambiguous-ids row of sql-chain9-receipts.test.ts: the failed attempt is rolled back, its
		 * answer lost, and its settle writes `void`; the retry runs the settle, never an attempt.
		 */
		it.skipIf(adapter === "sqlite")(
			"Receipt rows, S1 overlap (r6 section 12): the attempt's COMMIT is handed over, its answer lost, and the server has not run it; the immediate settle waits for the attempt's lock; the COMMIT runs; the settle reads done: replayed, X once",
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(220);
				const seeded = await seed(db, s.file, s.id);
				const late: LateCommit = { armed: false, match: journalWrite(s.file) };
				const store = await db.open({ claims: false, wrap: client => lateCommitClient(client, adapter, late) });
				const writer = store.openWriter(s.file);
				const X = line("x220", "the append whose COMMIT the server runs late");
				// A statement of this table's receipts waits for a lock. MariaDB refreshes INNODB_TRX only when it was
				// not read for 0.1 s, so it is read every 0.15 s.
				const lockWaits = async (): Promise<number> => {
					const [row] = await db.sql(
						adapter === "postgres"
							? "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE @1"
							: "SELECT count(*) AS n FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE @1",
						[`%${db.table}_reqs%`],
					);
					return Number(row?.n);
				};
				late.armed = true;
				let answered = false;
				const call = answerOf(writer.append(X)).finally(() => {
					answered = true;
				});
				// Whichever comes first: the settle waits for the attempt's lock, or the call answers.
				await until(async () => answered || (late.send !== undefined && (await lockWaits()) > 0), 4000, {
					what: "the settle's lock wait or the call's answer",
					pollMs: 150,
				});
				const waited = !answered;
				if (!late.send) throw new Error("UNKNOWN: no COMMIT was held");
				const committed = await late.send();
				const first = await call;
				await writer.close().catch(() => undefined);
				await store.drain(s.file).catch(() => undefined);
				const row = await db.row(s.file);
				expect({
					waited,
					committed,
					answer: first.answer,
					once: count(row?.content, X),
					seedKept: row?.content.startsWith(seeded) ?? false,
				}).toEqual({
					waited: true,
					committed: "committed",
					answer: "replayed",
					once: 1,
					seedKept: true,
				});
			},
			60_000,
		);

		/**
		 * Receipt rows through the real store, S3, a late attempt after a settle (r6 sections 4 and 12). An append's
		 * attempt loses its answer and the immediate settle decides it: `void` (the server rolled the attempt back) or
		 * `done` (it committed). Then each way the public API has to send something for that request after the settle:
		 * the retry with its handle answers from the settle, and a settle of the path, the writer's close and the store's
		 * drain send nothing more of it. The manager's way is the row "The manager never sends an ambiguous chunk again".
		 * Last, a late attempt of the same request reaches the server: a new call whose request carries the settled id
		 * (the id the store forms is set for that one call), through the same store and its real statements. Its receipt
		 * gate reads the settled receipt, so the attempt writes nothing, answers as the settle did, and the receipt keeps
		 * the state the settle wrote.
		 */
		for (const arm of ["void", "done"] as const) {
			it(`Receipt rows, S3 late attempt after a settle (r6 section 12), ${arm}: the retry with the handle, the close and the drain send nothing more; a late attempt of the same id writes nothing and answers ${arm === "void" ? "void" : "replayed"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const s = session(arm === "void" ? 221 : 222);
				const seeded = await seed(db, s.file, s.id);
				const { store, fault } = await faulted(db, adapter, s.file);
				const writer = store.openWriter(s.file);
				const X = line(`x-late-${arm}`, `the append a late attempt sends again (${arm})`);
				fault.armed = true;
				fault.rollBack = arm === "void";
				const from = fault.sent.length;
				const first = await answerOf(writer.append(X));
				const [id] = requestIds(fault, from);
				if (fault.lost !== 1 || id === undefined) {
					throw new Error(`UNKNOWN: the append did not lose its answer once with a request id (${first.answer})`);
				}
				const afterSettle = fault.sent.length;
				const retry = await answerOf(writer.append(X, { retry: first.handle }));
				await writer.close().catch(() => undefined);
				await store.drain(s.file).catch(() => undefined);
				await store.settleRequests!([s.file]).catch(() => undefined);
				const quiet = {
					writes: journalWrites(fault, s.file, afterSettle),
					attempts: requestIds(fault, afterSettle).filter(seen => seen === id).length,
				};
				// The late attempt: one call whose request carries the settled id.
				const late = store.openWriter(s.file);
				const beforeLate = fault.sent.length;
				const formed = vi.spyOn(journalRevision, "newRequestId").mockReturnValueOnce(id);
				let lateAnswer: Awaited<ReturnType<typeof answerOf>>;
				try {
					lateAnswer = await answerOf(late.append(X));
				} finally {
					formed.mockRestore();
				}
				await late.close().catch(() => undefined);
				await store.drain(s.file).catch(() => undefined);
				const lateIds = requestIds(fault, beforeLate);
				if (!lateIds.includes(id)) {
					throw new Error(`UNKNOWN: the late attempt did not carry the settled id (${lateIds.join(", ")})`);
				}
				const row = await db.row(s.file);
				expect({
					first: first.answer,
					retry: retry.answer,
					quiet,
					late: lateAnswer.answer,
					lateWrites: journalWrites(fault, s.file, beforeLate),
					once: count(row?.content, X),
					seedKept: row?.content.startsWith(seeded) ?? false,
					receipt: (await receipts(db)).get(id),
				}).toEqual({
					first: arm === "void" ? SessionWriteVoidError.name : "replayed",
					retry: arm === "void" ? SessionWriteVoidError.name : "replayed",
					quiet: { writes: 0, attempts: 0 },
					late: arm === "void" ? SessionWriteVoidError.name : "replayed",
					lateWrites: 0,
					once: arm === "void" ? 0 : 1,
					seedKept: true,
					receipt: arm,
				});
			}, 60_000);
		}
	});
}
