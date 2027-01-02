/**
 * A session on a SQL store that claims loads its journal; then another store (one that claims nothing) edits an entry
 * both hold in place (same id, another length) and sets the title on the row. The session's next whole write
 * (`rewriteEntries`) is refused by the size and reads the journal back. That read does not prove that the row is the
 * bytes the session's pin held, then only entries the session did not hold (an entry changed in place), so the row
 * stays as the other store left it, its edit and its title, and the session goes on in a sibling. The read back still
 * takes the title the other store set, unless the session set its own title since: then a title the user set wins
 * over a generated one, and between two titles of the same kind the later one stands. The session holds the title
 * that wins, and the sibling stores it with the session's own entries. SQLite, PostgreSQL and MySQL
 * (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`).
 *
 * - control: no other store writes; the session's whole write lands in place, the seeded title stays.
 * - TB1: the session did not change its title since the load; the other store's user title wins.
 * - TB2: the session set a generated title after the other store's change, before its write; the other store's user
 *   title (an older one) wins.
 * - TB3: the session set a user title after the other store's change, before its write; the other store's later
 *   generated title does not replace it.
 * - TB4: both titles are generated; the session's is later than the other store's, so the session's stands.
 * - TB5: the journal had no title when the session loaded it (an older writer's, with no title slot); the first
 *   title, which the other store sets, wins.
 * - TB6: `moveTo` renames the journal; the other store then edits the journal at its new path and sets its title,
 *   before the move's whole write there. The row at the new path stays as the other store left it, and the session
 *   goes on in a sibling with the other store's title: the rename carried the title base to the new path.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionTitleSource } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-readback-title-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

const FIRST = "the first request";
const PEER_EDIT = "the first request, edited in place by another store";
const SEEDED_TITLE = "the seeded title";
const PEER_TITLE = "a title another store set on the row";
const OWN_TITLE = "a title the session set after the other store's change";
/** Before any title the session sets while the row runs. */
const PEER_EARLIER = "2026-12-31T00:00:09.000Z";
/** After any title the session sets while the row runs. */
const PEER_LATER = "2099-01-01T00:00:00.000Z";

interface Arm {
	row: string;
	name: string;
	/** The seeded title's source, or `untitled`: a journal an older writer wrote, with no title slot. */
	seedSource: SessionTitleSource | "untitled";
	/** The other store's title, or none for the control. */
	peer?: { source: SessionTitleSource; updatedAt: string };
	/** The title the session sets after the other store's change, before its whole write. */
	own?: SessionTitleSource;
	expected: "the seeded" | "the other store's" | "the session's";
}

const ARMS: Arm[] = [
	{ row: "TBctl", name: "no other write, the seeded title stays", seedSource: "user", expected: "the seeded" },
	{
		row: "TB1",
		name: "the session kept its title, the other store's user title stays",
		seedSource: "user",
		peer: { source: "user", updatedAt: PEER_EARLIER },
		expected: "the other store's",
	},
	{
		row: "TB2",
		name: "the other store's older user title wins over the session's generated one",
		seedSource: "auto",
		peer: { source: "user", updatedAt: PEER_EARLIER },
		own: "auto",
		expected: "the other store's",
	},
	{
		row: "TB3",
		name: "the session's user title wins over the other store's later generated one",
		seedSource: "auto",
		peer: { source: "auto", updatedAt: PEER_LATER },
		own: "user",
		expected: "the session's",
	},
	{
		row: "TB4",
		name: "two generated titles, the session's later one stands",
		seedSource: "auto",
		peer: { source: "auto", updatedAt: PEER_EARLIER },
		own: "auto",
		expected: "the session's",
	},
	{
		row: "TB5",
		name: "the journal had no title, the first title another store sets stays",
		seedSource: "untitled",
		peer: { source: "auto", updatedAt: PEER_EARLIER },
		expected: "the other store's",
	},
];

function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

/** How often the session's turns are in `content`: the first one as loaded and as the other store edited it, the last. */
function turns(content: string): { first: number; edited: number; last: number } {
	const count = (text: string) => content.split(JSON.stringify(text)).length - 1;
	return { first: count(FIRST), edited: count(PEER_EDIT), last: count("the last request") };
}

