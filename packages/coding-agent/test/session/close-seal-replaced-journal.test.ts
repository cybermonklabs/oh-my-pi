/**
 * A dispose seals the session manager and then closes it (`AgentSession.dispose`). A turn recorded on a read adopted
 * with no claim held waits for the check its write's claim owes that read. When a claiming peer replaced the journal
 * with B, of A's byte size, before that check, and the seal lands while the check runs, the session writes nothing
 * more to B, whose size matches what A wrote: the close rejects with `SessionJournalReplacedError`, B stays as the peer
 * wrote it, and the turn stays in the manager's memory. The controls: with nothing put the close writes the turn after
 * A's last entry and resolves; a peer's turn appended to A leaves a journal that still holds A, which the sealed close
 * does not take in, so its whole publish is refused and it rejects with the store's failure, the peer's journal
 * untouched, as before the change that added `SessionJournalReplacedError`.
 *
 * The same holds for a session the store already queued for a later send: an earlier failure the store sends again
 * (a refused turn, or a claim's check the store failed) put the session in the store's queue. Its close then holds
 * nothing for that send, and another session's write that lands on the same store leaves B as the peer wrote it.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { storeUnavailable } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage, SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const ID = "a1234567-1234-1234-1234-123456789abc";

/** The rejection's name and the fields a `SessionJournalReplacedError` names, or `"resolved"`. */
function settled(work: Promise<unknown>): Promise<string | Record<string, unknown>> {
	return work.then(
		() => "resolved",
		(error: unknown) => {
			if (!(error instanceof Error)) return String(error);
			if (error.name !== "SessionJournalReplacedError") return `${error.name}: ${error.message}`;
			const named = error as Error & { sessionFile?: unknown; unsaved?: unknown };
			return { name: error.name, sessionFile: named.sessionFile, unsaved: named.unsaved };
		},
	);
}

/** The name of what `settled` returned: `"resolved"` or the rejection's name, its message aside. */
function nameOf(outcome: string | Record<string, unknown>): unknown {
	return typeof outcome === "string" ? outcome.split(":")[0] : outcome.name;
}

/** The stored entries, the turn named by its parent. */
function entries(text: string, turn: string): string[] {
	const rows: string[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const row: unknown = JSON.parse(line);
		if (!isRecord(row) || row.type === "session" || typeof row.id !== "string") continue;
		rows.push(row.id === turn ? `turn(parent ${String(row.parentId)})` : row.id);
	}
	return rows;
}

/** The ids of the stored entries, each of `names` given its name. */
function entryIds(text: string, names: Record<string, string>): string[] {
	const rows: string[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const row: unknown = JSON.parse(line);
		if (!isRecord(row) || row.type === "session" || typeof row.id !== "string") continue;
		rows.push(names[row.id] ?? row.id);
	}
	return rows;
}

/** A whole stored read held until `letGo`: `held` once it began, `failed` once a read failed as asked. */
interface HeldRead {
	inScan: Promise<void>;
	letGo: () => void;
	held: () => boolean;
	failed: () => boolean;
}

/**
 * Hold the first whole stored read of `file`, the claim's check, until `letGo`. With `failFirst`, the first such read
 * fails with it instead, and the next one is held.
 */
function holdFirstWholeRead(reader: SqlSessionStorage, file: string, failFirst?: Error): HeldRead {
	const inScan = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let held = false;
	let failed = false;
	const readChunks = reader.readChunks.bind(reader) as (...args: unknown[]) => AsyncIterable<unknown>;
	const hooked = (...args: unknown[]): AsyncIterable<unknown> => {
		const [filePath, from, view, maxBytes] = args;
		const whole = filePath === file && (from ?? 0) === 0 && view === "stored" && maxBytes === undefined;
		return (async function* () {
			if (whole && failFirst && !failed) {
				failed = true;
				throw failFirst;
			}
			if (whole && !held) {
				held = true;
				inScan.resolve();
				await released.promise;
			}
			yield* readChunks(...args);
		})();
	};
	spyOn(reader, "readChunks").mockImplementation(hooked as unknown as SqlSessionStorage["readChunks"]);
	return { inScan: inScan.promise, letGo: () => released.resolve(), held: () => held, failed: () => failed };
}

/** What a server that refuses the connection answers: the store queues the session's write for a later send. */
function connectionRefused(): Error {
	return Object.assign(new Error("Failed to connect"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_CONNECTION_REFUSED",
	});
}

