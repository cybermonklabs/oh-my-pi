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
 * The same holds for the check a resume's explicit claim (claimOpenedSession) runs: a close waits for it, and a claim
 * that lands after a close began goes at once.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, LeaseProcess, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const ID = "a1234567-1234-1234-1234-123456789abc";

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

/** Hold the first whole stored read of `file`, the claim's check, until `letGo`. */
function holdFirstWholeRead(reader: SqlSessionStorage, file: string) {
	const inScan = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let held = false;
	const readChunks = reader.readChunks.bind(reader) as (...args: unknown[]) => AsyncIterable<unknown>;
	const hooked = (...args: unknown[]): AsyncIterable<unknown> => {
		const [filePath, from, view, maxBytes] = args;
		const whole = filePath === file && (from ?? 0) === 0 && view === "stored" && maxBytes === undefined;
		return (async function* () {
			if (whole && !held) {
				held = true;
				inScan.resolve();
				await released.promise;
			}
			yield* readChunks(...args);
		})();
	};
	spyOn(reader, "readChunks").mockImplementation(hooked as unknown as SqlSessionStorage["readChunks"]);
	return { inScan: inScan.promise, letGo: () => released.resolve(), held: () => held };
}

/** Whether another process can take `sessionId`'s claim now; it lets the claim go at once. */
async function canClaim(other: LeaseProcess, sessionId: string, file: string): Promise<boolean> {
	const { held, error } = await other.run({ op: "claim", sessionId, path: file });
	if (error || held === undefined) throw new Error(`UNKNOWN: the other process's claim did not answer: ${error}`);
	if (held) await other.run({ op: "release", sessionId });
	return held;
}