function whose(title: string | null | undefined): string | null | undefined {
	if (title === PEER_TITLE) return "the other store's";
	if (title === SEEDED_TITLE) return "the seeded";
	if (title === OWN_TITLE) return "the session's";
	return title;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a read back takes the title another store set (${adapter})`, () => {
		for (const arm of ARMS) {
			it(`${arm.row} ${adapter}: ${arm.name}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const sessionDir = db.dir.join("sessions", "project");
				let file: string;
				if (arm.seedSource === "untitled") {
					file = path.join(sessionDir, "untitled.jsonl");
					await writer.writeText(file, transcript(Bun.randomUUIDv7(), FIRST, cwd));
					await writer.drain();
					expect((await db.row(file))?.title ?? null).toBeNull();
				} else {
					const seed = SessionManager.create(cwd, sessionDir, writer, { suppressBreadcrumb: true });
					await seed.ensureOnDisk();
					seed.appendMessage(userTurn(FIRST));
					await seed.setSessionName(SEEDED_TITLE, arm.seedSource);
					seed.appendMessage(userTurn("the last request"));
					file = seed.getSessionFile()!;
					await seed.close();
				}
				await writer.drain();

				const store = await db.open({ claims: true });
				const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
				try {
					await manager.claimOpenedSession();
					// The row as the other store left it.
					let peerLeft: string | undefined;
					if (arm.peer) {
						const loaded = (await db.row(file))!.content;
						expect(loaded.split(FIRST).length - 1).toBe(1);
						await writer.refresh({ paths: [file] });
						await writer.writeText(file, loaded.replace(FIRST, PEER_EDIT));
						await writer.drain();
						await writer.updateSessionTitle(file, { title: PEER_TITLE, ...arm.peer });
						await writer.drain();
						const changed = (await db.row(file))!;
						if (!changed.content.includes(PEER_EDIT) || changed.title !== PEER_TITLE) {
							throw new Error(
								"UNKNOWN: the other store's edit and title did not both land before the session wrote",
							);
						}
						peerLeft = changed.content;
					}
					let own = "not set";
					if (arm.own) own = String(await manager.setSessionName(OWN_TITLE, arm.own));
					const rewrite = await outcome(manager.rewriteEntries());
					const flush = await outcome(manager.flush());
					const at = manager.getSessionFile();
					const stored = (await db.row(file))!;
					const sibling = at && at !== file ? await db.row(at) : undefined;
					const result = {
						own,
						rewrite,
						flush,
						moved: at !== file,
						journal:
							peerLeft === undefined
								? "no other write"
								: stored.content === peerLeft
									? "as the other store left it"
									: "changed",
						journalTitle: whose(stored.title),
						sessionTitle: whose(manager.getSessionName()),
						siblingTitle: sibling ? whose(sibling.title) : "no sibling",
						siblingTurns: sibling ? turns(sibling.content) : "no sibling",
					};
					console.log("TITLE", JSON.stringify({ adapter, row: arm.row, result }));
					expect(result).toEqual({
						own: arm.own ? "true" : "not set",
						rewrite: "ok",
						flush: "ok",
						moved: arm.peer !== undefined,
						journal: arm.peer ? "as the other store left it" : "no other write",
						journalTitle: arm.peer ? "the other store's" : "the seeded",
						sessionTitle: arm.expected,
						siblingTitle: arm.peer ? arm.expected : "no sibling",
						siblingTurns: arm.peer
							? { first: 1, edited: 0, last: arm.seedSource === "untitled" ? 0 : 1 }
							: "no sibling",
					});
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(
		`a move's whole write leaves the row another store changed at the new path (${adapter})`,
		() => {
			it(`TB6 ${adapter}: the other store's title at the new path stays`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const sessionDir = db.dir.join("sessions", "project");
				const seed = SessionManager.create(cwd, sessionDir, writer, { suppressBreadcrumb: true });
				await seed.ensureOnDisk();
				seed.appendMessage(userTurn(FIRST));
				await seed.setSessionName(SEEDED_TITLE, "user");
				seed.appendMessage(userTurn("the last request"));
				const file = seed.getSessionFile()!;
				await seed.close();
				await writer.drain();

				const store = await db.open({ claims: true });
				const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
				try {
					await manager.claimOpenedSession();
					// After the rename lands, and before the move's whole write, the other store changes the journal there.
					let renamedTo: string | undefined;
					let peerLeft: string | undefined;
					for (const name of ["rename", "renameNoReplace"] as const) {
						const real = store[name].bind(store);
						Object.defineProperty(store, name, {
							configurable: true,
							value: async (from: string, to: string, options?: Parameters<typeof real>[2]) => {
								await real(from, to, options);
								if (from !== file || renamedTo) return;
								renamedTo = to;
								const moved = (await db.row(renamedTo))!.content;
								expect(moved.split(FIRST).length - 1).toBe(1);
								await writer.refresh({ paths: [renamedTo] });
								await writer.writeText(renamedTo, moved.replace(FIRST, PEER_EDIT));
								await writer.drain();
								await writer.updateSessionTitle(renamedTo, {
									title: PEER_TITLE,
									source: "user",
									updatedAt: PEER_EARLIER,
								});
								await writer.drain();
								peerLeft = (await db.row(renamedTo))!.content;
							},
						});
					}
					const newCwd = db.dir.join("moved");
					fs.mkdirSync(newCwd, { recursive: true });
					const move = await outcome(manager.moveTo(newCwd, db.dir.join("sessions", "moved")));
					const flush = await outcome(manager.flush());
					const now = manager.getSessionFile();
					if (!renamedTo)
						throw new Error("UNKNOWN: the move renamed no journal, so the other store changed nothing");
					const stored = (await db.row(renamedTo))!;
					const sibling = now && now !== renamedTo ? await db.row(now) : undefined;
					const result = {
						move,
						flush,
						atRenamed: now === renamedTo,
						journal: stored.content === peerLeft ? "as the other store left it" : "changed",
						journalTitle: whose(stored.title),
						sessionTitle: whose(manager.getSessionName()),
						siblingTitle: sibling ? whose(sibling.title) : "no sibling",
						siblingTurns: sibling ? turns(sibling.content) : "no sibling",
					};
					console.log("TITLE", JSON.stringify({ adapter, row: "TB6", result }));
					expect(result).toEqual({
						move: "ok",
						flush: "ok",
						atRenamed: false,
						journal: "as the other store left it",
						journalTitle: "the other store's",
						sessionTitle: "the other store's",
						siblingTitle: "the other store's",
						siblingTurns: { first: 1, edited: 0, last: 1 },
					});
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		},
	);
}