/** A client whose every statement, transaction and reserve fails as an unreachable server while `refuse.on`. */
function refusing(refuse: { on: boolean; refused: number }) {
	return (client: SqlSessionStorageClient): SqlSessionStorageClient =>
		new Proxy(client, {
			get(target, prop) {
				const value = Reflect.get(target, prop, target) as unknown;
				if ((prop === "unsafe" || prop === "transaction" || prop === "reserve") && typeof value === "function") {
					return (...args: unknown[]) => {
						if (refuse.on) {
							refuse.refused++;
							return Promise.reject(connectionRefused());
						}
						return (value as (...a: unknown[]) => unknown).apply(target, args);
					};
				}
				return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
			},
		});
}

/** `work`, or a rejection that names `what` once `ms` passed without it. */
function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
	const late = Promise.withResolvers<T>();
	const timer = setTimeout(() => late.reject(new Error(`UNKNOWN: ${what} did not happen in ${ms} ms`)), ms);
	return Promise.race([work, late.promise]).finally(() => clearTimeout(timer));
}

describe("a seal during a write's claim check writes nothing to a replaced journal", () => {
	let home: TempDir;
	beforeAll(async () => {
		resetSettingsForTest();
		home = TempDir.createSync("@omp-close-seal-replaced-");
		await Settings.init({ inMemory: true, cwd: home.path() });
	});
	afterAll(() => {
		home?.removeSync();
		resetSettingsForTest();
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const put of ["B of A's size", "a peer's appended turn", "nothing"] as const) {
			// If this regresses, the close appends A's turn to B's journal after a record B does not hold and resolves,
			// and nothing tells the user or the peer.
			it.skipIf(!url)(
				`${adapter}: ${put}, then a turn, a seal during its claim's check, and close`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
					const old = await db.open({ claims: false });
					const peer = await db.open({ claims: true, lease: STILL });
					const a = transcript(ID, "answer seen by A", db.dir.path());
					const b = transcript(ID, "replacement by B", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
					await old.writeText(file, a);
					await old.drain();
					const reader = await db.open({ claims: true, lease: STILL });
					const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					const m3 = transcript(ID, "the peer's side turn", db.dir.path())
						.split("\n")[1]!
						.replace('"id":"m1"', '"id":"m3"')
						.replace('"parentId":null', '"parentId":"m1"');
					const published = put === "B of A's size" ? b : put === "a peer's appended turn" ? `${a}${m3}\n` : a;
					if (put !== "nothing") {
						const release = await peer.acquireSessionClaim!(ID, file);
						if (!release) throw new Error("UNKNOWN: the peer did not acquire the claim");
						await peer.writeText(file, published);
						await peer.drain();
						release();
						await peer.drain();
					}
					const scan = holdFirstWholeRead(reader, file);
					let letGone = false;
					try {
						const turn = manager.appendMessage(userTurn("the last turn before exit"));
						// With nothing put the check reads no whole session to hold, so the control seals at once.
						if (put !== "nothing") await scan.inScan;
						manager.seal({ keepEntries: true });
						scan.letGo();
						letGone = true;
						const close = await settled(manager.close());
						await settled(reader.drain());
						const journal = (await db.row(file))?.content ?? "";
						const seen = {
							sameSize: Buffer.byteLength(b) === Buffer.byteLength(a),
							scanned: scan.held(),
							// The rejection's name, its message aside.
							close: typeof close === "string" ? close.split(":")[0] : close,
							notices: notices.map(notice => notice.reason),
							file: manager.getSessionFile() === file,
							journal: entries(journal, turn),
							untouched: journal === published,
							turnKept: manager.getEntry(turn)?.type === "message",
						};
						const replaced = put === "B of A's size";
						const appended = put === "a peer's appended turn";
						expect(seen, JSON.stringify({ ...seen, close })).toEqual({
							// The controls that B has A's size and that the seal landed while the check read the session.
							sameSize: true,
							scanned: put !== "nothing",
							close: replaced
								? { name: "SessionJournalReplacedError", sessionFile: file, unsaved: 1 }
								: appended
									? "SessionPersistenceIndeterminateError"
									: "resolved",
							notices: [],
							file: true,
							journal: replaced ? ["m2"] : appended ? ["m1", "m3"] : ["m1", "turn(parent m1)"],
							untouched: put !== "nothing",
							turnKept: true,
						});
					} finally {
						if (!letGone) scan.letGo();
						await settled(manager.close());
					}
				},
				90_000,
			);
		}
	}
});

