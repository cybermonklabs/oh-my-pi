/**
 * Rows of the pin-proof member, stacked on unit M (the SQL revision check on every write): a pin advances only to a
 * revision whose bytes and title the manager holds in memory; a whole write over a row it cannot prove goes to a
 * sibling. Each row runs on SQLite, PostgreSQL and MySQL (MariaDB in its own run), for a clone (`cloneCurrentSession`)
 * and for the session's own manager, with a control in which the other store only grows the row.
 *
 * The sequence: a manager loads a journal of one turn. Another store grows the row by one valid turn and, in PP1,
 * drops the SQL-only title the row had; in PP1c, replaces that user title with an automatic one, which the manager
 * does not take over its own (so the read holds a title the manager does not hold); in PP2, also changes the seed turn in place (same id and parent); in PP2r, as
 * PP2 and then writes the same bytes again after the manager's append; in PP3, also adds a workspace directory to the
 * header; in PP4, also writes a record no reader parses before its turn. The manager appends a turn (its append meets
 * the larger row, reads it back and appends), then makes a whole write (`rewriteEntries`).
 * Unit M: the read back pins the whole row, so the whole write passes the revision check in place and puts back the
 * title the other store removed, the turn text or header it changed, or drops the record it wrote. Here: the whole
 * write goes to a sibling, and the row keeps what the other store wrote and the manager's appended turn. Control: the
 * whole write lands in place.
 *
 * PPg and PPe run on a store that claims none, which checks no append's size: there the manager's append after
 * another store's write is refused by its pin at a larger size. PPg: the other store only appended a turn; the read
 * back proves the row is the bytes and title the pin held, then that turn, so the append and a later whole write land
 * in place, each turn once (unit M leaves for a sibling). PPe: the other store rewrote a turn at the same length,
 * then appended; the read back proves nothing, so the session goes to a sibling before it takes any entry it read,
 * and the journal stays byte for byte as the other store left it.
 *
 * PPr: a manager captures its state, appends a turn, restores the captured state (which lacks the turn), then makes a
 * whole write. Unit M keeps the pin of its own append, so the whole write matches it and erases the turn from the row.
 * Here the captured pin comes back with the captured entries: the whole write is refused, the read back takes the
 * turn in, and the row keeps it once. PPctlr: no append after the capture; the whole write lands in place.
 *
 * Each row below has a control named "<row> control", and each fails on the member's first round (f393ce21), where
 * its control passes.
 * PP5: a clone reads back a row another store grew and changed (the seed turn edited), appends, then holds its
 * transcript after a whole write and a close the store, which is down, refuses. Another session's write wakes the
 * hold. Before: the held publication compared the row's revision with the clone's pin, which holds the revision but
 * not the row's contents, and went in place: the edit was undone. Here: it goes to a sibling, and the row stays as the
 * other store and the clone's append left it. Control: the other store only grew the row; the publication lands.
 * PP6: another store removes the seed turn and writes a larger root turn; PP6u: the same, and the manager holds a turn
 * it appended that never reached the store. Before: the read back checked only the entries it found, so the whole
 * write put the seed turn back. Here: a turn the row held at the manager's pin that the row lacks proves nothing, the
 * row stays as the other store left it, and the whole write goes to a sibling. Control: the other store keeps the seed
 * turn (its keys in another order, so the bytes differ) and grows the row; in PP6u the row lacks only the unsent turn.
 * PP7: another store writes a title into the header and grows the row; the store keeps no title beside the bytes.
 * Before: the whole write dropped that title. Here: it goes to a sibling. Control: the header holds the manager's
 * title fields (none), its keys in another order.
 * PP8 (a store that claims none) and PP8k (a store that claims): another store appends two records of one id with
 * other content. Before: the read back took the first and the whole write dropped the second. Here: it goes to a
 * sibling. Control: the second record is a copy of the first, which the whole write stores once (a disclosed limit).
 * PP9: the manager loads a journal with a record no reader parses, and another store appends a turn. Before: the read
 * back proved the loaded bytes, and the whole write dropped the record. Here: the load's pin proves nothing a whole
 * write may replace, and the whole write goes to a sibling. Control: the load dropped no record.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { answerOf, faulted, line, seed as seedSession, session } from "./sql-chain9-fixture";
import { MemoryBackend } from "../helpers/memory-session-backend";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-pin-proof-");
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
const OLD_TITLE = "the prior SQL-only title";
const PEER_EDIT = "the peer's different seed text";
const PEER_TURN = "the peer added this much longer turn";
const MINE = "mine: the manager appended over the read-back revision";
/** {@link SEED_TURN} rewritten at the same byte length. */
const SAME_LENGTH_EDIT = "the SEED turn";
/** The turn another store appends in PPg and PPe, after the seed turn, which the manager does not hold. */
const PEER_LINE = `${JSON.stringify({
	type: "message",
	id: "z2",
	parentId: "m1",
	timestamp: "2026-11-17T00:00:01.000Z",
	message: { role: "user", content: PEER_TURN, timestamp: 2 },
})}\n`;