describe("a seal during a write's claim check writes nothing to a replaced journal", () => {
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

describe("a close during a resume's explicit claim waits for the claim's check", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		// A peer replaced the journal with B, of A's size, before the resume's explicit claim, whose check then finds
		// it replaced. `while the claim is taken`: the close begins while the store takes the claim. `the step after
		// the claim lands`: it begins in the step after the store's answer reaches the manager, before the check reads.
		// `while the check reads`: it begins once the check reads the session, and `while the check reads, sealed`
		// with a seal before it. `after the check settled`, the control: the check moved the session to a sibling
		// before the close.
		for (const order of [
			"while the claim is taken",
			"the step after the claim lands",
			"while the check reads",
			"while the check reads, sealed",
			"after the check settled",
		] as const) {
			// If this regresses, the close resolves and lets the claim go while the check can still move the session and
			// write, or a claim that lands after the close is held by a closed session until the process exits.
			it.skipIf(!url)(
				`${adapter}: a close ${order}`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
					const writer = await db.open({ claims: true, lease: STILL });
					const reader = await db.open({ claims: true, lease: STILL });
					const a = transcript(ID, "answer seen by A", db.dir.path());
					const b = transcript(ID, "replacement by B", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
					// The control that B has A's size.
					expect([Buffer.byteLength(a), b !== a]).toEqual([Buffer.byteLength(b), true]);
					await writer.writeText(file, a);
					await writer.drain();
					const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
					expect(manager.getLeafId()).toBe("m1");
					const release = await writer.acquireSessionClaim!(ID, file);
					if (!release) throw new Error("UNKNOWN: the peer did not acquire the claim");
					await writer.writeText(file, b);
					await writer.drain();
					release();
					await writer.drain();
					expect((await db.row(file))?.content).toBe(b);
					await using other = await LeaseProcess.start(
						{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable },
						db.dir.join("other"),
					);
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					const scan = holdFirstWholeRead(reader, file);
					// Where the close began: before the check's read or after it.
					const steps: string[] = [];
					void scan.inScan.then(() => steps.push("check"));
					const startClose = () => {
						steps.push("close");
						return settled(manager.close());
					};
					// The first claim the resume asks for lands only when `land` runs; the store has taken it by then.
					const acquire = reader.acquireSessionClaim!.bind(reader);
					const taken = Promise.withResolvers<(() => void) | null>();
					const landing = Promise.withResolvers<(() => void) | null>();
					let asked = false;
					spyOn(reader, "acquireSessionClaim").mockImplementation((...args) => {
						if (asked) return acquire(...args);
						asked = true;
						void acquire(...args).then(taken.resolve, taken.reject);
						return landing.promise;
					});
					const claim = settled(manager.claimOpenedSession());
					let closing: Promise<string | Record<string, unknown>> | undefined;
					try {
						const store = await taken.promise;
						if (!store) throw new Error("UNKNOWN: the store did not take the resume's claim");
						let early = "no overlap";
						let claimableDuringCheck: boolean | undefined;
						if (order === "while the claim is taken") {
							// No check runs here to hold: a whole read the check makes is let go at once.
							scan.letGo();
							closing = startClose();
							await closing;
							landing.resolve(store);
						} else if (order === "the step after the claim lands") {
							const closed = Promise.withResolvers<string | Record<string, unknown>>();
							closing = closed.promise;
							landing.resolve(store);
							// The claim lands, and the close begins in the next step, after the claim is held.
							queueMicrotask(() => void startClose().then(closed.resolve));
							const first = await Promise.race([
								scan.inScan.then(() => "the check reads"),
								claim.then(() => "the claim settled"),
							]);
							// The control that the close began once the claim was held: a claim it let go runs no check.
							expect(first).toBe("the check reads");
						} else {
							landing.resolve(store);
							await scan.inScan;
							if (order === "after the check settled") {
								scan.letGo();
								await claim;
								await reader.drain();
							} else if (order === "while the check reads, sealed") manager.seal({ keepEntries: true });
							closing = startClose();
						}
						if (order !== "while the claim is taken" && order !== "after the check settled") {
							// A bounded wait for a close that must not settle while the check reads: nothing signals a
							// settle that does not happen, and the store's writes take real time.
							early = await Promise.race([
								closing.then(() => "settled"),
								Bun.sleep(1000).then(() => "still waiting"),
							]);
							claimableDuringCheck = await canClaim(other, ID, file);
						}
						scan.letGo();
						const claimed = await claim;
						const close = await closing;
						await settled(reader.drain());
						const target = manager.getSessionFile()!;
						const seen = {
							steps,
							early,
							claimableDuringCheck,
							claimed,
							close,
							scanned: scan.held(),
							notices: notices.map(notice => notice.reason),
							moved: target !== file,
							siblingHoldsA:
								target !== file && ((await db.row(target))?.content.includes("answer seen by A") ?? false),
							claimableAfterClose: await canClaim(other, ID, file),
							peerIntact: (await db.row(file))?.content === b,
						};
						const lands = order === "while the claim is taken";
						const sealed = order === "while the check reads, sealed";
						const overlaps = !lands && order !== "after the check settled";
						expect(seen, JSON.stringify(seen)).toEqual({
							// The control that the close came where the row puts it.
							steps: lands
								? ["close"]
								: order === "the step after the claim lands"
									? ["close", "check"]
									: ["check", "close"],
							early: overlaps ? "still waiting" : "no overlap",
							claimableDuringCheck: overlaps ? false : undefined,
							claimed: "resolved",
							close: sealed
								? expect.objectContaining({ name: "SessionJournalReplacedError", sessionFile: file })
								: "resolved",
							scanned: !lands,
							notices: lands || sealed ? [] : ["replaced"],
							moved: !lands && !sealed,
							siblingHoldsA: !lands && !sealed,
							claimableAfterClose: true,
							peerIntact: true,
						});
					} finally {
						landing.resolve(null);
						scan.letGo();
						await claim;
						await closing?.catch(() => undefined);
						await settled(manager.close());
					}
				},
				90_000,
			);
		}
	}
});