describe("a close that finds its journal replaced holds nothing for a later send", () => {
	let home: TempDir;
	beforeAll(async () => {
		resetSettingsForTest();
		home = TempDir.createSync("@omp-close-seal-replaced-held-");
		await Settings.init({ inMemory: true, cwd: home.path() });
	});
	afterAll(() => {
		home?.removeSync();
		resetSettingsForTest();
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const put of ["B of A's size", "B of another size", "nothing"] as const) {
			// If this regresses, a session the store queued after a refused turn rejects its close with
			// SessionJournalReplacedError ("wrote nothing more") and still holds its transcript: the send that another
			// session's landed write starts publishes A's turns over B, and nobody is told.
			it.skipIf(!url)(
				`${adapter}: a turn the store refused, ${put}, a seal during the next turn's check, close, then another session's write`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
					const old = await db.open({ claims: false });
					const peer = await db.open({ claims: true, lease: STILL });
					const refuse = { on: false, refused: 0 };
					const reader = await db.open({ claims: true, lease: STILL, wrap: refusing(refuse) });
					const a = transcript(ID, "answer seen by A", db.dir.path());
					const sameSize = transcript(ID, "replacement by B", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
					const otherSize = transcript(ID, "a longer replacement written by the peer B", db.dir.path()).replace(
						'"id":"m1"',
						'"id":"m2"',
					);
					const b = put === "B of another size" ? otherSize : sameSize;
					await old.writeText(file, a);
					await old.drain();
					const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					const replaced = put !== "nothing";
					let scan: HeldRead | undefined;
					let letGone = false;
					try {
						// The store is down: the first turn's write is refused, and the store queues the session.
						refuse.on = true;
						const t0 = manager.appendMessage(userTurn("a turn the store refused"));
						const firstFlush = nameOf(await within(settled(manager.flush()), 30_000, "the refused flush"));
						const refusedAtFirst = refuse.refused;
						refuse.on = false;
						// A claiming peer replaces the journal with B, then lets its claim go.
						if (replaced) {
							const release = await peer.acquireSessionClaim!(ID, file);
							if (!release) throw new Error("UNKNOWN: the peer did not acquire the claim");
							await peer.writeText(file, b);
							await peer.drain();
							release();
							await peer.drain();
						}
						const published = replaced ? b : a;
						// The next turn's claim check reads the journal; the seal lands while it reads.
						scan = holdFirstWholeRead(reader, file);
						const t1 = manager.appendMessage(userTurn("the last turn before exit"));
						if (replaced) await within(scan.inScan, 20_000, "the claim check's whole read");
						manager.seal({ keepEntries: true });
						scan.letGo();
						letGone = true;
						const close = await within(settled(manager.close()), 60_000, "the close");
						const holdsAfterClose = manager.holdsTranscript();
						const journalAfterClose = (await db.row(file))?.content ?? "";
						// Another session's write lands on the same store, and it closes: a transcript held is sent now.
						const other = SessionManager.create(db.dir.path(), db.dir.join("sessions"), reader, {
							suppressBreadcrumb: true,
						});
						await other.ensureOnDisk();
						other.appendMessage(userTurn("another session's turn"));
						await other.flush();
						const otherClose = nameOf(await settled(other.close()));
						await settled(reader.drain());
						const journal = (await db.row(file))?.content ?? "";
						const names = { [t0]: "t0", [t1]: "t1" };
						const seen = {
							// The controls that the outage refused the first turn and that B has A's size or not.
							refused: refusedAtFirst > 0,
							firstFlush,
							sameSize: Buffer.byteLength(b) === Buffer.byteLength(a),
							scanned: scan.held(),
							close: nameOf(close),
							holdsAfterClose,
							journalAfterClose: entryIds(journalAfterClose, names),
							otherClose,
							journal: entryIds(journal, names),
							untouched: journal === published,
							holdsAtEnd: manager.holdsTranscript(),
							notices: notices.map(notice => notice.reason),
							turnsKept: [t0, t1].every(id => manager.getEntry(id)?.type === "message"),
						};
						expect(seen, JSON.stringify({ ...seen, close })).toEqual(
							replaced
								? {
										refused: true,
										firstFlush: expect.not.stringMatching(/^resolved$/),
										sameSize: put === "B of A's size",
										scanned: true,
										close: "SessionJournalReplacedError",
										holdsAfterClose: false,
										journalAfterClose: ["m2"],
										otherClose: "resolved",
										journal: ["m2"],
										untouched: true,
										holdsAtEnd: false,
										notices: [],
										turnsKept: true,
									}
								: {
										// The control: nothing put, every turn of A's reaches the journal, by the close or the
										// held send.
										refused: true,
										firstFlush: expect.not.stringMatching(/^resolved$/),
										sameSize: true,
										scanned: expect.any(Boolean),
										close: expect.any(String),
										holdsAfterClose: expect.any(Boolean),
										journalAfterClose: expect.any(Array),
										otherClose: "resolved",
										journal: ["m1", "t0", "t1"],
										untouched: false,
										holdsAtEnd: false,
										notices: [],
										turnsKept: true,
									},
						);
					} finally {
						refuse.on = false;
						if (scan && !letGone) scan.letGo();
						await settled(manager.close());
					}
				},
				150_000,
			);
		}

		for (const failed of [true, false] as const) {
			// If this regresses, a session the store queued after its claim's check failed rejects its close with
			// SessionJournalReplacedError and keeps the session queued: the send that another session's landed write
			// starts publishes A's turns over B.
			it.skipIf(!url)(
				`${adapter}: ${failed ? "a claim's check the store failed" : "no failure before"}, B of A's size, a seal during the next check, close, then another session's write`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
					const old = await db.open({ claims: false });
					const peer = await db.open({ claims: true, lease: STILL });
					const reader = await db.open({ claims: true, lease: STILL });
					const a = transcript(ID, "answer seen by A", db.dir.path());
					const b = transcript(ID, "replacement by B", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
					await old.writeText(file, a);
					await old.drain();
					const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
					const release = await peer.acquireSessionClaim!(ID, file);
					if (!release) throw new Error("UNKNOWN: the peer did not acquire the claim");
					await peer.writeText(file, b);
					await peer.drain();
					release();
					await peer.drain();
					const failure = failed ? storeUnavailable("a read of the claim's check failed") : undefined;
					const scan = holdFirstWholeRead(reader, file, failure);
					const latched = Promise.withResolvers<Error>();
					const unsubscribe = manager.onPersistenceError(latched.resolve);
					const other = SessionManager.create(db.dir.path(), db.dir.join("sessions"), reader, {
						suppressBreadcrumb: true,
					});
					let letGone = false;
					try {
						let latchedFailure = false;
						if (failure) {
							// The first turn's check fails: the store queues the session.
							manager.appendMessage(userTurn("a turn whose check failed"));
							latchedFailure =
								(await within(latched.promise, 20_000, "the failed check's report")) === failure &&
								manager.getPersistenceFailure() === failure;
						}
						const turn = manager.appendMessage(userTurn("the last turn before exit"));
						await within(scan.inScan, 20_000, "the claim check's whole read");
						manager.seal({ keepEntries: true });
						scan.letGo();
						letGone = true;
						const close = await within(settled(manager.close()), 60_000, "the close");
						const holdsAfterClose = manager.holdsTranscript();
						await settled(reader.drain());
						const before = (await db.row(file))?.content ?? "";
						// Another session's write lands on the same store, and it closes: a session queued is sent now.
						other.appendMessage(userTurn("another session's turn"));
						await other.ensureOnDisk();
						await other.flush();
						const otherFile = other.getSessionFile()!;
						const otherClose = nameOf(await settled(other.close()));
						await settled(reader.drain());
						const after = (await db.row(file))?.content ?? "";
						const seen = {
							// The controls that the first check failed as asked, and that the other session's write landed.
							latchedFailure,
							failedFirst: scan.failed(),
							scanned: scan.held(),
							close: nameOf(close),
							holdsAfterClose,
							otherClose,
							otherSaved: ((await db.row(otherFile))?.content ?? "").includes("another session's turn"),
							beforeUntouched: before === b,
							afterUntouched: after === b,
							holdsAtEnd: manager.holdsTranscript(),
							turnKept: manager.getEntry(turn)?.type === "message",
						};
						expect(seen, JSON.stringify({ ...seen, close })).toEqual({
							latchedFailure: failed,
							failedFirst: failed,
							scanned: true,
							close: "SessionJournalReplacedError",
							holdsAfterClose: false,
							otherClose: "resolved",
							otherSaved: true,
							beforeUntouched: true,
							afterUntouched: true,
							holdsAtEnd: false,
							turnKept: true,
						});
					} finally {
						unsubscribe();
						if (!letGone) scan.letGo();
						manager.releaseRetainedEntries();
						await settled(other.close());
					}
				},
				150_000,
			);
		}
	}
});
