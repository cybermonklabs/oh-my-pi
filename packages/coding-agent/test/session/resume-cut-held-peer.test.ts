/**
 * A resume read from its newest compaction's cut on, whose explicit claim (claimOpenedSession) finds the session held
 * by another live process, moves to a sibling. That holder can rewrite the session at any time, keeping the size, the
 * entry count and the cut's parent the read of the entries before the cut checks, and the store names no revision
 * that proves them unchanged: the sibling must not join the holder's entries before the cut to this session's own
 * from it on. It starts at the cut instead, and the notice counts the entries it does not keep and names the holder
 * where the store names one. A session whose history was read before the holder wrote keeps all of it. The same holds
 * where the resume read its history after the holder rewrote it, for a subagent transcript that follows its parent
 * held by another process, and for an append that lands while the holder is looked up. The holder is a child process
 * (LeaseProcess), so a SQLite claim, an OS lock, can refuse the resume's. SQLite always; PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { formatPersistenceNotice } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, LeaseProcess, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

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

/**
 * A session of {@link TURNS} turns that `writer` wrote in `dir`, compacted twenty turns before its end, with a first
 * turn and a last one the holder's rewrite changes at the same size: its file, id and last entry, the stored
 * transcript `a`, the holder's rewrite `b`, and how many entries `a` holds before the compaction's kept start.
 */
async function seedCompacted(db: LeaseDb, writer: SqlSessionStorage, dir = "sessions") {
	const seed = SessionManager.create(db.dir.path(), db.dir.join(dir), writer, { suppressBreadcrumb: true });
	await seed.ensureOnDisk();
	seed.appendMessage(userTurn("original prefix plan"));
	const turns = Array.from({ length: TURNS }, (_, index) =>
		seed.appendMessage(userTurn(`${index}: ${"padding ".repeat(425)}`)),
	);
	const firstKept = turns.at(-20)!;
	seed.appendCompaction("original compaction summary", undefined, firstKept, 1000);
	const tailId = seed.appendMessage(userTurn("original final turn"));
	const file = seed.getSessionFile()!;
	const id = seed.getSessionId();
	await seed.close();
	await writer.drain();
	const a = (await db.row(file))!.content;
	const b = a
		.replace("original prefix plan", "external prefix plan")
		.replace("original final turn", "external final turn");
	// The control that the holder's rewrite keeps the size the read of the entries before the cut checks.
	expect([b !== a, Buffer.byteLength(b)]).toEqual([true, Buffer.byteLength(a)]);
	const ids = a
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line) as { type: string; id?: unknown })
		.filter(record => record.type !== "session" && typeof record.id === "string")
		.map(record => record.id as string);
	const preCut: ReadonlySet<string> = new Set(ids.slice(0, ids.indexOf(firstKept)));
	// The control that the cut has entries before it.
	expect(preCut.size).toBeGreaterThan(0);
	return { file, id, tailId, a, b, preCut, beforeCut: preCut.size };
}

/** What the session saved in `target` and its first notice say, against the journal `holderWrote` at `source`. */
async function savedAs(
	db: LeaseDb,
	source: string,
	target: string,
	holderWrote: string,
	notices: readonly SessionPersistenceNotice[],
	holderPid: number,
) {
	const saved = (await db.row(target))?.content ?? "";
	const notice = notices[0];
	const message = notice ? formatPersistenceNotice(notice) : "";
	return {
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
		namesHolder: message.includes(`pid ${holderPid}`),
	};
}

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
					const { file: source, id, tailId, a, b } = await seedCompacted(db, writer);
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
						const holderWrote = peerWrite === "unchanged" ? a : b;
						await holder.run({ op: "write", path: source, content: holderWrote });
						// The control that the holder's write landed.
						expect((await db.row(source))?.content === holderWrote).toBe(true);
						await manager.claimOpenedSession();
						manager.appendMessage(userTurn("a distinct continuation"));
						await manager.flush();
						const keepsHistory = peerWrite === "read first";
						const seen = await savedAs(db, source, manager.getSessionFile()!, holderWrote, notices, holder.pid);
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

