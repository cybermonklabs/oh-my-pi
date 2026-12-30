/**
 * A close that gives up while work of its own still runs keeps the session's claim until that work settles. The
 * work here is the check a write's claim owes a read adopted with no claim held (init-from-cut's recheck), and the
 * close's own publish waiting behind it: both can still write once the close has returned, and a write may land
 * only under a claim this process holds. The close still rejects at its bound with SessionCloseNotDrainedError, and
 * the session says it holds its transcript; once the work settles clean the claim goes, and another process can
 * take it. That other process is a child process (`close-gives-up-keeps-claim-child.ts`), so a SQLite claim, an OS
 * lock this process holds, can refuse it. SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database.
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

	for (const { adapter, url } of LEASE_BACKENDS) {
		// If this regresses, a close that gives up at the claim's check releases the claim while the check, and the
		// write waiting behind it, still run: another process takes the claim, and those writes land under it.
		it.skipIf(!url)(
			`${adapter}: a close that gives up at the claim's check keeps the claim until the check settles`,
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
				try {
					// The next turn's claim starts the check, whose scan the row holds.
					manager.appendMessage(userTurn("pending A turn"));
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
					await until(() => !manager.holdsTranscript(), 15_000, { what: "the check to settle" });
					const secondClose = await settled(manager.close());
					// The control that the claim goes once the check settled: the second process takes it now.
					const takenAfterSettle = await secondProcessClaims(db, file);
					const sibling = notices[0]?.to;
					const saved = sibling ? ((await db.row(sibling))?.content ?? "") : "";
					const seen = {
						...atGiveUp,
						scanned: scan.held(),
						refusedBeforeClose,
						refusedWhileChecking,
						secondClose,
						holdsAfter: manager.holdsTranscript(),
						takenAfterSettle,
						notices: notices.map(notice => notice.reason),
						journal: (await db.row(file))?.content === b ? "untouched" : "changed",
						siblingKeepsA: saved.includes("answer seen by A"),
						siblingKeepsTurn: saved.includes("pending A turn"),
					};
					expect(seen, JSON.stringify(seen)).toEqual({
						refusal: "SessionCloseNotDrainedError",
						wait: expect.stringContaining(SESSION_WAIT.claimRecheck),
						holds: true,
						scanned: true,
						refusedBeforeClose: true,
						refusedWhileChecking: true,
						secondClose: "resolved",
						holdsAfter: false,
						takenAfterSettle: true,
						notices: ["replaced"],
						journal: "untouched",
						siblingKeepsA: true,
						siblingKeepsTurn: true,
					});
				} finally {
					if (!letGone) scan.letGo();
					await settled(manager.close());
				}
			},
			60_000,
		);
	}
});
