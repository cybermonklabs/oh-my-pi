/**
 * The revision an append of unknown outcome told before its commit (`JournalPin.landed`): a write takes it as its base
 * only when it sends that append's text again first, and then pins the bytes the row holds. SQLite, with the answer to
 * one COMMIT taken away after the commit ran.
 *
 * - LR1: a resend batch of the lost append's line and a new line: each line once, and the index and the pin's digest
 *   are the row's. LR1s (one line sent again) and LR1u (no owner, no pin) are its controls.
 * - LR1m: a manager's resend after a lost append, then another store stores the same bytes again: the whole write
 *   stays in place (the pin's digest is the row's).
 * - LR2r: a manager restored to a snapshot from before a lost append: its next append does not extend the row that
 *   append left; it goes to a sibling, and the journal keeps what the store holds.
 * - LR2b: an atomic batch whose COMMIT answer is lost with an error no adapter names, whose read back and repair are
 *   refused: the next append keeps none of the batch on the session's path.
 * - LR3: two lost answers, then an append of a fresh line alone: it is refused, and the row keeps each line once.
 * - LR2p: another store changes the row after the lost append: the next append leaves that change as it is.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type LeaseDb, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-landed-revision-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

const SEED_TURN = "the seed turn";
/** The seed turn changed by another store, of the same byte length. */
const PEER_TURN = "the peer turn";

/** A session of one turn at `<sessions>/project/active.jsonl`, written through `writer`. */
async function seed(db: LeaseDb, writer: SqlSessionStorage): Promise<string> {
	const file = path.join(db.dir.join("sessions", "project"), "active.jsonl");
	await writer.writeText(file, transcript(Bun.randomUUIDv7(), SEED_TURN, db.dir.path()));
	await writer.drain();
	return file;
}

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/**
 * A store that claims nothing, whose next commit of a write of `file` (once `fault.armed`) runs and then throws: the
 * server took it, and its answer did not come. `generic` throws an error no adapter names; `blockReadBack` fails each
 * read of `file` while a lost answer is counted.
 */
