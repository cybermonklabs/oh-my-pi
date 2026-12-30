/**
 * A close that gives up while work of its own still runs keeps the session's claim until that work settles. The
 * work here is the check a claim owes a read adopted with no claim held (init-from-cut's recheck), started by a
 * write's claim, with the close's own publish waiting behind it, or by a resume's explicit claim: each can still
 * write once the close has returned, and a write may land only under a claim this process holds. The close still
 * rejects at its bound with SessionCloseNotDrainedError, never resolves, and the session says it holds its transcript; once the work settles clean the claim goes, and another process can
 * take it. That other process is a child process (`close-gives-up-keeps-claim-child.ts`), so a SQLite claim, an OS
 * lock this process holds, can refuse it. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database.
 *
 * An explicit claim's check starts in the step that holds the claim, so a close that begins the step after the claim
 * lands still finds the check to wait for. A check that finds the journal replaced leaves it for a sibling that holds
 * A's entries at once, the one its notice names.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	SESSION_WAIT,
	SessionCloseNotDrainedError,
	SessionManager,
	type SessionPersistenceNotice,
	setSessionCloseDrainBoundMs,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const ID = "a1234567-1234-1234-1234-123456789abc";

/** The close bound of every close in this file: short, so the row's close gives up while the check is held. */
const BOUND_MS = 400;
const CHILD = path.join(import.meta.dir, "close-gives-up-keeps-claim-child.ts");

/** How a promise settled: `resolved`, or the error's name. */
function settled(work: Promise<unknown>): Promise<string> {
	return work.then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.name : String(error)),
	);
}

/**
 * Hold the first read of all of `file`'s stored bytes that `reader` makes (the claim's scan) until `letGo` is
 * called; every other read, and that read once let go, runs unchanged.
 */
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

/** Whether a second process, a child with a store of its own, takes the session's claim; it lets a claim it took go. */
async function secondProcessClaims(db: LeaseDb, file: string): Promise<boolean> {
	const config = { dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, sessionId: ID, file };
	const child = Bun.spawn([process.execPath, CHILD, JSON.stringify(config)], {
		stdout: "pipe",
		stderr: "pipe",
		// The live environment, so a SQLite claim meets this process's session-owner locks.
		env: process.env,
	});
	const [output, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`UNKNOWN: the second process exited ${code}: ${stderr}`);
	const answer = JSON.parse(output) as { pid: number; held: boolean };
	if (answer.pid !== child.pid || answer.pid === process.pid) {
		throw new Error(`UNKNOWN: the claim's answer came from pid ${answer.pid}, not the child ${child.pid}`);
	}
	return answer.held;
}

