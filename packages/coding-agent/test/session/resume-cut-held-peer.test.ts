/**
 * A resume read from its newest compaction's cut on, whose explicit claim (claimOpenedSession) finds the session held
 * by another live process, moves to a sibling. That holder can rewrite the session at any time, keeping the size, the
 * entry count and the cut's parent the read of the entries before the cut checks, and the store names no revision
 * that proves them unchanged: the sibling must not join the holder's entries before the cut to this session's own
 * from it on. It starts at the cut instead, and the notice counts the entries it does not keep and names the holder
 * where the store names one. A session whose history was read before the holder wrote keeps all of it. The holder is
 * a child process (LeaseProcess), so a SQLite claim, an OS lock, can refuse the resume's. SQLite always; PostgreSQL
 * and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { formatPersistenceNotice } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, LeaseProcess, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

/** Turns before the compaction: enough bytes that the open reads the session from the compaction's cut on. */
const TURNS = 400;

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-resume-cut-held-peer-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

describe("a resume from the cut beside a process that holds the session", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		// `changed`: the holder rewrote an entry before the cut and one after it, at the same size. `unchanged`: it
		// wrote the same bytes again. `read first`: the resume read the whole history before the holder rewrote it.
		for (const peerWrite of ["changed", "unchanged", "read first"] as const) {
			// If this regresses, the sibling holds the holder's entries before the cut and this session's after it, a
			// transcript neither process wrote, and the notice says nothing of it.
			it.skipIf(!url)(
				`${adapter}: ${peerWrite}: the sibling keeps only what the resume read`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: true, lease: STILL });
					const reader = await db.open({ claims: true, lease: STILL });
					const seed = SessionManager.create(db.dir.path(), db.dir.join("sessions"), writer, {
						suppressBreadcrumb: true,
					});
					await seed.ensureOnDisk();
					seed.appendMessage(userTurn("original prefix plan"));
					const turns = Array.from({ length: TURNS }, (_, index) =>
						seed.appendMessage(userTurn(`${index}: ${"padding ".repeat(425)}`)),
					);
					seed.appendCompaction("original compaction summary", undefined, turns.at(-20)!, 1000);
					const tailId = seed.appendMessage(userTurn("original final turn"));
					const source = seed.getSessionFile()!;
					const id = seed.getSessionId();
					await seed.close();
					await writer.drain();
					const a = (await db.row(source))!.content;
					const b = a
						.replace("original prefix plan", "external prefix plan")
						.replace("original final turn", "external final turn");
					// The control that the holder's rewrite keeps the size the read of the entries before the cut checks.
					expect([b !== a, Buffer.byteLength(b)]).toEqual([true, Buffer.byteLength(a)]);
					const manager = await SessionManager.open(source, undefined, reader, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					await using holder = await LeaseProcess.start(
						{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable },
						db.dir.join("holder"),
					);
					try {
						// The control that the open read from the cut on.
						expect([manager.isHistoryLoaded(), manager.getLeafId()]).toEqual([false, tailId]);
						if (peerWrite === "read first") await manager.loadHistory();
						const claimed = await holder.run({ op: "claim", sessionId: id, path: source });
						if (!claimed.held) throw new Error("UNKNOWN: the holder did not take the session's claim");
						await holder.run({ op: "write", path: source, content: peerWrite === "unchanged" ? a : b });
						const holderWrote = peerWrite === "unchanged" ? a : b;
						// The control that the holder's write landed.
						expect((await db.row(source))?.content === holderWrote).toBe(true);
						await manager.claimOpenedSession();
						manager.appendMessage(userTurn("a distinct continuation"));
						await manager.flush();
						const target = manager.getSessionFile()!;
						const saved = (await db.row(target))?.content ?? "";
						const notice = notices[0];
						const message = notice ? formatPersistenceNotice(notice) : "";
						const keepsHistory = peerWrite === "read first";
						const seen = {
							moved: target !== source,
							notices: notices.map(one => one.reason),
							keptOriginalPrefix: saved.includes("original prefix plan"),
							holderPrefix: saved.includes("external prefix plan"),
							keptOriginalTail: saved.includes("original final turn"),
							holderTail: saved.includes("external final turn"),
							continuation: saved.includes("a distinct continuation"),
							holderJournal: (await db.row(source))?.content === holderWrote ? "untouched" : "changed",
							notKept: notice?.notKept?.entries ?? 0,
							namesNotKept: message.includes("entries before its newest compaction are not in"),
							holderPid: notice?.holder?.pid,
							namesHolder: message.includes(`pid ${holder.pid}`),
						};
						// SQLite's claim is an OS lock, which names no holder.
						const named = adapter !== "sqlite" && !keepsHistory;
						expect(seen, JSON.stringify(seen)).toEqual({
							moved: true,
							notices: ["open-elsewhere"],
							keptOriginalPrefix: keepsHistory,
							holderPrefix: false,
							keptOriginalTail: true,
							holderTail: false,
							continuation: true,
							holderJournal: "untouched",
							notKept: keepsHistory ? 0 : expect.any(Number),
							namesNotKept: !keepsHistory,
							holderPid: named ? holder.pid : undefined,
							namesHolder: named,
						});
						if (!keepsHistory) expect(seen.notKept).toBeGreaterThan(0);
					} finally {
						await holder.run({ op: "release", sessionId: id });
						await manager.close().catch(() => undefined);
					}
				},
				120_000,
			);
		}
	}
});