/** A session of one turn at `<sessions>/project/active.jsonl`, written through `writer`. */
async function seed(db: LeaseDb, writer: SqlSessionStorage, cwd: string, titled: boolean) {
	const file = path.join(db.dir.join("sessions", "project"), "active.jsonl");
	await writer.writeText(file, transcript(Bun.randomUUIDv7(), SEED_TURN, cwd));
	await writer.drain();
	if (titled) await setOldTitle(writer, file);
	return file;
}

/** The SQL-only title of PP1, the same metadata each time: a peer's control write puts back exactly what it had. */
const OLD_TITLE_AT = "2026-12-01T00:00:00.000Z";
async function setOldTitle(writer: SqlSessionStorage, file: string) {
	await writer.updateSessionTitle(file, { title: OLD_TITLE, source: "user", updatedAt: OLD_TITLE_AT });
	await writer.drain();
}

/**
 * The SQL-only title another store sets in PP1c, in place of {@link OLD_TITLE}: an automatic one, which the manager
 * does not take over its user title (#takeStoredTitle), so after the read back the row's title is not the manager's.
 */
const PEER_TITLE = "the peer's automatic SQL-only title";
async function setPeerTitle(writer: SqlSessionStorage, file: string) {
	await writer.updateSessionTitle(file, { title: PEER_TITLE, source: "auto", updatedAt: "2026-12-02T00:00:00.000Z" });
	await writer.drain();
}

/** The workspace directory another store adds to the session's header in PP3. */
const PEER_DIRECTORY = "/peer/added/this/workspace/directory";
/** A record another store wrote that no reader parses, which PP4 puts before its turn. */
const PEER_MALFORMED = '{"type":"message","id":"z1","the peer wrote this record cut off';

const ROWS = [
	{ row: "PP1", change: "title removal" },
	{ row: "PP1c", change: "title change" },
	{ row: "PP2", change: "body edit" },
	{ row: "PP2r", change: "body edit, then the same bytes again" },
	{ row: "PP3", change: "header edit" },
	{ row: "PP4", change: "record no reader parses" },
] as const;

/** `content` as another store leaves it in `row` before it appends its turn. */
function peerBody(row: (typeof ROWS)[number]["row"], content: string): string {
	if (row === "PP2" || row === "PP2r") return content.replace(SEED_TURN, PEER_EDIT);
	if (row === "PP4") return `${content}${PEER_MALFORMED}\n`;
	if (row !== "PP3") return content;
	const [header, ...rest] = content.split("\n");
	return [JSON.stringify({ ...JSON.parse(header!), additionalDirectories: [PEER_DIRECTORY] }), ...rest].join("\n");
}

/** What of another store's change in `row` a text holds. */
function peerMark(row: (typeof ROWS)[number]["row"]): string {
	return row === "PP3" ? PEER_DIRECTORY : row === "PP4" ? PEER_MALFORMED : PEER_EDIT;
}
const WHO = ["clone", "host"] as const;

/**
 * The manager's first-publish read back (session-manager.ts #recoverOwnFirstPublish, the branch for a store that takes
 * no receipts) sets no pin: a pin there needs a store that compares tags (pinRevision), and a store that compares tags
 * takes receipts, so its first publish settles by id, and the pin a create installs (a whole write into an absent row
 * pins the revision it left, with its payload's digest) guards the next write after a first publish whose answer was
 * lost. If this regresses, a backend that compares tags but takes no receipts opens, and that read back goes by size
 * alone.
 */