describe("a resume that read its history after the holder rewrote it", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		// The resume read the entries before the cut while another process held the session and had rewritten them,
		// then claimed it or wrote. The control is `read first` above: a history read before the holder wrote is kept.
		for (const then of ["explicit claim", "first write"] as const) {
			// If this regresses, the sibling holds the holder's entries before the cut and this session's after it, and
			// the notice says nothing of it.
			it.skipIf(!url)(
				`${adapter}: read after the holder wrote, then the ${then}: the sibling leaves the holder's entries out`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: true, lease: STILL });
					const reader = await db.open({ claims: true, lease: STILL });
					const { file: source, id, tailId, b, preCut, beforeCut } = await seedCompacted(db, writer);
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
						const claimed = await holder.run({ op: "claim", sessionId: id, path: source });
						if (!claimed.held) throw new Error("UNKNOWN: the holder did not take the session's claim");
						await holder.run({ op: "write", path: source, content: b });
						// The control that the holder's write landed.
						expect((await db.row(source))?.content === b).toBe(true);
						await manager.loadHistory();
						const shown = manager.getEntries();
						const read = {
							shownBeforeCut: shown.filter(entry => preCut.has(entry.id)).length,
							holderPrefixShown: JSON.stringify(shown).includes("external prefix plan"),
						};
						// The control that the read put the holder's entries before the cut into what the session shows.
						expect(read).toEqual({ shownBeforeCut: beforeCut, holderPrefixShown: true });
						if (then === "explicit claim") await manager.claimOpenedSession();
						manager.appendMessage(userTurn("a distinct continuation"));
						await manager.flush();
						await reader.drain();
						const seen = await savedAs(db, source, manager.getSessionFile()!, b, notices, holder.pid);
						// SQLite's claim is an OS lock, which names no holder.
						const named = adapter !== "sqlite";
						expect(seen, JSON.stringify({ ...seen, beforeCut })).toEqual({
							moved: true,
							notices: ["open-elsewhere"],
							keptOriginalPrefix: false,
							holderPrefix: false,
							keptOriginalTail: true,
							holderTail: false,
							continuation: true,
							holderJournal: "untouched",
							notKept: beforeCut,
							namesNotKept: true,
							holderPid: named ? holder.pid : undefined,
							namesHolder: named,
						});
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

describe("a subagent transcript read from its cut follows a parent another process holds", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		// `holder rewrote`: the parent's holder rewrote the transcript's first entry and its last at the same size before
		// the transcript's next write follows the parent. `holder rewrote, then read`: the transcript read its history
		// after that, while the parent's holder, whose lease the transcript is written under on SQL storage, held it.
		// `read first`, the control: the transcript read its history before the holder wrote, and keeps all of it.
		for (const order of ["holder rewrote", "holder rewrote, then read", "read first"] as const) {
			// If this regresses, the copy beside the parent joins the holder's entries before the cut to the transcript's
			// own from it on, and the notice says nothing of it.
			it.skipIf(!url)(
				`${adapter}: ${order}: the copy beside the parent keeps only what the transcript read`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: true, lease: STILL });
					// The parent session.
					const parent = SessionManager.create(db.dir.path(), db.dir.join("sessions"), writer, {
						suppressBreadcrumb: true,
					});
					await parent.ensureOnDisk();
					parent.appendMessage(userTurn("the parent's turn"));
					const parentFile = parent.getSessionFile()!;
					const parentId = parent.getSessionId();
					await parent.close();
					// The transcript's body, made as a session elsewhere, then put under the parent's stem.
					const { tailId, a, b, preCut, beforeCut } = await seedCompacted(db, writer, "scratch");
					const childFile = `${parentFile.slice(0, -".jsonl".length)}/task-agent.jsonl`;
					await writer.writeText(childFile, a);
					await writer.drain();
					expect((await db.row(childFile))?.content === a).toBe(true);
					const reader = await db.open({ claims: true, lease: STILL });
					const manager = await SessionManager.open(childFile, undefined, reader, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					await using holder = await LeaseProcess.start(
						{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable },
						db.dir.join("holder"),
					);
					try {
						// The control that the open read the transcript from the cut on.
						expect([manager.isHistoryLoaded(), manager.getLeafId()]).toEqual([false, tailId]);
						const keepsHistory = order === "read first";
						if (keepsHistory) await manager.loadHistory();
						const claimed = await holder.run({ op: "claim", sessionId: parentId, path: parentFile });
						if (!claimed.held) throw new Error("UNKNOWN: the holder did not take the parent's claim");
						const wrote = await holder.run({ op: "write", path: childFile, content: b });
						if (wrote.error) throw new Error(`UNKNOWN: the holder's write failed: ${wrote.error}`);
						// The control that the holder's write landed.
						expect((await db.row(childFile))?.content === b).toBe(true);
						if (order === "holder rewrote, then read") {
							await manager.loadHistory();
							const shown = manager.getEntries();
							// The control that the read put the holder's entries before the cut into what the transcript shows,
							// read while the parent's holder held it.
							expect({
								shownBeforeCut: shown.filter(entry => preCut.has(entry.id)).length,
								holderPrefixShown: JSON.stringify(shown).includes("external prefix plan"),
							}).toEqual({ shownBeforeCut: beforeCut, holderPrefixShown: true });
						}
						manager.appendMessage(userTurn("a distinct continuation"));
						const flushed = await manager.flush().then(
							() => "resolved",
							(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
						);
						await reader.drain();
						const seen = {
							flushed,
							...(await savedAs(db, childFile, manager.getSessionFile()!, b, notices, holder.pid)),
						};
						// SQLite's claim is an OS lock, which names no holder.
						const named = adapter !== "sqlite" && !keepsHistory;
						expect(seen, JSON.stringify({ ...seen, beforeCut })).toEqual({
							flushed: "resolved",
							moved: true,
							notices: ["open-elsewhere"],
							keptOriginalPrefix: keepsHistory,
							holderPrefix: false,
							keptOriginalTail: true,
							holderTail: false,
							continuation: true,
							holderJournal: "untouched",
							notKept: keepsHistory ? 0 : beforeCut,
							namesNotKept: !keepsHistory,
							holderPid: named ? holder.pid : undefined,
							namesHolder: named,
						});
					} finally {
						await holder.run({ op: "release", sessionId: parentId });
						await manager.close().catch(() => undefined);
					}
				},
				150_000,
			);
		}
	}
});

