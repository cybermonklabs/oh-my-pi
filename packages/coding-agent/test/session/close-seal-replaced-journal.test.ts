/**
 * A dispose seals the session manager and then closes it (`AgentSession.dispose`). A turn recorded on a read adopted
 * with no claim held waits for the check its write's claim owes that read. When a claiming peer replaced the journal
 * with B, of A's byte size, before that check, and the seal lands while the check runs, the session writes nothing
 * more to B, whose size matches what A wrote: the close rejects with `SessionJournalReplacedError`, B stays as the peer
 * wrote it, and the turn stays in the manager's memory. The controls: with nothing put the close writes the turn after
 * A's last entry and resolves; a peer's turn appended to A leaves a journal that still holds A, and the close takes the
 * peer's turn in and appends this session's turn after it, at its parent, so nothing of either is lost.
 *
 * On SQLite, PostgreSQL 16 and MySQL 8.4 (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`).
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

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
						// With nothing put the control seals at once: whether its check reads the session whole is not
						// what it tests.
						if (put !== "nothing") await scan.inScan;
						manager.seal({ keepEntries: true });
						scan.letGo();
						letGone = true;
						const close = await settled(manager.close());
						await settled(reader.drain());
						const journal = (await db.row(file))?.content ?? "";
						const seen = {
							sameSize: Buffer.byteLength(b) === Buffer.byteLength(a),
							// Whether the seal landed while the check read the session, where a peer put something.
							...(put === "nothing" ? {} : { scanned: scan.held() }),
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
							...(put === "nothing" ? {} : { scanned: true }),
							close: replaced
								? { name: "SessionJournalReplacedError", sessionFile: file, unsaved: 1 }
								: "resolved",
							notices: [],
							file: true,
							// A peer's appended turn is taken in, and this session's turn follows it at its own parent.
							journal: replaced
								? ["m2"]
								: appended
									? ["m1", "m3", "turn(parent m1)"]
									: ["m1", "turn(parent m1)"],
							untouched: replaced,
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