describe("a backend that compares tags takes receipts", () => {
	class TagsWithoutReceipts extends MemoryBackend {
		readonly comparesTags = true;
		readStoredRevision(): Promise<"absent"> {
			return Promise.resolve("absent");
		}
	}
	it("refuses a backend that compares tags and takes no receipts; a backend that compares none opens", () => {
		const refusal = (() => {
			try {
				new IndexedSessionStorage(new TagsWithoutReceipts());
				return undefined;
			} catch (error) {
				return (error as Error).message;
			}
		})();
		const plain = new IndexedSessionStorage(new MemoryBackend());
		expect({
			refusal,
			plainComparesTags: plain.comparesTags === true,
			plainTakesReceipts: plain.takesReceipts === true,
		}).toEqual({
			refusal: "A session storage backend that compares tags must take receipts",
			plainComparesTags: false,
			plainTakesReceipts: false,
		});
	});
});

for (const { adapter, url } of LEASE_BACKENDS) {
	for (const { row, change } of ROWS) {
		describe.skipIf(!url)(`${row} a whole write after a peer's ${change} that grew the row (${adapter})`, () => {
			for (const who of WHO) {
				for (const control of [false, true]) {
					const name = control ? `${row.replace("PP", "PPctl")}-${who}` : `${row}-${who}`;
					it(`${name} ${adapter}: ${control ? "the peer only grows the row, the whole write lands in place" : "the peer's change stays, the whole write goes to a sibling"}`, async () => {
						await using db = await openLeaseDb(adapter, url!);
						const writer = await db.open({ claims: false });
						const cwd = db.dir.join("project");
						fs.mkdirSync(cwd, { recursive: true });
						const titled = row === "PP1" || row === "PP1c";
						const file = await seed(db, writer, cwd, titled);
						const store = await db.open({ claims: true });
						const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
						await host.claimOpenedSession();
						const manager = who === "clone" ? host.cloneCurrentSession() : host;
						try {
							const before = (await db.row(file))!;
							const lines = before.content.trim().split("\n");
							const peerEntry = JSON.parse(lines.at(-1)!) as {
								id: string;
								parentId: string;
								message: { content: string };
							};
							peerEntry.id = "z2";
							peerEntry.parentId = "m1";
							peerEntry.message.content = PEER_TURN;
							const edits = !control && !titled;
							const body = edits ? peerBody(row, before.content) : before.content;
							const grown = `${body}${JSON.stringify(peerEntry)}\n`;
							await writer.refresh({ paths: [file] });
							await writer.writeText(file, grown);
							await writer.drain();
							// A whole write drops the SQL title: in the titled rows' controls the peer puts the same one back;
							// in PP1c the peer sets another one.
							if (titled && control) await setOldTitle(writer, file);
							if (row === "PP1c" && !control) await setPeerTitle(writer, file);
							const peerRow = (await db.row(file))!;
							if (row === "PP1" && !control && peerRow.title) {
								throw new Error("UNKNOWN: the peer's whole write kept the SQL title");
							}
							if (row === "PP1c" && !control && !peerRow.title?.includes(PEER_TITLE)) {
								throw new Error("UNKNOWN: the peer's title is not on the row");
							}
							manager.appendMessage(userTurn(MINE));
							const flush = await outcome(manager.flush());
							const appended = (await db.row(file))!;
							// A clone only appends: it reads the grown row back and appends to it. The session's own manager
							// may make a whole write in its recovery instead, which is then the write this row checks.
							const appendedInPlace = appended.content.startsWith(grown) && appended.content.includes(MINE);
							if (who === "clone" && !appendedInPlace) {
								throw new Error("UNKNOWN: the clone did not read back and append to the grown row");
							}
							if (row === "PP2r" && !control && appendedInPlace) {
								const revision = await writer.readStoredRevision!(file);
								await writer.refresh({ paths: [file] });
								await writer.writeText(file, appended.content);
								await writer.drain();
								const again = await writer.readStoredRevision!(file);
								if (JSON.stringify(again) === JSON.stringify(revision)) {
									throw new Error("UNKNOWN: the same bytes again kept the revision");
								}
							}
							const rewrite = await outcome(manager.rewriteEntries());
							const after = (await db.row(file))!;
							const at = manager.getSessionFile();
							const sibling = at && at !== file ? await db.row(at) : undefined;
							const result = {
								flush,
								rewrite,
								samePath: at === file,
								title: after.title || null,
								peerTurn: after.content.includes(PEER_TURN),
								peerEdit: after.content.includes(peerMark(row)),
								mine: after.content.split(MINE).length - 1 + (sibling?.content.split(MINE).length ?? 1) - 1,
							};
							console.log(row, JSON.stringify({ adapter, who, control, result }));
							expect(result).toEqual({
								flush: "ok",
								rewrite: "ok",
								samePath: control,
								title: titled && control ? OLD_TITLE : row === "PP1c" ? PEER_TITLE : null,
								peerTurn: true,
								peerEdit: edits,
								mine: control ? 1 : who === "clone" ? 2 : 1,
							});
						} finally {
							if (manager !== host) await manager.close().catch(() => undefined);
							await host.close().catch(() => undefined);
						}
					}, 120_000);
				}
			}
		});
	}
}