async function loseNextCommit(db: LeaseDb, file: string) {
	const fault = { armed: false, lost: 0, wrote: false, generic: false, blockReadBack: false };
	const store = await db.open({
		claims: false,
		wrap: client => ({
			options: client.options,
			transaction: client.transaction.bind(client),
			end: () => client.end?.() ?? Promise.resolve(),
			async unsafe(query, values) {
				if (fault.blockReadBack && fault.lost > 0 && /^\s*SELECT\b/i.test(query) && values?.includes(file)) {
					throw new Error("the read back failed");
				}
				const rows = await client.unsafe(query, values);
				if (fault.armed && /^INSERT\b/i.test(query) && values?.includes(file)) fault.wrote = true;
				if (fault.armed && fault.wrote && query === "COMMIT") {
					fault.armed = false;
					fault.wrote = false;
					fault.lost++;
					if (fault.generic) throw new Error("the COMMIT answer was lost, with no adapter code");
					throw Object.assign(new Error("the COMMIT answer was lost"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
				}
				return rows;
			},
		}),
	});
	return { store, fault };
}

/** A message line of the session, parented on its seed turn. */
function line(id: string, body: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: "m1", timestamp: new Date().toISOString(), message: userTurn(body) })}\n`;
}

describe("the revision a lost append told (sqlite)", () => {
	for (const form of ["LR1s", "LR1", "LR1u", "LR3"] as const) {
		const what = {
			LR1s: "LR1s control: the lost append's line sent again alone is stored once, and the pin is the row's",
			LR1: "LR1: a batch of the lost append's line and a new line stores each once; the index and the pin's digest are the row's",
			LR1u: "LR1u control: the same batch with no owner stores each once, and the index is the row's",
			LR3: "LR3: after two lost answers, an append of a fresh line alone is refused, and the row keeps each line once",
		}[form];
		it(
			what,
			async () => {
				await using db = await openLeaseDb("sqlite", "sqlite");
				const peer = await db.open({ claims: false });
				const file = await seed(db, peer);
				const { store, fault } = await loseNextCommit(db, file);
				const owner = {};
				const tagged = form !== "LR1u";
				const original = (await db.row(file))!;
				const revision = await store.readStoredRevision!(file);
				if (revision === "absent") throw new Error("UNKNOWN: the seed is absent");
				if (tagged) {
					store.pinRevision!(
						file,
						{
							...revision,
							stored: new Bun.CryptoHasher("sha256").update(original.content),
							title: { title: undefined },
						},
						owner,
					);
				}
				const A = line("lost-line", "the append whose answer was lost é🌍");
				const B = line("new-line", "the new line after the lost answer π🌎");
				const C = line("fresh-line", "a fresh line alone ε🌏");
				const open = () => store.openWriter(file, { pinOwner: tagged ? owner : undefined });
				const first = open();
				fault.armed = true;
				const failed = await outcome(first.append(A));
				await first.close().catch(() => undefined);
				await store.drain(file).catch(() => undefined);
				if (failed === "ok" || fault.lost !== 1 || (await db.row(file))?.content !== original.content + A) {
					throw new Error(
						`UNKNOWN: the first append did not land with its answer lost (${failed}, ${fault.lost})`,
					);
				}
				const later = open();
				let fresh: string | undefined;
				if (form === "LR1s") {
					expect(await outcome(later.append(A))).toBe("ok");
				} else {
					fault.armed = form === "LR3";
					later.appendSync!(A);
					later.appendSync!(B);
					const retry = await outcome(later.flush());
					if (form === "LR3") {
						if (retry === "ok" || (fault.lost as number) !== 2) {
							throw new Error(`UNKNOWN: the second answer was not lost (${retry})`);
						}
						await later.close().catch(() => undefined);
						await store.drain(file).catch(() => undefined);
						const third = open();
						fresh = await outcome(third.append(C));
						await third.close().catch(() => undefined);
						await store.drain(file).catch(() => undefined);
					} else {
						expect(retry).toBe("ok");
					}
				}
				await later.close().catch(() => undefined);
				await store.drain(file).catch(() => undefined);
				const row = (await db.row(file))!;
				const pin = store.pinnedRevision?.(file, owner);
				const result = {
					content: row.content === original.content + A + (form === "LR1s" ? "" : B),
					fresh: fresh?.startsWith("SessionWriteConflictError") ? "refused" : fresh,
					index: form === "LR3" ? "not compared" : store.statSync(file).size === row.byteLen,
					digest:
						tagged && form !== "LR3"
							? pin?.stored !== undefined && sha256(row.content) === pin.stored.copy().digest("hex")
							: "no pin",
				};
				expect(result).toEqual({
					content: true,
					fresh: form === "LR3" ? "refused" : undefined,
					index: form === "LR3" ? "not compared" : true,
					digest: tagged && form !== "LR3" ? true : "no pin",
				});
				if (form === "LR3") {
					// The store's own listing reads the row as it is.
					await store.refresh?.({ paths: [file] });
					expect(store.statSync(file).size).toBe(row.byteLen);
				}
			},
			10_000,
		);
	}

	for (const arm of ["LR1m", "LR2r", "LR2p"] as const) {
		const what = {
			LR1m: "LR1m: a manager's resend after a lost append, then another store's same bytes again: the whole write stays in place",
			LR2r: "LR2r: a manager restored to a snapshot from before a lost append goes to a sibling; the journal keeps what the store holds",
			LR2p: "LR2p control: another store's same-length change after the lost append stays as it is",
		}[arm];
		it(
			what,
			async () => {
				await using db = await openLeaseDb("sqlite", "sqlite");
				const peer = await db.open({ claims: false });
				const file = await seed(db, peer);
				const { store, fault } = await loseNextCommit(db, file);
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				try {
					const snapshot = manager.captureState();
					const firstTurn = "the first append, whose answer was lost";
					const secondTurn = "the second append, which sends one line more";
					const failure = Promise.withResolvers<Error>();
					const stop = manager.onPersistenceError(error => failure.resolve(error));
					fault.armed = true;
					manager.appendMessage(userTurn(firstTurn));
					await failure.promise;
					await store.drain(file).catch(() => undefined);
					stop();
					const landed = (await db.row(file))!;
					if (fault.lost !== 1 || !landed.content.includes(firstTurn)) {
						throw new Error("UNKNOWN: the first append did not land with its answer lost");
					}
					let peerBody: string | undefined;
					if (arm === "LR2r") {
						manager.restoreState(snapshot);
						if (JSON.stringify(manager.getEntries()).includes(firstTurn)) {
							throw new Error("UNKNOWN: the restored manager still holds the first turn");
						}
					} else if (arm === "LR2p") {
						peerBody = landed.content.replace(SEED_TURN, PEER_TURN);
						await peer.writeText(file, peerBody);
						await peer.drain();
					}
					manager.appendMessage(userTurn(secondTurn));
					const flush = await outcome(manager.flush());
					const at = manager.getSessionFile()!;
					const journal = (await db.row(file))!;
					const written = (await db.row(at))!;
					const pin = store.pinnedRevision?.(at, manager);
					if (arm === "LR1m") {
						const before = manager.getSessionFile();
						const index = store.statSync(file).size === journal.byteLen;
						const digest =
							pin?.stored !== undefined && pin.stored.copy().digest("hex") === sha256(journal.content);
						await peer.writeText(file, journal.content);
						await peer.drain();
						const rewrite = await outcome(manager.rewriteEntries());
						expect({
							flush,
							stayed: at === file,
							firstOnce: journal.content.split(firstTurn).length - 1,
							secondOnce: journal.content.split(secondTurn).length - 1,
							index,
							digest,
							rewrite,
							samePath: manager.getSessionFile() === before,
						}).toEqual({
							flush: "ok",
							stayed: true,
							firstOnce: 1,
							secondOnce: 1,
							index: true,
							digest: true,
							rewrite: "ok",
							samePath: true,
						});
					} else {
						expect({
							flush,
							stayed: at === file,
							journalExact: journal.content === (peerBody ?? landed.content),
							secondInJournal: journal.content.includes(secondTurn),
							secondWritten: written.content.includes(secondTurn),
							firstWritten: written.content.includes(firstTurn),
							index: store.statSync(at).size === written.byteLen,
						}).toEqual({
							flush: "ok",
							stayed: false,
							journalExact: true,
							secondInJournal: false,
							secondWritten: true,
							// The restored manager took the first turn back; after the other store's change, it still holds it.
							firstWritten: arm === "LR2p",
							index: true,
						});
					}
				} finally {
					await manager.close().catch(() => undefined);
				}
			},
			10_000,
		);
	}

	it("LR2b: a batch whose COMMIT answer is lost with an unnamed error, whose read back and repair are refused, leaves none of its records on the session's path", async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const peer = await db.open({ claims: false });
		const file = await seed(db, peer);
		const { store, fault } = await loseNextCommit(db, file);
		const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
		const batchTurn = "the atomic batch the rollback took out";
		const laterTurn = "the next append after the rollback";
		try {
			const write = store.writeLinesAtomic.bind(store);
			let refusedRepair = 0;
			store.writeLinesAtomic = async (at, lines, options) => {
				if (at === file && fault.lost > 0) {
					refusedRepair++;
					throw new Error("the repair was refused before it reached the store");
				}
				return write(at, lines, options);
			};
			fault.armed = true;
			fault.generic = true;
			fault.blockReadBack = true;
			const batch = await outcome(manager.appendEntriesAtomically(() => manager.appendMessage(userTurn(batchTurn))));
			store.writeLinesAtomic = write;
			fault.blockReadBack = false;
			if (
				fault.lost !== 1 ||
				refusedRepair === 0 ||
				!batch.includes("SessionPersistenceIndeterminateError") ||
				JSON.stringify(manager.getEntries()).includes(batchTurn) ||
				!(await db.row(file))?.content.includes(batchTurn)
			) {
				throw new Error(
					`UNKNOWN: the batch did not land, roll back and refuse its repair (${batch}, ${refusedRepair})`,
				);
			}
			manager.appendMessage(userTurn(laterTurn));
			const flush = await outcome(manager.flush());
			const at = manager.getSessionFile()!;
			const written = (await db.row(at))!;
			expect({
				flush,
				batchOnPath: written.content.includes(batchTurn),
				laterOnPath: written.content.includes(laterTurn),
			}).toEqual({ flush: "ok", batchOnPath: false, laterOnPath: true });
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 10_000);
});
