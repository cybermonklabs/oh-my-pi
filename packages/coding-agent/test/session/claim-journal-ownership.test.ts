/**
 * A claim adopts a journal only where it still holds this session and every entry this session holds there: the
 * entries the durable frontier confirms, or, where the open left no frontier (a torn or malformed record, a migrated
 * file), the entries the open read. Another writer's journal there is left untouched, and the session goes on in a
 * sibling that holds only its own entries, with the `replaced` notice; the sibling is published at the claim, also
 * where no write follows it. Each row puts the other writer's journal at the session's path at one point of the
 * claim: before it, between the claim's scan and its read again, under a move that waits for the claim's check, or
 * while the session holds its claim.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { formatPersistenceNotice } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import type { SessionStorageChunk } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	TOOL_RESULT_PRUNE_CUSTOM_TYPE,
	toToolResultPruneData,
} from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const ID = "a1234567-1234-1234-1234-123456789abc";
const FOREIGN_ID = "b1234567-1234-1234-1234-123456789abc";

/** How a promise settled: `resolved`, or the error's name and message. */
function settled(work: Promise<unknown> | undefined): Promise<string> {
	return Promise.resolve(work).then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

/** The id and parent of each record of a journal's text. */
function lines(text: string): { id?: string; parentId?: string | null }[] {
	const rows: { id?: string; parentId?: string | null }[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row: unknown = JSON.parse(line);
			if (isRecord(row)) {
				rows.push({
					id: typeof row.id === "string" ? row.id : undefined,
					parentId: typeof row.parentId === "string" || row.parentId === null ? row.parentId : undefined,
				});
			}
		} catch {}
	}
	return rows;
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [{ type: "text", text }],
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** One chunked read a store was asked for. */
interface ChunkedRead {
	filePath: string;
	from: number;
	view: "stored" | undefined;
	maxBytes: number | undefined;
}

/** Whether `read` is a read of all of `file`'s stored bytes, as the claim's scan and a load make. */
function wholeStoredRead(read: ChunkedRead, file: string): boolean {
	return read.filePath === file && read.from === 0 && read.view === "stored" && read.maxBytes === undefined;
}

/** Run `hooks` before and after each chunked read `reader` makes, the read itself unchanged. */
function hookChunkedReads(
	reader: SqlSessionStorage,
	hooks: { before?: (read: ChunkedRead) => Promise<void>; after?: (read: ChunkedRead) => Promise<void> },
): void {
	const readChunks = reader.readChunks.bind(reader);
	function hooked(filePath: string, from?: number): AsyncIterable<Uint8Array>;
	function hooked(
		filePath: string,
		from: number,
		view: "stored",
		maxBytes?: number,
	): AsyncIterable<SessionStorageChunk>;
	function hooked(
		filePath: string,
		from?: number,
		view?: "stored",
		maxBytes?: number,
	): AsyncIterable<SessionStorageChunk> {
		const read: ChunkedRead = { filePath, from: from ?? 0, view, maxBytes };
		return (async function* () {
			await hooks.before?.(read);
			yield* view === "stored" ? readChunks(filePath, from ?? 0, view, maxBytes) : readChunks(filePath, from);
			await hooks.after?.(read);
		})();
	}
	spyOn(reader, "readChunks").mockImplementation(hooked);
}

/**
 * Session A (`m1`, "answer seen by A", a torn last record where `torn`) at a fixed path, opened by a manager on a
 * store that claims, before any claim; B is A's session with `m2` for `m1`, as a peer that claims (`publishClaimed`)
 * or an older build that claims nothing (`old`) puts it there.
 */
async function openedA(db: LeaseDb, torn = false) {
	const file = db.dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	const old = await db.open({ claims: false });
	const peer = await db.open({ claims: true, lease: STILL });
	const reader = await db.open({ claims: true, lease: STILL });
	const a = transcript(ID, "answer seen by A", db.dir.path());
	const b = transcript(ID, "replacement by B", db.dir.path()).replace('"id":"m1"', '"id":"m2"');
	await old.writeText(file, torn ? `${a}{"type":"message",\n` : a);
	await old.drain();
	const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	// The control that the open adopted A.
	expect(manager.getLeafId()).toBe("m1");
	const publishClaimed = (body: string) => publishAsPeer(db, peer, ID, file, body);
	return { file, old, reader, manager, notices, a, b, publishClaimed };
}

/** As a peer that claims does: hold the claim on session `id`, put `body` at `file`, and let go. */
async function publishAsPeer(db: LeaseDb, peer: SqlSessionStorage, id: string, file: string, body: string) {
	const release = await peer.acquireSessionClaim!(id, file);
	if (!release) throw new Error("UNKNOWN: the peer did not acquire the claim");
	try {
		await peer.writeText(file, body);
		await peer.drain();
		expect((await db.row(file))?.content).toBe(body);
	} finally {
		release();
		await peer.drain();
	}
}

/**
 * Session A as `writer` (a store that claims) wrote it for a manager to read from its newest compaction's cut on: a
 * turn before the cut ("prefix owned by A"), 400 turns, a compaction that keeps the last 24 of them, and the last
 * request and answer. `tail`: the compaction and the two entries after it.
 */
async function seedFromCut(db: LeaseDb) {
	const writer = await db.open({ claims: true, lease: STILL });
	const reader = await db.open({ claims: true, lease: STILL });
	const seed = SessionManager.create(db.dir.path(), db.dir.join("sessions"), writer, { suppressBreadcrumb: true });
	await seed.ensureOnDisk();
	const prefixId = seed.appendMessage(userTurn("prefix owned by A"));
	seed.appendMessage(assistant("a plan"));
	const turns: string[] = [];
	for (let n = 0; n < 400; n++) {
		const text = `p${n} `.repeat(1024).slice(0, 3072);
		turns.push(seed.appendMessage(n % 2 === 0 ? userTurn(text) : assistant(text)));
	}
	const tail = [
		seed.appendCompaction("summary", undefined, turns.at(-24)!, 1000),
		seed.appendMessage(userTurn("the last request")),
		seed.appendMessage(assistant("the last answer")),
	];
	const file = seed.getSessionFile()!;
	const id = seed.getSessionId();
	await seed.close();
	await writer.drain();
	const a = (await db.row(file))!.content;
	return { writer, reader, file, id, a, prefixId, tail };
}

/**
 * Session A opened by a manager on a store that claims, before any claim, read whole ({@link openedA}) or from its
 * newest compaction's cut ({@link seedFromCut}). `bodies`: B, A's session as a peer that claims puts it there, of
 * A's size and of another; `own`: entries of A its sibling holds; `foreign`: text only B holds.
 */
async function openedToLeave(db: LeaseDb, opened: "whole" | "from its cut") {
	if (opened === "whole") {
		const { file, a, b, reader, manager, notices, publishClaimed } = await openedA(db);
		return {
			file,
			a,
			reader,
			manager,
			notices,
			publish: publishClaimed,
			bodies: {
				"B of A's size": b,
				"B of another size": transcript(ID, "a longer replacement by B", db.dir.path()).replace(
					'"id":"m1"',
					'"id":"m2"',
				),
			},
			own: ["m1"],
			foreign: ['"id":"m2"', "replacement by B"],
		};
	}
	const { writer, reader, file, id, a, tail } = await seedFromCut(db);
	const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	// The control that the open read from the cut.
	expect(manager.isHistoryLoaded()).toBe(false);
	const peerPrefix = a.replace("prefix owned by A", "prefix owned by B");
	return {
		file,
		a,
		reader,
		manager,
		notices,
		publish: (body: string) => publishAsPeer(db, writer, id, file, body),
		bodies: {
			"B of A's size": peerPrefix.replace("the last answer", "the peer answer"),
			"B of another size": peerPrefix.replace("the last answer", "the peer's longer answer"),
		},
		own: tail,
		foreign: ["prefix owned by B", "the peer"],
	};
}

describe("a claim adopts only the journal that still holds this session's entries", () => {
	let home: TempDir;
	beforeAll(async () => {
		resetSettingsForTest();
		home = TempDir.createSync("@omp-claim-journal-ownership-");
		await Settings.init({ inMemory: true, cwd: home.path() });
	});
	afterAll(() => {
		home?.removeSync();
		resetSettingsForTest();
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		// If this regresses, an open that left no durable frontier (a torn last record) compares no entry at its claim:
		// a peer's B is adopted with no notice, A's entry is gone, and the next turn is written after B.
		for (const torn of [false, true]) {
			it.skipIf(!url)(
				`${adapter}: a claim keeps A in a sibling once a peer that claims replaced a ${torn ? "torn" : "whole"} journal`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const { file, b, manager, notices, publishClaimed } = await openedA(db, torn);
					try {
						await publishClaimed(b);
						const claim = await settled(manager.claimOpenedSession());
						const next = manager.appendMessage(userTurn("the next turn from A"));
						const flush = await settled(manager.flush());
						const target = manager.getSessionFile()!;
						const saved = (await db.row(target))?.content ?? "";
						expect({
							claim,
							flush,
							sameFile: file === target,
							liveA: manager.getEntry("m1") !== undefined,
							liveB: manager.getEntry("m2") !== undefined,
							parent: manager.getEntry(next)?.parentId,
							notices: notices.map(notice => notice.reason),
							peerUnchanged: (await db.row(file))?.content === b,
							aSaved: saved.includes("answer seen by A"),
							nextSaved: saved.includes("the next turn from A"),
						}).toEqual({
							claim: "resolved",
							flush: "resolved",
							sameFile: false,
							liveA: true,
							liveB: false,
							parent: "m1",
							notices: ["replaced"],
							peerUnchanged: true,
							aSaved: true,
							nextSaved: true,
						});
					} finally {
						await settled(manager.close());
					}
				},
				60_000,
			);
		}

		// If this regresses, a writer that takes no claim and replaces the journal between the claim's scan (which saw
		// A and a peer's append) and its read again is adopted: A's entry is gone, or the session takes the other
		// session's id, with no notice.
		for (const replacement of ["nothing", "B", "another session"] as const) {
			it.skipIf(!url)(
				`${adapter}: a claim whose read again meets ${replacement} put there after its scan keeps A`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const { file, a, b, old, reader, manager, notices, publishClaimed } = await openedA(db);
					const peerAppend = transcript(ID, "the peer appended a side turn", db.dir.path())
						.split("\n")[1]!
						.replace('"id":"m1"', '"id":"m3"')
						.replace('"parentId":null', '"parentId":"m1"');
					await publishClaimed(`${a}${peerAppend}\n`);
					const put = replacement === "another session" ? b.replace(ID, FOREIGN_ID) : b;
					let scans = 0;
					let commits = 0;
					hookChunkedReads(reader, {
						after: async read => {
							if (!wholeStoredRead(read, file) || ++scans !== 1 || replacement === "nothing") return;
							await old.refresh({ paths: [file] });
							await old.writeText(file, put);
							await old.drain();
							if ((await db.row(file))?.content === put) commits++;
						},
					});
					try {
						const claim = await settled(manager.claimOpenedSession());
						const next = manager.appendMessage(userTurn("the next turn from A"));
						const flush = await settled(manager.flush());
						const target = manager.getSessionFile()!;
						const saved = (await db.row(target))?.content ?? "";
						const seen = {
							// The controls that the claim scanned the journal and that the replacement landed after the scan.
							scanned: scans > 0,
							commits,
							claim,
							flush,
							foreignId: manager.getSessionId() === FOREIGN_ID,
							liveA: manager.getEntry("m1") !== undefined,
							liveB: manager.getEntry("m2") !== undefined,
							peerAppend: manager.getEntry("m3") !== undefined,
							sameFile: target === file,
							notices: notices.map(notice => notice.reason),
							parent: manager.getEntry(next)?.parentId,
							journal: (await db.row(file))?.content === put ? "untouched" : "changed",
							aSaved: saved.includes("answer seen by A"),
						};
						const replaced = replacement !== "nothing";
						expect(seen, JSON.stringify(seen)).toEqual({
							scanned: true,
							commits: replaced ? 1 : 0,
							claim: "resolved",
							flush: "resolved",
							foreignId: false,
							liveA: true,
							liveB: false,
							// The peer's append before the claim is taken in where nothing replaced the journal.
							peerAppend: !replaced,
							sameFile: !replaced,
							notices: replaced ? ["replaced"] : [],
							parent: replaced ? "m1" : "m3",
							journal: replaced ? "untouched" : "changed",
							aSaved: true,
						});
					} finally {
						await settled(manager.close());
					}
				},
				60_000,
			);
		}

		// If this regresses, a move that waits for a claim's check that leaves the journal for a sibling moves that
		// sibling and reports success, while a move that starts the check refuses.
		for (const timing of ["starts the check", "joins a check in flight", "comes after the notice"] as const) {
			it.skipIf(!url)(
				`${adapter}: a move that ${timing} after a peer replaced the journal`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const { file, b, reader, manager, notices, publishClaimed } = await openedA(db);
					const cwd = db.dir.join("elsewhere");
					const dest = db.dir.join("moved");
					fs.mkdirSync(cwd);
					await publishClaimed(b);
					const insideScan = Promise.withResolvers<void>();
					const finishScan = Promise.withResolvers<void>();
					let gated = false;
					let next: string | undefined;
					if (timing === "joins a check in flight") {
						hookChunkedReads(reader, {
							before: async read => {
								if (!wholeStoredRead(read, file) || gated) return;
								gated = true;
								insideScan.resolve();
								await finishScan.promise;
							},
						});
						next = manager.appendMessage(userTurn("pending A turn"));
						await insideScan.promise;
					} else if (timing === "comes after the notice") {
						await manager.claimOpenedSession();
						expect(notices[0]?.reason).toBe("replaced");
					}
					try {
						expect(manager.getSessionFile() === file).toBe(timing !== "comes after the notice");
						const move = settled(manager.moveTo(cwd, dest));
						finishScan.resolve();
						const result = await move;
						next ??= manager.appendMessage(userTurn("pending A turn"));
						const flush = await settled(manager.flush());
						const sibling = notices[0]?.to;
						const saved = (await db.row(manager.getSessionFile()!))?.content ?? "";
						expect({
							result:
								result === "resolved"
									? result
									: result.startsWith("SessionMoveRefusedError:") && sibling && result.includes(sibling)
										? "refused, naming the sibling"
										: result,
							flush,
							notices: notices.map(notice => notice.reason),
							rootUntouched: (await db.row(file))?.content === b,
							destinationWritten: (await db.paths()).some(key => path.dirname(key) === dest),
							keptA: saved.includes("answer seen by A"),
							keptNext: saved.includes("pending A turn"),
							parentOfNext: manager.getEntry(next)?.parentId,
						}).toEqual({
							result: timing === "comes after the notice" ? "resolved" : "refused, naming the sibling",
							flush: "resolved",
							notices: ["replaced"],
							rootUntouched: true,
							destinationWritten: timing === "comes after the notice",
							keptA: true,
							keptNext: true,
							parentOfNext: "m1",
						});
					} finally {
						finishScan.resolve();
						await settled(manager.close());
					}
				},
				60_000,
			);
		}

		// If this regresses, a session read from its newest compaction's cut that leaves a replaced journal reads its
		// entries before the cut from the other writer's journal, and its sibling carries that writer's prefix.
		for (const read of ["read whole first", "read from its cut"] as const) {
			it.skipIf(!url)(
				`${adapter}: a sibling of a session ${read} holds none of the other writer's entries`,
				async () => {
					await using db = await openLeaseDb(adapter, url!);
					const { writer, reader, file, id, a, prefixId } = await seedFromCut(db);
					const b = a
						.replace("prefix owned by A", "prefix owned by B")
						.replace("the last answer", "the peer answer");
					// The controls that B differs from A at A's size, before the cut and after it.
					expect(Buffer.byteLength(b)).toBe(Buffer.byteLength(a));
					expect(b).not.toBe(a);
					const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					try {
						// The control that the open read from the cut.
						expect(manager.isHistoryLoaded()).toBe(false);
						if (read === "read whole first") {
							await manager.loadHistory();
							expect(manager.getEntry(prefixId)).toBeDefined();
						}
						await publishAsPeer(db, writer, id, file, b);
						const claim = await settled(manager.claimOpenedSession());
						const next = manager.appendMessage(userTurn("A continues in its sibling"));
						const flush = await settled(manager.flush());
						const saved = (await db.row(manager.getSessionFile()!))?.content ?? "";
						const savedRows = lines(saved);
						const notice = notices[0];
						const whole = read === "read whole first";
						expect({
							claim,
							flush,
							notices: notices.map(each => each.reason),
							left: manager.getSessionFile() !== file,
							oldPrefix: saved.includes("prefix owned by A"),
							peerPrefix: saved.includes("prefix owned by B"),
							oldTail: saved.includes("the last answer"),
							peerTail: saved.includes("the peer answer"),
							nextSaved: saved.includes("A continues in its sibling"),
							// Every parent the sibling names is in it.
							parentsHeld: savedRows.every(
								row => row.parentId == null || savedRows.some(other => other.id === row.parentId),
							),
							nextParentHeld: savedRows.some(row => row.id === manager.getEntry(next)?.parentId),
							peerJournalUnchanged: (await db.row(file))?.content === b,
							notKept: notice?.notKept === undefined ? "all kept" : notice.notKept.entries > 0 ? "counted" : 0,
							toldNotKept: notice
								? formatPersistenceNotice(notice).includes("before its newest compaction")
								: false,
						}).toEqual({
							claim: "resolved",
							flush: "resolved",
							notices: ["replaced"],
							left: true,
							oldPrefix: whole,
							peerPrefix: false,
							oldTail: true,
							peerTail: false,
							nextSaved: true,
							parentsHeld: true,
							nextParentHeld: true,
							peerJournalUnchanged: true,
							notKept: whole ? "all kept" : "counted",
							toldNotKept: !whole,
						});
					} finally {
						await settled(manager.close());
					}
				},
				120_000,
			);
		}

		// If this regresses, a claim that leaves a replaced journal publishes nothing until a write: with no write after
		// the claim, the notice names a sibling no store holds, and once the manager closes the session is in no row.
		for (const opened of ["whole", "from its cut"] as const) {
			for (const put of ["B of A's size", "B of another size", "nothing"] as const) {
				it.skipIf(!url)(
					`${adapter}: a claim with no write after it that leaves a session read ${opened} for ${put} publishes the sibling`,
					async () => {
						await using db = await openLeaseDb(adapter, url!);
						const { file, a, reader, manager, notices, publish, bodies, own, foreign } = await openedToLeave(
							db,
							opened,
						);
						const body = put === "nothing" ? undefined : bodies[put];
						if (body !== undefined) {
							// The controls that B differs from A, at A's size or at another.
							expect(body).not.toBe(a);
							expect(Buffer.byteLength(body) === Buffer.byteLength(a)).toBe(put === "B of A's size");
							await publish(body);
						}
						const holds = async (key: string) => {
							const text = (await db.row(key))?.content ?? "";
							const rows = lines(text);
							return {
								own: own.every(id => rows.some(row => row.id === id)),
								foreign: foreign.some(marker => text.includes(marker)),
								parentsHeld: rows.every(
									row => row.parentId == null || rows.some(other => other.id === row.parentId),
								),
							};
						};
						let closing: Promise<string> | undefined;
						try {
							const claim = await settled(manager.claimOpenedSession());
							const target = manager.getSessionFile()!;
							// What the store holds once the writes the claim queued landed, before the close.
							const drained = await settled(reader.drain());
							const atClaim = await holds(target);
							closing = settled(manager.close());
							const close = await closing;
							const closed = await settled(reader.drain());
							const seen = {
								claim,
								drained,
								close,
								closed,
								notices: notices.map(notice => ({
									reason: notice.reason,
									from: notice.from === file ? "journal" : notice.from,
									to: notice.to === target ? "sibling" : notice.to,
								})),
								left: target !== file,
								atClaim,
								afterClose: await holds(target),
								journal: (await db.row(file))?.content === (body ?? a) ? "as put" : "changed",
							};
							const replaced = body !== undefined;
							const session = { own: true, foreign: false, parentsHeld: true };
							expect(seen, JSON.stringify(seen)).toEqual({
								claim: "resolved",
								drained: "resolved",
								close: "resolved",
								closed: "resolved",
								notices: replaced ? [{ reason: "replaced", from: "journal", to: "sibling" }] : [],
								left: replaced,
								atClaim: session,
								afterClose: session,
								journal: "as put",
							});
						} finally {
							await (closing ?? settled(manager.close()));
						}
					},
					120_000,
				);
			}
		}

		// If this regresses, a claim on a session this manager wrote trusts the stored size alone: a writer that takes
		// no claim replaces the journal with one of its size, and the next turn is appended on top of it, the entry
		// this session wrote there lost with no notice.
		it.skipIf(!url)(
			`${adapter}: a claim compares the entries this session wrote with a journal of their size`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const old = await db.open({ claims: false });
				const reader = await db.open({ claims: true, lease: STILL });
				const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions"), reader, {
					suppressBreadcrumb: true,
				});
				const notices: string[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice.reason));
				try {
					await manager.ensureOnDisk();
					const first = manager.appendMessage(userTurn("answer seen by A"));
					await manager.flush();
					const file = manager.getSessionFile()!;
					const a = (await db.row(file))?.content ?? "";
					const b = a.replace("answer seen by A", "answer seen by B");
					// The controls that A holds the turn and that B differs from A at A's size.
					expect(a.includes("answer seen by A")).toBe(true);
					expect(Buffer.byteLength(b)).toBe(Buffer.byteLength(a));
					await old.refresh({ paths: [file] });
					await old.writeText(file, b);
					await old.drain();
					expect((await db.row(file))?.content).toBe(b);
					const claim = await settled(manager.claimOpenedSession());
					const next = manager.appendMessage(userTurn("the next turn from A"));
					const flush = await settled(manager.flush());
					const target = manager.getSessionFile()!;
					const saved = (await db.row(target))?.content ?? "";
					expect({
						claim,
						flush,
						notices,
						left: target !== file,
						journal: (await db.row(file))?.content === b ? "untouched" : "changed",
						aSaved: saved.includes("answer seen by A"),
						bSaved: saved.includes("answer seen by B"),
						nextSaved: saved.includes("the next turn from A"),
						parent: manager.getEntry(next)?.parentId === first,
					}).toEqual({
						claim: "resolved",
						flush: "resolved",
						notices: ["replaced"],
						left: true,
						journal: "untouched",
						aSaved: true,
						bSaved: false,
						nextSaved: true,
						parent: true,
					});
				} finally {
					await settled(manager.close());
				}
			},
			60_000,
		);

		// If this regresses, a claim reads a session whose tool result a prune record blanked as replaced, since the
		// store holds that result in full: a peer's append leaves the session for a sibling with a false notice.
		it.skipIf(!url)(
			`${adapter}: a claim takes in a peer's append to a session with a pruned tool result`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: true, lease: STILL });
				const peerStore = await db.open({ claims: true, lease: STILL });
				const reader = await db.open({ claims: true, lease: STILL });
				const seed = SessionManager.create(db.dir.path(), db.dir.join("sessions"), writer, {
					suppressBreadcrumb: true,
				});
				await seed.ensureOnDisk();
				seed.appendMessage(userTurn("list the files"));
				const resultId = seed.appendMessage({
					role: "toolResult",
					toolCallId: "call_ls",
					toolName: "bash",
					content: [{ type: "text", text: "a.ts\nb.ts\nc.ts" }],
					isError: false,
					timestamp: Date.now(),
				});
				const pruned = "[pruned: superseded listing]";
				seed.appendCustomEntry(
					TOOL_RESULT_PRUNE_CUSTOM_TYPE,
					toToolResultPruneData([{ entryId: resultId, notice: pruned, prunedAt: 5 }]),
				);
				const file = seed.getSessionFile()!;
				await seed.close();
				await writer.drain();
				const resultOf = (manager: SessionManager) => {
					const entry = manager.getEntry(resultId);
					return entry?.type === "message" && entry.message.role === "toolResult"
						? JSON.stringify(entry.message.content)
						: undefined;
				};
				const manager = await SessionManager.open(file, undefined, reader, { suppressBreadcrumb: true });
				const notices: string[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice.reason));
				try {
					// The controls that the store holds the result in full and the open shows it pruned.
					expect((await db.row(file))?.content.includes("a.ts\\nb.ts\\nc.ts")).toBe(true);
					const prunedBefore = resultOf(manager);
					expect(prunedBefore?.includes("a.ts")).toBe(false);
					const peer = await SessionManager.open(file, undefined, peerStore, { suppressBreadcrumb: true });
					const peerTurn = peer.appendMessage(userTurn("the peer's turn"));
					await peer.close();
					await peerStore.drain();
					expect((await db.row(file))?.content.includes("the peer's turn")).toBe(true);
					const claim = await settled(manager.claimOpenedSession());
					const next = manager.appendMessage(userTurn("the next turn"));
					const flush = await settled(manager.flush());
					expect({
						claim,
						flush,
						notices,
						sameFile: manager.getSessionFile() === file,
						peerTurn: manager.getEntry(peerTurn) !== undefined,
						stillPruned: resultOf(manager) === prunedBefore,
						nextSaved: (await db.row(file))?.content.includes("the next turn") ?? false,
						next: manager.getEntry(next) !== undefined,
					}).toEqual({
						claim: "resolved",
						flush: "resolved",
						notices: [],
						sameFile: true,
						peerTurn: true,
						stillPruned: true,
						nextSaved: true,
						next: true,
					});
				} finally {
					await settled(manager.close());
				}
			},
			60_000,
		);
	}

	/** A store of `kind`, and how another writer puts a journal there and how the store's content reads. */
	interface Stores {
		storage: SessionStorage;
		publish(file: string, text: string): Promise<void>;
		stored(file: string): Promise<string>;
	}

	async function openStores(kind: string, url: string | undefined, cleanup: AsyncDisposableStack): Promise<Stores> {
		if (kind === "file") {
			return {
				storage: new FileSessionStorage(),
				publish: async (file, text) => {
					fs.writeFileSync(`${file}.next`, text);
					fs.renameSync(`${file}.next`, file);
				},
				stored: async file => fs.readFileSync(file, "utf8"),
			};
		}
		const lease = await openLeaseDb(kind as (typeof LEASE_BACKENDS)[number]["adapter"], url!);
		cleanup.defer(() => lease[Symbol.asyncDispose]());
		const writer = await lease.open({ claims: true });
		const storage = await lease.open({ claims: true });
		cleanup.defer(async () => {
			await storage.drain?.();
			await writer.drain?.();
		});
		return {
			storage,
			publish: async (file, text) => {
				await writer.writeText(file, text);
				await writer.drain?.();
			},
			stored: async file => (await lease.row(file))?.content ?? "",
		};
	}

	// If this regresses, an open that left no durable frontier (a malformed record, a file an older build wrote, which
	// the open migrates) compares nothing at the first append's claim: B is adopted with no notice, the turn lands on
	// B, and its parent is in no record. A migrated read builds entries no stored line reads as, so on a store that
	// claims, a journal that changed at all since it, a turn another holder appended too, is left as replaced; the
	// others take that turn in. File storage checks at the claim only a file replaced at the size read: the write's
	// size check takes in a file of another size, entry by entry, as before.
	const KINDS = [{ adapter: "file", url: "file" }, ...LEASE_BACKENDS] as const;
	for (const { adapter, url } of KINDS) {
		for (const opened of ["whole", "with a malformed record", "written by an older build (version 2)"] as const) {
			for (const publish of ["B of A's size", "a turn appended to A", "nothing"] as const) {
				it.skipIf(!url)(
					`${adapter}: A ${opened}, then ${publish} before the first append's claim`,
					async () => {
						await using cleanup = new AsyncDisposableStack();
						using dir = TempDir.createSync("@omp-claim-no-frontier-");
						const stores = await openStores(adapter, url, cleanup);
						fs.mkdirSync(dir.join("sessions"));
						const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
						const migrated = opened === "written by an older build (version 2)";
						const bad = opened === "with a malformed record" ? "not a record\n" : "";
						const older = (text: string) => (migrated ? text.replace('"version":3', '"version":2') : text);
						const a = older(transcript(ID, "AAAA", dir.path())) + bad;
						const b = older(transcript(ID, "BBBB", dir.path()).replace('"id":"m1"', '"id":"m2"')) + bad;
						const appended = `${transcript(ID, "the other holder's turn", dir.path())
							.split("\n")[1]!
							.replace('"id":"m1"', '"id":"m3"')
							.replace('"parentId":null', '"parentId":"m1"')}\n`;
						const published =
							publish === "B of A's size"
								? b
								: publish === "a turn appended to A"
									? `${a}${appended}`
									: undefined;
						await stores.publish(file, a);
						const manager = await SessionManager.open(file, undefined, stores.storage, {
							suppressBreadcrumb: true,
						});
						const notices: string[] = [];
						manager.onPersistenceNotice(notice => notices.push(notice.reason));
						try {
							const leaf = manager.getLeafId();
							if (published !== undefined) await stores.publish(file, published);
							const disk = await stores.stored(file);
							const added = manager.appendMessage(userTurn("the next turn"));
							const flushed = await settled(manager.flush());
							await stores.storage.drain?.();
							const now = manager.getSessionFile()!;
							const journal = await stores.stored(file);
							const written = now === file ? journal : await stores.stored(now);
							const rows = lines(written);
							const turn = rows.find(row => row.id === added);
							const seen = {
								// The controls that B has A's size, that the open adopted A, and that the publish landed before
								// the claim.
								sameSize: Buffer.byteLength(a) === Buffer.byteLength(b),
								leaf,
								disk: disk === (published ?? a),
								flushed,
								notices,
								left: now !== file,
								journal:
									published !== undefined && journal === published
										? "untouched"
										: lines(journal).some(row => row.id === added)
											? "holds the turn"
											: "changed",
								parent: turn?.parentId ?? "no turn",
								parentStored: turn !== undefined && rows.some(row => row.id === turn.parentId),
								keptA: rows.some(row => row.id === "m1"),
								mergedB: rows.some(row => row.id === "m2"),
								appendedKept: lines(journal).some(row => row.id === "m3"),
							};
							const replaced =
								publish === "B of A's size" ||
								(migrated && publish === "a turn appended to A" && adapter !== "file");
							expect(seen, JSON.stringify({ ...seen, now, file })).toEqual({
								sameSize: true,
								leaf: "m1",
								disk: true,
								flushed: "resolved",
								notices: replaced ? ["replaced"] : [],
								left: replaced,
								journal: replaced ? "untouched" : "holds the turn",
								// A turn recorded before the claim's check keeps the leaf it was recorded at.
								parent: "m1",
								parentStored: true,
								keptA: true,
								mergedB: false,
								appendedKept: publish === "a turn appended to A",
							});
						} finally {
							await settled(manager.close());
						}
					},
					60_000,
				);
			}
		}
	}
});