describe("an append while the resume looks up the holder", () => {
	// SQLite's claim is an OS lock, which names no holder to look up.
	for (const { adapter, url } of LEASE_BACKENDS.filter(backend => backend.adapter !== "sqlite")) {
		// `during the lookup`: the append lands while the one lookup of the holder is held. `after the lookup`, the
		// control: the append lands once the claim settled.
		for (const append of ["during the lookup", "after the lookup"] as const) {
			// If this regresses, the move the append makes counts the entries left out before the lookup names the
			// holder, and the notice names nobody.
			it.skipIf(!url)(
				`${adapter}: an append ${append}: the notice names the holder`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: true, lease: STILL });
					const reader = await db.open({ claims: true, lease: STILL });
					const { file: source, id, tailId, b, beforeCut } = await seedCompacted(db, writer);
					const manager = await SessionManager.open(source, undefined, reader, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					await using holder = await LeaseProcess.start(
						{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable },
						db.dir.join("holder"),
					);
					const gate = Promise.withResolvers<void>();
					let claim: Promise<void> | undefined;
					try {
						// The control that the open read from the cut on.
						expect([manager.isHistoryLoaded(), manager.getLeafId()]).toEqual([false, tailId]);
						const claimed = await holder.run({ op: "claim", sessionId: id, path: source });
						if (!claimed.held) throw new Error("UNKNOWN: the holder did not take the session's claim");
						await holder.run({ op: "write", path: source, content: b });
						// The control that the store names the holder: the child process.
						const lookUp = reader.sessionClaimHolder!.bind(reader);
						expect((await lookUp(id))?.pid).toBe(holder.pid);
						const entered = Promise.withResolvers<void>();
						let lookups = 0;
						spyOn(reader, "sessionClaimHolder").mockImplementation(async (sessionId: string) => {
							lookups++;
							if (append === "during the lookup" && sessionId === id) {
								entered.resolve();
								await gate.promise;
							}
							return lookUp(sessionId);
						});
						claim = manager.claimOpenedSession();
						let noticedDuringLookup = false;
						if (append === "during the lookup") {
							const first = await Promise.race([
								entered.promise.then(() => "lookup"),
								claim.then(() => "claim"),
							]);
							// The control that the append lands while the lookup is held.
							expect(first).toBe("lookup");
							manager.appendMessage(userTurn("a distinct continuation"));
							// A bounded wait for a move that must not come while the lookup is held: nothing signals a
							// move that does not happen, and the store's writes take real time.
							await Promise.race([manager.flush().catch(() => undefined), Bun.sleep(500)]);
							noticedDuringLookup = notices.length > 0;
							gate.resolve();
							await claim;
						} else {
							await claim;
							manager.appendMessage(userTurn("a distinct continuation"));
						}
						await manager.flush();
						await reader.drain();
						const seen = {
							lookups,
							noticedDuringLookup,
							...(await savedAs(db, source, manager.getSessionFile()!, b, notices, holder.pid)),
						};
						expect(seen, JSON.stringify({ ...seen, beforeCut })).toEqual({
							lookups: 1,
							noticedDuringLookup: false,
							moved: true,
							notices: ["open-elsewhere"],
							keptOriginalPrefix: false,
							holderPrefix: false,
							keptOriginalTail: true,
							holderTail: false,
							continuation: true,
							holderJournal: "untouched",
							notKept: beforeCut,
							namesNotKept: true,
							holderPid: holder.pid,
							namesHolder: true,
						});
					} finally {
						gate.resolve();
						await claim?.catch(() => undefined);
						await holder.run({ op: "release", sessionId: id });
						await manager.close().catch(() => undefined);
					}
				},
				120_000,
			);
		}
	}
});