function count(text: string, what: string): number {
	return text.split(what).length - 1;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(
		`a session's append after another store's write that grew its row, on a store that claims none (${adapter})`,
		() => {
			for (const row of ["PPg", "PPe"] as const) {
				const grows = row === "PPg";
				it(`${row} ${adapter}: ${grows ? "the peer only appended: the append and a whole write land in place, each turn once" : "the peer rewrote a turn at the same length and appended: the session goes to a sibling, the journal stays as the peer left it"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const peer = await db.open({ claims: false });
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const file = await seed(db, peer, cwd, false);
					const store = await db.open({ claims: false });
					const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					try {
						const before = (await db.row(file))!;
						await peer.refresh({ paths: [file] });
						if (grows) {
							await peer.openWriter(file).append(PEER_LINE);
							await peer.drain(file);
						} else {
							const edited = before.content.replace(SEED_TURN, SAME_LENGTH_EDIT);
							if (Buffer.byteLength(edited) !== Buffer.byteLength(before.content) || edited === before.content) {
								throw new Error("UNKNOWN: the peer's edit is not a change at the same length");
							}
							await peer.writeText(file, `${edited}${PEER_LINE}`);
							await peer.drain();
						}
						const peerRow = (await db.row(file))!;
						if (!peerRow.content.endsWith(PEER_LINE)) throw new Error("UNKNOWN: the peer's turn did not land");
						manager.appendMessage(userTurn(MINE));
						const flush = await outcome(manager.flush());
						const rewrite = await outcome(manager.rewriteEntries());
						const journal = (await db.row(file))!.content;
						const at = manager.getSessionFile();
						const sibling = at && at !== file ? ((await db.row(at))?.content ?? "") : "";
						const result = {
							flush,
							rewrite,
							samePath: at === file,
							journalAsPeerLeft: journal === peerRow.content,
							seed: count(journal, SEED_TURN) + count(sibling, SEED_TURN),
							peerEdit: count(journal, SAME_LENGTH_EDIT),
							peerTurn: count(journal, PEER_TURN) + count(sibling, PEER_TURN),
							mineInJournal: count(journal, MINE),
							mineInSibling: count(sibling, MINE),
						};
						console.log(row, JSON.stringify({ adapter, result }));
						expect(result).toEqual({
							flush: "ok",
							rewrite: "ok",
							samePath: grows,
							journalAsPeerLeft: !grows,
							seed: 1,
							peerEdit: grows ? 0 : 1,
							peerTurn: 1,
							mineInJournal: grows ? 1 : 0,
							mineInSibling: grows ? 0 : 1,
						});
					} finally {
						await manager.close().catch(() => undefined);
					}
				}, 120_000);
			}
		},
	);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(
		`a whole write after a restore to a state from before the session's own append (${adapter})`,
		() => {
			for (const appended of [true, false]) {
				it(`${appended ? "PPr" : "PPctlr"} ${adapter}: ${appended ? "the turn the restore dropped stays in the row, once" : "no write after the capture: the whole write lands in place"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: false });
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const file = await seed(db, writer, cwd, false);
					const store = await db.open({ claims: true });
					const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					await manager.claimOpenedSession();
					try {
						const snapshot = manager.captureState();
						if (appended) {
							manager.appendMessage(userTurn(MINE));
							await manager.flush();
							if (count((await db.row(file))!.content, MINE) !== 1)
								throw new Error("UNKNOWN: the append did not land");
						}
						manager.restoreState(snapshot);
						const rewrite = await outcome(manager.rewriteEntries());
						const at = manager.getSessionFile();
						const journal = (await db.row(file))!.content;
						const sibling = at && at !== file ? ((await db.row(at))?.content ?? "") : "";
						const result = {
							rewrite,
							samePath: at === file,
							journalMine: count(journal, MINE),
							siblingMine: count(sibling, MINE),
							seed: count(journal, SEED_TURN) + count(sibling, SEED_TURN),
						};
						console.log("PPr", JSON.stringify({ adapter, appended, result }));
						expect(result).toEqual({
							rewrite: "ok",
							samePath: true,
							journalMine: appended ? 1 : 0,
							siblingMine: 0,
							seed: 1,
						});
					} finally {
						await manager.close().catch(() => undefined);
					}
				}, 120_000);
			}
		},
	);
}

/** A client whose every call fails while `faults.down`, as a pooler that is down refuses it. */
function downableClient(client: SqlSessionStorageClient, faults: { down: boolean }): SqlSessionStorageClient {
	const refuse = (): void => {
		if (!faults.down) return;
		throw Object.assign(new Error("Failed to connect"), {
			name: "PostgresError",
			code: "ERR_POSTGRES_CONNECTION_REFUSED",
		});
	};
	const guarded = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			refuse();
			return executor.unsafe(query, values);
		},
	});
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		unsafe: guarded(client).unsafe,
		async transaction(callback) {
			refuse();
			await client.transaction(transaction => callback(guarded(transaction)));
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...(reserve
			? {
					async reserve() {
						refuse();
						const connection = await reserve();
						return {
							unsafe: guarded(connection).unsafe,
							release: () => connection.release(),
							close: () => connection.close(),
						};
					},
				}
			: {}),
	};
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Another session's write through `store`, which lands and sends the transcripts the store's refused closes hold. */
async function parentWrite(db: LeaseDb, cwd: string, store: SqlSessionStorage): Promise<string> {
	const parent = SessionManager.create(cwd, db.dir.join("sessions", "parent"), store, { suppressBreadcrumb: true });
	parent.appendMessage(reply("the parent's write lands"));
	const parentClose = await outcome(parent.close());
	await store.drain().catch(() => undefined);
	return parentClose;
}

/** The turn a clone appends while the store is down, which its refused close holds (PP5). */
const HELD_TURN = "the held turn, appended while the store was down";

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`PP5 the held publication of a clone that read back a grown row (${adapter})`, () => {
		for (const control of [false, true]) {
			it(`PP5${control ? " control" : ""} ${adapter}: ${control ? "the peer only grew the row: the held transcript is published in place" : "the peer also changed the seed turn: the row stays as the peer and the clone's append left it, and the held transcript goes to a sibling"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const file = await seed(db, writer, cwd, false);
				const faults = { down: false };
				const store = await db.open({ claims: true, wrap: client => downableClient(client, faults) });
				const host = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				await host.claimOpenedSession();
				const child = host.cloneCurrentSession();
				try {
					const before = (await db.row(file))!.content;
					const peer = `${control ? before : before.replace(SEED_TURN, PEER_EDIT)}${PEER_LINE}`;
					await writer.refresh({ paths: [file] });
					await writer.writeText(file, peer);
					await writer.drain();
					// The clone's append meets the larger row, reads it back and appends: its pin then names the row.
					child.appendMessage(userTurn(MINE));
					const flush = await outcome(child.flush());
					const appended = (await db.row(file))!.content;
					if (flush !== "ok" || !appended.startsWith(peer) || count(appended, MINE) !== 1) {
						throw new Error(`UNKNOWN: the clone did not read back and append to the grown row (flush: ${flush})`);
					}
					// While the store is down: a turn, a whole write and the close, which the store refuses into a hold.
					faults.down = true;
					child.appendMessage(userTurn(HELD_TURN));
					await store.drain().catch(() => undefined);
					await outcome(child.rewriteEntries());
					child.seal({});
					const close = await outcome(child.close());
					faults.down = false;
					if (!child.holdsTranscript() || close === "ok") {
						throw new Error(`UNKNOWN: the close was not refused into a hold (close: ${close})`);
					}
					if ((await db.row(file))!.content !== appended) {
						throw new Error("UNKNOWN: a write landed while the store was down");
					}
					// Another session's write wakes the hold, which publishes the held transcript.
					const parent = await parentWrite(db, cwd, store);
					const at = child.getSessionFile()!;
					const journal = (await db.row(file))!.content;
					const sibling = at !== file ? ((await db.row(at))?.content ?? "") : "";
					const result = {
						parent,
						holds: child.holdsTranscript(),
						samePath: at === file,
						journalAsLeft: journal === appended,
						peerEdit: count(journal, PEER_EDIT),
						seed: count(journal, SEED_TURN),
						peerTurn: count(journal, PEER_TURN),
						mine: count(journal, MINE) + count(sibling, MINE),
						held: count(journal, HELD_TURN) + count(sibling, HELD_TURN),
					};
					console.log("PP5", JSON.stringify({ adapter, control, result }));
					expect(result).toEqual({
						parent: "ok",
						holds: false,
						samePath: control,
						journalAsLeft: !control,
						peerEdit: control ? 0 : 1,
						seed: control ? 1 : 0,
						peerTurn: 1,
						// The clone's append is in the row, and in the sibling's whole transcript too.
						mine: control ? 1 : 2,
						held: 1,
					});
				} finally {
					faults.down = false;
					await child.close().catch(() => undefined);
					await host.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});
}

/** `line`, a JSON record, with its keys in reverse order: the same record in other bytes. */
function reordered(line: string): string {
	return JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line) as object).reverse()));
}

/** The turn another store puts in place of the seed turn in PP6 and PP6u: a root, longer than the seed turn. */
const ROOT_TURN = "the peer's root turn, put where the first turn was, and longer";
const ROOT_LINE = `${JSON.stringify({
	type: "message",
	id: "z2",
	parentId: null,
	timestamp: "2026-11-17T00:00:01.000Z",
	message: { role: "user", content: ROOT_TURN, timestamp: 2 },
})}\n`;
/** The title another store writes into the session's header in PP7, with no SQL title beside the bytes. */
const HEADER_TITLE = "a title the peer wrote into the header";

const WHOLE_ROWS = [
	{ row: "PP6", change: "removed the seed turn" },
	{ row: "PP6u", change: "removed the seed turn, and the manager holds an unsent turn" },
	{ row: "PP7", change: "wrote a title into the header" },
] as const;

/**
 * The row another store writes whole in `row` over `content`, the seed journal: larger than it, so the manager's next
 * whole write is refused at another size and reads the row back. In the control the other store keeps everything the
 * manager holds, in other bytes (the seed turn's keys, or in PP7 the header's, in another order), so only a proof of
 * what the manager holds (`keeps()`), not of growth, can let the whole write land in place.
 */
function wholePeerBody(row: (typeof WHOLE_ROWS)[number]["row"], control: boolean, content: string): string {
	const [header, turn] = content.trimEnd().split("\n") as [string, string];
	if (row === "PP7") {
		const titled = JSON.stringify({ ...JSON.parse(header), title: HEADER_TITLE, titleSource: "user" });
		return `${control ? reordered(header) : titled}\n${turn}\n${PEER_LINE}`;
	}
	return control ? `${header}\n${reordered(turn)}\n${PEER_LINE}` : `${header}\n${ROOT_LINE}`;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	for (const { row, change } of WHOLE_ROWS) {
		describe.skipIf(!url)(`${row} a whole write after another store ${change} (${adapter})`, () => {
			for (const control of [false, true]) {
				it(`${row}${control ? " control" : ""} ${adapter}: ${control ? "the other store kept what the manager holds, in other bytes: the whole write lands in place" : "the row stays as the other store left it, and the whole write goes to a sibling"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: false });
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const file = await seed(db, writer, cwd, false);
					const store = await db.open({ claims: true });
					const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					await manager.claimOpenedSession();
					try {
						const peer = wholePeerBody(row, control, (await db.row(file))!.content);
						await writer.refresh({ paths: [file] });
						await writer.writeText(file, peer);
						await writer.drain();
						const peerRow = (await db.row(file))!;
						if (peerRow.content !== peer || peerRow.title !== null) {
							throw new Error(`UNKNOWN: the peer's row did not land as written (title ${peerRow.title})`);
						}
						// PP6u: a turn the manager holds that never reached the store when its read back runs.
						let flush = "ok";
						if (row === "PP6u") {
							manager.appendMessage(userTurn(MINE));
							flush = await outcome(manager.flush());
						}
						const rewrite = await outcome(manager.rewriteEntries());
						const at = manager.getSessionFile()!;
						const journal = (await db.row(file))!.content;
						const sibling = at !== file ? ((await db.row(at))?.content ?? "") : "";
						const peerText = control || row === "PP7" ? PEER_TURN : ROOT_TURN;
						const result = {
							flush,
							rewrite,
							samePath: at === file,
							journalKeepsPeer: journal.startsWith(peer),
							seed: count(journal, SEED_TURN),
							peerTurn: count(journal, peerText),
							headerTitle: count(journal, HEADER_TITLE),
							siblingSeed: count(sibling, SEED_TURN),
							mine: count(journal, MINE) + count(sibling, MINE),
						};
						console.log(row, JSON.stringify({ adapter, control, result }));
						expect(result).toEqual({
							flush: "ok",
							rewrite: "ok",
							samePath: control,
							journalKeepsPeer: !control,
							seed: control || row === "PP7" ? 1 : 0,
							peerTurn: 1,
							headerTitle: row === "PP7" && !control ? 1 : 0,
							// The manager's whole transcript, the seed turn included, is in the sibling.
							siblingSeed: control ? 0 : 1,
							mine: row === "PP6u" ? 1 : 0,
						});
					} finally {
						await manager.close().catch(() => undefined);
					}
				}, 120_000);
			}
		});
	}
}