describe("a close that gives up keeps the claim while its own work still runs", () => {
	let home: TempDir;
	beforeAll(async () => {
		resetSettingsForTest();
		home = TempDir.createSync("@omp-close-gives-up-keeps-claim-");
		await Settings.init({ inMemory: true, cwd: home.path() });
		setSessionCloseDrainBoundMs(BOUND_MS);
	});
	afterAll(() => {
		setSessionCloseDrainBoundMs(undefined);
		home?.removeSync();
		resetSettingsForTest();
	});

	// `write`: the next turn's claim starts the check, and the turn waits for it. `explicit`: a resume's explicit claim
	// (claimOpenedSession) starts it.
	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const start of ["write", "explicit"] as const) {
			// If this regresses, a close that gives up at the claim's check releases the claim while the check, and the
			// write waiting behind it, still run: another process takes the claim, and those writes land under it. For an
			// explicit claim's check, the close returned as if it had settled.
			it.skipIf(!url)(
				start === "write"
					? `${adapter}: a close that gives up at the claim's check keeps the claim until the check settles`
					: `${adapter}: a close that gives up at an explicit claim's check keeps the claim until the check settles`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
					const old = await db.open({ claims: false });
					const peer = await db.open({ claims: true, lease: STILL });
					const reader = await db.open({ claims: true, lease: STILL });
					const a = transcript(ID, "answer seen by A", db.dir.path());
					// B is A's session with m2 for m1, of A's size: the size tells the claim nothing, so it checks.
					const b = transcript(ID, "replacement by B", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
					await old.writeText(file, a);
					await old.drain();
					const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					// The control that the open adopted A.
					expect(manager.getLeafId()).toBe("m1");
					// A peer that claims puts B there, then lets its claim go.
					const peerRelease = await peer.acquireSessionClaim!(ID, file);
					if (!peerRelease) throw new Error("UNKNOWN: the peer did not acquire the claim");
					await peer.writeText(file, b);
					await peer.drain();
					peerRelease();
					await peer.drain();
					const scan = holdFirstWholeRead(reader, file);
					let letGone = false;
					let claim: Promise<void> | undefined;
					try {
						// The claim starts the check, whose scan the row holds.
						if (start === "write") manager.appendMessage(userTurn("pending A turn"));
						else claim = manager.claimOpenedSession();
						await scan.inScan;
						// The control that the second process sees this claim: while the check runs, before any close, the
						// second process is refused.
						const refusedBeforeClose = !(await secondProcessClaims(db, file));
						const refusal = await manager.close().then(
							() => undefined,
							(error: unknown) => error,
						);
						const atGiveUp = {
							refusal: refusal instanceof SessionCloseNotDrainedError ? refusal.name : String(refusal),
							wait: refusal instanceof SessionCloseNotDrainedError ? (refusal.wait ?? "") : "",
							holds: manager.holdsTranscript(),
						};
						// A second process tries to claim the session while the check still runs.
						const refusedWhileChecking = !(await secondProcessClaims(db, file));
						scan.letGo();
						letGone = true;
						const claimed = claim ? await settled(claim) : "resolved";
						await until(() => !manager.holdsTranscript(), 15_000, { what: "the check to settle" });
						const secondClose = await settled(manager.close());
						// The control that the claim goes once the check settled: the second process takes it now.
						const takenAfterSettle = await secondProcessClaims(db, file);
						await settled(reader.drain());
						const sibling = notices[0]?.to;
						const saved = sibling ? ((await db.row(sibling))?.content ?? "") : "";
						const seen = {
							...atGiveUp,
							claimed,
							scanned: scan.held(),
							refusedBeforeClose,
							refusedWhileChecking,
							secondClose,
							holdsAfter: manager.holdsTranscript(),
							takenAfterSettle,
							notices: notices.map(notice => notice.reason),
							journal: (await db.row(file))?.content === b ? "untouched" : "changed",
							siblingKeepsA: saved.includes("answer seen by A"),
							...(start === "write" ? { siblingKeepsTurn: saved.includes("pending A turn") } : {}),
						};
						expect(seen, JSON.stringify(seen)).toEqual({
							refusal: "SessionCloseNotDrainedError",
							wait: expect.stringContaining(SESSION_WAIT.claimRecheck),
							holds: true,
							claimed: "resolved",
							scanned: true,
							refusedBeforeClose: true,
							refusedWhileChecking: true,
							secondClose: "resolved",
							holdsAfter: false,
							takenAfterSettle: true,
							notices: ["replaced"],
							journal: "untouched",
							siblingKeepsA: true,
							...(start === "write" ? { siblingKeepsTurn: true } : {}),
						});
					} finally {
						if (!letGone) scan.letGo();
						if (claim) await settled(claim);
						await settled(manager.close());
					}
				},
				60_000,
			);
		}

		for (const at of ["the step after the claim lands", "once the check runs", "once the check settled"] as const) {
			// If this regresses, a close that begins the step after an explicit claim lands, before the claim's call
			// resumes to start the check, finds no check to wait for: it resolves and lets the claim go, and a second
			// process takes the session while the check still runs.
			it.skipIf(!url)(
				`${adapter}: a close ${at} keeps an explicit claim until its check settles`,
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
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					expect(manager.getLeafId()).toBe("m1");
					const peerRelease = await peer.acquireSessionClaim!(ID, file);
					if (!peerRelease) throw new Error("UNKNOWN: the peer did not acquire the claim");
					await peer.writeText(file, b);
					await peer.drain();
					peerRelease();
					await peer.drain();
					const scan = holdFirstWholeRead(reader, file);
					// The store takes the explicit claim at once; the manager hears it only once `land` resolves.
					const acquire = reader.acquireSessionClaim!.bind(reader);
					const taken = Promise.withResolvers<(() => void) | null>();
					const land = Promise.withResolvers<(() => void) | null>();
					let gated = false;
					spyOn(reader, "acquireSessionClaim").mockImplementation((sessionId, sessionFile, options) => {
						if (gated || !options?.writer) return acquire(sessionId, sessionFile, options);
						gated = true;
						void acquire(sessionId, sessionFile, options).then(taken.resolve, taken.reject);
						return land.promise;
					});
					const order: string[] = [];
					void scan.inScan.then(() => order.push("check"));
					const claim = settled(manager.claimOpenedSession());
					let release: (() => void) | null | undefined;
					let letGone = false;
					try {
						release = await taken.promise;
						if (typeof release !== "function") throw new Error("UNKNOWN: the store did not take the claim");
						// The control that the second process sees the claim the store took.
						const refusedBeforeClose = !(await secondProcessClaims(db, file));
						const closing = Promise.withResolvers<string>();
						const close = () => {
							order.push("close");
							void settled(manager.close()).then(closing.resolve);
						};
						land.resolve(release);
						// The step after the manager hears the claim, before its claim's call resumes.
						if (at === "the step after the claim lands") queueMicrotask(close);
						await scan.inScan;
						if (at === "once the check settled") {
							scan.letGo();
							letGone = true;
							await claim;
						}
						if (at !== "the step after the claim lands") close();
						const first = await closing.promise;
						const holds = manager.holdsTranscript();
						const takenAtClose = await secondProcessClaims(db, file);
						scan.letGo();
						letGone = true;
						const claimed = await claim;
						await until(() => !manager.holdsTranscript(), 15_000, { what: "the check to settle" });
						const secondClose = await settled(manager.close());
						const takenAfterSettle = await secondProcessClaims(db, file);
						const settledFirst = at === "once the check settled";
						const seen = {
							order,
							refusedBeforeClose,
							scanned: scan.held(),
							first,
							holds,
							takenAtClose,
							claimed,
							secondClose,
							takenAfterSettle,
							notices: notices.map(notice => notice.reason),
							journal: (await db.row(file))?.content === b ? "untouched" : "changed",
						};
						expect(seen, JSON.stringify(seen)).toEqual({
							// The control that the close came where the row puts it: before the check's read began, or after.
							order: at === "the step after the claim lands" ? ["close", "check"] : ["check", "close"],
							refusedBeforeClose: true,
							scanned: true,
							first: settledFirst ? "resolved" : "SessionCloseNotDrainedError",
							holds: !settledFirst,
							takenAtClose: settledFirst,
							claimed: "resolved",
							secondClose: "resolved",
							takenAfterSettle: true,
							notices: ["replaced"],
							journal: "untouched",
						});
					} finally {
						land.resolve(release ?? null);
						if (!letGone) scan.letGo();
						await claim;
						await settled(manager.close());
					}
				},
				60_000,
			);
		}

		for (const put of ["B of A's size", "nothing"] as const) {
			// If this regresses, an explicit claim that finds the journal replaced names a sibling in its notice, and the
			// sibling holds none of A, before the close or after it: the close resolves with A saved nowhere.
			it.skipIf(!url)(
				put === "nothing"
					? `${adapter}: an explicit claim on an unchanged journal keeps A there`
					: `${adapter}: an explicit claim that finds the journal replaced saves A in the sibling it names`,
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
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					expect(manager.getLeafId()).toBe("m1");
					const replaced = put !== "nothing";
					if (replaced) {
						const peerRelease = await peer.acquireSessionClaim!(ID, file);
						if (!peerRelease) throw new Error("UNKNOWN: the peer did not acquire the claim");
						await peer.writeText(file, b);
						await peer.drain();
						peerRelease();
						await peer.drain();
					}
					try {
						const claimed = await settled(manager.claimOpenedSession());
						await settled(reader.drain());
						const target = manager.getSessionFile()!;
						const beforeClose = (await db.row(target))?.content ?? "";
						const closed = await settled(manager.close());
						await settled(reader.drain());
						const afterClose = (await db.row(target))?.content ?? "";
						const seen = {
							claimed,
							closed,
							moved: target !== file,
							notices: notices.map(notice => notice.reason),
							noticeNamesSibling: notices[0]?.to === target,
							keepsABeforeClose: beforeClose.includes("answer seen by A"),
							keepsAAfterClose: afterClose.includes("answer seen by A"),
							journal: (await db.row(file))?.content === (replaced ? b : a) ? "untouched" : "changed",
						};
						expect(seen, JSON.stringify(seen)).toEqual({
							claimed: "resolved",
							closed: "resolved",
							moved: replaced,
							notices: replaced ? ["replaced"] : [],
							noticeNamesSibling: replaced,
							keepsABeforeClose: true,
							keepsAAfterClose: true,
							journal: "untouched",
						});
					} finally {
						await settled(manager.close());
					}
				},
				60_000,
			);
		}

		// If this regresses, a close while a resume's explicit claim is still being taken resolves, and the claim lands
		// after it: the closed session holds the claim, and its check runs, until the process exits.
		it.skipIf(!url)(
			`${adapter}: a close while an explicit claim is taken leaves no claim behind`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
				const old = await db.open({ claims: false });
				const reader = await db.open({ claims: true, lease: STILL });
				await old.writeText(file, transcript(ID, "answer seen by A", db.dir.path()));
				await old.drain();
				// The control that the second process sees the claim: refused while a manager holds it, taken once closed.
				const first = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
				await first.claimOpenedSession();
				const refusedWhileHeld = !(await secondProcessClaims(db, file));
				await first.close();
				const takenAfterClose = await secondProcessClaims(db, file);
				const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
				// Hold the explicit claim's acquire of the store until the close has run.
				const entered = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const acquire = reader.acquireSessionClaim!.bind(reader);
				let gated = false;
				spyOn(reader, "acquireSessionClaim").mockImplementation(async (sessionId, sessionFile, options) => {
					if (!gated && options?.writer) {
						gated = true;
						entered.resolve();
						await gate.promise;
					}
					return acquire(sessionId, sessionFile, options);
				});
				let opened = true;
				try {
					const claim = manager.claimOpenedSession();
					await entered.promise;
					const closed = await settled(manager.close());
					gate.resolve();
					const claimed = await settled(claim);
					const takenAfterRace = await secondProcessClaims(db, file);
					opened = false;
					const seen = {
						refusedWhileHeld,
						takenAfterClose,
						gated,
						closed,
						claimed,
						holds: manager.holdsTranscript(),
						takenAfterRace,
					};
					expect(seen, JSON.stringify(seen)).toEqual({
						refusedWhileHeld: true,
						takenAfterClose: true,
						gated: true,
						closed: "resolved",
						claimed: "resolved",
						holds: false,
						takenAfterRace: true,
					});
				} finally {
					gate.resolve();
					if (opened) await settled(manager.close());
				}
			},
			60_000,
		);
	}
});