/** Two records of one id another store appends in PP8: the first, and in the row a second with other content. */
const FIRST_BODY = "the first record another store appended under one id";
const SECOND_BODY = "a second record under that id, with other content";
function peerRecord(content: string): string {
	return `${JSON.stringify({
		type: "message",
		id: "z2",
		parentId: "m1",
		timestamp: "2026-11-17T00:00:01.000Z",
		message: { role: "user", content, timestamp: 2 },
	})}\n`;
}

// PP8 runs on a store that claims none, where the read back proves growth alone before it adopts anything; PP8k on a
// store that claims, where a read that proves no growth may still prove what the manager holds (`keeps()`).
for (const { adapter, url } of LEASE_BACKENDS) {
	for (const claims of [false, true]) {
		const row = claims ? "PP8k" : "PP8";
		describe.skipIf(!url)(
			`${row} a whole write after another store appended two records of one id, on a store that claims ${claims ? "sessions" : "none"} (${adapter})`,
			() => {
				for (const control of [false, true]) {
					it(`${row}${control ? " control" : ""} ${adapter}: ${control ? "the second record is a copy of the first: the whole write lands in place" : "the second record holds other content: the row stays as the other store left it, and the whole write goes to a sibling"}`, async () => {
						await using db = await openLeaseDb(adapter, url!);
						const writer = await db.open({ claims: false });
						const cwd = db.dir.join("project");
						fs.mkdirSync(cwd, { recursive: true });
						const file = await seed(db, writer, cwd, false);
						const store = await db.open({ claims });
						const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
						if (claims) await manager.claimOpenedSession();
						try {
							await writer.refresh({ paths: [file] });
							await writer
								.openWriter(file)
								.append(`${peerRecord(FIRST_BODY)}${peerRecord(control ? FIRST_BODY : SECOND_BODY)}`);
							await writer.drain(file);
							const peerRow = (await db.row(file))!.content;
							if (count(peerRow, FIRST_BODY) !== (control ? 2 : 1)) {
								throw new Error("UNKNOWN: the peer's records did not land");
							}
							const rewrite = await outcome(manager.rewriteEntries());
							const at = manager.getSessionFile()!;
							const journal = (await db.row(file))!.content;
							const sibling = at !== file ? ((await db.row(at))?.content ?? "") : "";
							const result = {
								rewrite,
								samePath: at === file,
								journalAsPeerLeft: journal === peerRow,
								seed: count(journal, SEED_TURN),
								first: count(journal, FIRST_BODY),
								second: count(journal, SECOND_BODY),
								siblingSeed: count(sibling, SEED_TURN),
							};
							console.log(row, JSON.stringify({ adapter, control, result }));
							expect(result).toEqual({
								rewrite: "ok",
								samePath: control,
								journalAsPeerLeft: !control,
								seed: 1,
								// A copy of an entry, unchanged, is stored once: the limit the member discloses.
								first: 1,
								second: control ? 0 : 1,
								siblingSeed: control ? 0 : 1,
							});
						} finally {
							await manager.close().catch(() => undefined);
						}
					}, 120_000);
				}
			},
		);
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(
		`PP9 a whole write after a load that dropped a record, on a store that claims none (${adapter})`,
		() => {
			for (const control of [false, true]) {
				it(`PP9${control ? " control" : ""} ${adapter}: ${control ? "the load dropped no record: the whole write after another store's append lands in place" : "the load dropped a record no reader parses: the row keeps it and another store's appended turn, and the whole write goes to a sibling"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: false });
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const file = await seed(db, writer, cwd, false);
					if (!control) {
						const seeded = (await db.row(file))!.content;
						await writer.writeText(file, `${seeded}${PEER_MALFORMED}\n`);
						await writer.drain(file);
					}
					const store = await db.open({ claims: false });
					const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
					try {
						if (manager.loadedMalformedRecords !== (control ? 0 : 1)) {
							throw new Error(`UNKNOWN: the load dropped ${manager.loadedMalformedRecords} records`);
						}
						await writer.refresh({ paths: [file] });
						await writer.openWriter(file).append(PEER_LINE);
						await writer.drain(file);
						const peerRow = (await db.row(file))!.content;
						if (!peerRow.endsWith(PEER_LINE)) throw new Error("UNKNOWN: the peer's turn did not land");
						const rewrite = await outcome(manager.rewriteEntries());
						const at = manager.getSessionFile()!;
						const journal = (await db.row(file))!.content;
						const sibling = at !== file ? ((await db.row(at))?.content ?? "") : "";
						const result = {
							rewrite,
							samePath: at === file,
							journalAsPeerLeft: journal === peerRow,
							seed: count(journal, SEED_TURN),
							malformed: count(journal, PEER_MALFORMED),
							peerTurn: count(journal, PEER_TURN),
							siblingSeed: count(sibling, SEED_TURN),
						};
						console.log("PP9", JSON.stringify({ adapter, control, result }));
						expect(result).toEqual({
							rewrite: "ok",
							samePath: control,
							journalAsPeerLeft: !control,
							seed: 1,
							malformed: control ? 0 : 1,
							peerTurn: 1,
							siblingSeed: control ? 0 : 1,
						});
					} finally {
						await manager.close().catch(() => undefined);
					}
				}, 120_000);
			}
		},
	);
}

/**
 * A lost append from an unproved pin, on a store that takes receipts: the owner's pin does not hold the row's contents
 * (JournalPin.proved, as a read back that proved nothing leaves it); an append from it commits and its answer is lost,
 * and the store settles it `done`. The pin the append leaves still does not hold the row's contents, so the owner's
 * whole write is refused and the row stays as the append left it. Arm "immediate": the settle at once answers `done`.
 * Arm "quarantined": that settle is blocked, so the append stays ambiguous (its pin names no revision, with the
 * unproved pin before it kept), and the whole write's own settle-first answers `done`. Control: the same from a pin
 * that holds the row's contents; the whole write lands.
 */
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`A lost append from an unproved pin, on a store that takes receipts (${adapter})`, () => {
		for (const settle of ["immediate", "quarantined"] as const) {
			for (const proved of [false, true]) {
				it(`Settled lost append${proved ? " control" : ""} ${adapter} (${settle}): ${proved ? "from a pin that holds the row's contents, the whole write after the settled append lands" : "from a pin a read back did not prove, the whole write after the settled append is refused, and the row stays"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const s = session(70);
					await seedSession(db, s.file, s.id);
					const { store, fault } = await faulted(db, adapter, s.file);
					const owner = {};
					const row = (await db.row(s.file))!;
					const revision = await store.readStoredRevision!(s.file);
					if (revision === "absent") throw new Error("UNKNOWN: the seed is absent");
					store.pinRevision!(
						s.file,
						{
							...revision,
							stored: new Bun.CryptoHasher("sha256").update(row.content),
							title: { title: undefined },
							...(proved ? {} : { proved: false as const }),
						},
						owner,
					);
					const A = line("lr7-a", "the append whose answer was lost");
					const writer = store.openWriter(s.file, { pinOwner: owner });
					fault.armed = true;
					fault.blockSettle = settle === "quarantined";
					const lost = await answerOf(writer.append(A));
					fault.blockSettle = false;
					await writer.close().catch(() => undefined);
					const appended = (await db.row(s.file))?.content;
					const quarantined = lost.answer === "SessionWriteOutcomeUnknownError";
					if (fault.lost !== 1 || appended !== row.content + A || quarantined !== (settle === "quarantined")) {
						throw new Error(`UNKNOWN: the append did not commit with its answer lost (${lost.answer})`);
					}
					const rewritten = appended.replace(SEED_TURN, "the owner's whole write");
					const whole = await outcome(
						store.writeTextAtomic(s.file, rewritten, {
							expectedSize: Buffer.byteLength(appended, "utf8"),
							pinOwner: owner,
						}),
					);
					const after = (await db.row(s.file))?.content;
					// The error's name: a pinned refusal of the whole write, with the row as the append left it.
					expect({ whole: whole.split(":")[0], kept: after === appended, replaced: after === rewritten }).toEqual(
						proved
							? { whole: "ok", kept: false, replaced: true }
							: { whole: "SessionWriteConflictError", kept: true, replaced: false },
					);
				}, 60_000);
			}
		}
	});
}
