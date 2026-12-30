/**
 * SQLREV unit S, manager rows (unit-s.md section 9): SM1 (the adoption pin, case C3), SM2 (the held drop, C4), SM3
 * (the creation cleanup, C5) and SM4 (the pin goes with the file, 4.4), on SQLite, PostgreSQL 16 and MySQL 8.4
 * (`OMP_TEST_SQL_POSTGRES_URL`,
 * `OMP_TEST_SQL_MYSQL_URL`). Every row asserts the stored rows directly (`LeaseDb.row`) and the refusal or its
 * absence. The stimulus uses only calls E9 has, so the same file runs on E9 (red) and on the S build (green).
 *
 * `SQLREV_ROWS` (comma list) picks the rows: `SM1`, `SM1cut`, `SM2`, `SM3` (arms a to d), `SM4`, and the controls
 * `SM1ctl`, `SM2ctl`, `SM4ctl` (unset: every row but `SM1cut`, which needs the init-from-cut member's
 * `readChunksWithHead` and `readStoredCover`, member head 2e4b4ff7). `SM1cut` runs three arms on the member
 * composition: the cut arm (B after the last read the switch makes before it adopts; `prefix=edited`: B also edits an
 * older turn before the cut in place), the cut arm with B between the verification and the read of the entries before
 * the cut (`cut-between`), and the whole-stream arm (a session over the 8 MiB streaming threshold with no compaction,
 * read whole as one stored stream).
 * No sleep or timer: each race is ordered by a wrapper of the storage call it races (a barrier), and awaits.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	SessionWriteConflictError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { KiB } from "./resume-tail-fixture";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const ROWS = new Set(
	(process.env.SQLREV_ROWS ?? "SM1,SM1ctl,SM1claim,SM2,SM2ctl,SM3,SM4,SM4ctl")
		.split(",")
		.map(row => row.trim())
		.filter(Boolean),
);

let home: TempDir;
beforeAll(async () => {
	resetSettingsForTest();
	home = TempDir.createSync("@omp-sqlrev-manager-");
	await Settings.init({ inMemory: true, cwd: home.path() });
});
afterAll(() => {
	home?.removeSync();
	resetSettingsForTest();
});

interface Line {
	type?: string;
	id?: string;
	parentId?: string | null;
}

function lines(text: string): Line[] {
	const rows: Line[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row: unknown = JSON.parse(line);
			if (isRecord(row)) rows.push(row as Line);
		} catch {}
	}
	return rows;
}

/** The ids of a transcript's own entries: its messages and title changes (not the header or the title slot). */
function entryIds(text: string): string[] {
	return lines(text)
		.filter(row => (row.type === "message" || row.type === "title_change") && typeof row.id === "string")
		.map(row => row.id as string);
}

function outcome(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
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

/** A whole-read session (a few KiB, no compaction) with a title slot, written through `writer`. */
async function seedWhole(writer: SqlSessionStorage, cwd: string, sessionDir: string) {
	const manager = SessionManager.create(cwd, sessionDir, writer, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage(userTurn("the first request"));
	manager.appendMessage(reply("the first answer"));
	await manager.setSessionName("the seeded title", "user");
	const leaf = manager.appendMessage(userTurn("the last request"));
	const file = manager.getSessionFile()!;
	await manager.close();
	await writer.drain();
	return { file, leaf };
}

/** Over 1 MiB with a compaction, so a switch reads it from its cut (the 6955 probe's `seedRoot`). */
async function seedCut(writer: SqlSessionStorage, cwd: string, sessionDir: string) {
	const manager = SessionManager.create(cwd, sessionDir, writer, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage(userTurn("start"));
	manager.appendMessage(reply("planned"));
	const padded: string[] = [];
	for (let n = 0; n < 400; n++) {
		const text = `p${n} `.repeat(KiB).slice(0, 3 * KiB);
		padded.push(manager.appendMessage(n % 2 === 0 ? userTurn(text) : reply(text)));
	}
	manager.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
	manager.appendMessage(userTurn("the last request"));
	const leaf = manager.appendMessage(reply("the last answer"));
	const file = manager.getSessionFile()!;
	await manager.close();
	await writer.drain();
	return { file, leaf };
}

/** B: `text` with its leaf renamed and its last turn changed, of the same byte length or of another one. */
function replacement(text: string, leafA: string, from: string, to: string, size: "same" | "other") {
	const leafB = "f".repeat(leafA.length) === leafA ? "e".repeat(leafA.length) : "f".repeat(leafA.length);
	const changed = text.replaceAll(leafA, leafB).replace(from, size === "same" ? to : `${to}, from another writer`);
	if (size === "same") expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(text));
	else expect(Buffer.byteLength(changed)).not.toBe(Buffer.byteLength(text));
	expect(changed).not.toBe(text);
	return { leafB, text: changed };
}

/**
 * The manager's first write after B: an append, a title change, `rewriteEntries` after an in-place change to two loaded
 * entries (A's leaf, which B replaced, and the nearest message before it, which A and B share), or a held drop, a
 * pinned refusal at another site (5.1), after which the next write reaches the recovery.
 */
type FirstWrite = "append" | "title" | "rewrite" | "drop";

/** The in-place changes the `rewrite` first write makes: to A's leaf, and to a turn A and B both hold. */
const EDIT_LEAF = "mine: an in-place change to A's leaf";
const EDIT_SHARED = "mine: an in-place change to a turn A and B share";

/** Change two loaded entries in place, as a pruning pass does before `rewriteEntries` (Sol, v12 finding 1). */
function editInPlace(manager: SessionManager): void {
	const leaf = manager.getEntry(manager.getLeafId()!);
	let shared = leaf?.parentId ? manager.getEntry(leaf.parentId) : undefined;
	while (shared && shared.type !== "message") shared = shared.parentId ? manager.getEntry(shared.parentId) : undefined;
	if (leaf?.type !== "message" || shared?.type !== "message") {
		throw new Error("UNKNOWN: the row found no loaded leaf message and message before it to change");
	}
	(leaf.message as { content: unknown }).content = [{ type: "text", text: EDIT_LEAF }];
	(shared.message as { content: unknown }).content = [{ type: "text", text: EDIT_SHARED }];
}

/** The manager's first write after B, then a new turn and a flush, then close: each outcome as a string. */
async function writeAfterB(manager: SessionManager, first: FirstWrite) {
	let firstOutcome = "none";
	if (first === "title") firstOutcome = await outcome(manager.setSessionName("mine: a title set after B", "user"));
	if (first === "rewrite") {
		editInPlace(manager);
		firstOutcome = await outcome(manager.rewriteEntries());
	}
	if (first === "drop") firstOutcome = await outcome(manager.dropSession(manager.getSessionFile()!));
	const added = manager.appendMessage(userTurn("mine: a turn written after B"));
	const flush = await outcome(manager.flush());
	const sibling = manager.getSessionFile();
	const close = await outcome(manager.close());
	return { firstOutcome, added, flush, close, sibling, edited: first === "rewrite" };
}

/** The records of a transcript that name an id (the header and its entries), parsed. */
function records(text: string): Array<Line & Record<string, unknown>> {
	return lines(text).filter(row => typeof row.id === "string") as Array<Line & Record<string, unknown>>;
}

/** The ids of every record of a transcript (header, entries and compactions): what a chain check counts as known. */
function recordIds(text: string): Set<string> {
	return new Set(records(text).map(row => row.id as string));
}

/**
 * Whether the records of `text` that `known` does not hold (the ones this manager wrote) are one chain from `leaf`:
 * the first names `leaf` as its parent and each next names the one before it. Else the first record that does not.
 * A sibling's own header (`type: "session"`, a new id and no parent) is not an entry of the chain.
 */
function chainFrom(text: string, known: ReadonlySet<string>, leaf: string): string {
	let parent = leaf;
	for (const row of records(text)) {
		if (known.has(row.id as string) || row.type === "session") continue;
		if (row.parentId !== parent) return `${row.type} ${row.id} after ${row.parentId}`;
		parent = row.id as string;
	}
	return "from the leaf";
}

/** What SM1 asserts where the first write is refused and the session leaves (a sibling), after the manager closed. */
async function sm1Result(
	db: LeaseDb,
	file: string,
	b: { content: string; title: string | null },
	seed: { ids: string[]; leaf: string; known: ReadonlySet<string> },
	leafB: string,
	notices: SessionPersistenceNotice[],
	wrote: { added: string; flush: string; close: string; sibling: string | undefined; edited: boolean },
) {
	const journal = await db.row(file);
	const sibling = wrote.sibling && wrote.sibling !== file ? await db.row(wrote.sibling) : undefined;
	const siblingText = sibling?.content ?? "";
	const siblingIds = new Set(records(siblingText).map(row => row.id));
	return {
		journalBytes: journal === undefined ? "absent" : journal.content === b.content ? "B" : "changed",
		journalTitle: journal?.title === b.title ? "B" : `changed to ${journal?.title}`,
		managerRecordInB: journal?.content.includes("mine:") ?? false,
		notices: notices.map(notice => ({
			reason: String(notice.reason),
			from: notice.from === file ? "journal" : notice.from,
			to: notice.to === wrote.sibling ? "sibling" : notice.to,
		})),
		siblingHoldsSession: sibling !== undefined && seed.ids.every(id => siblingIds.has(id)),
		siblingHoldsNew: siblingIds.has(wrote.added),
		// The manager's records in the sibling follow A's leaf, one chain (v13, Sol v12 finding 2). `seed.known` holds
		// every record of A, so A's compaction is not counted as the manager's.
		siblingChain: sibling === undefined ? "no sibling" : chainFrom(siblingText, seed.known, seed.leaf),
		siblingMergedB: siblingIds.has(leafB),
		edits: wrote.edited
			? { leaf: siblingText.includes(EDIT_LEAF), shared: siblingText.includes(EDIT_SHARED) }
			: "none",
		flush: wrote.flush,
		close: wrote.close,
	};
}

const SM1_EXPECTED = {
	journalBytes: "B",
	journalTitle: "B",
	managerRecordInB: false,
	notices: [{ reason: "replaced", from: "journal", to: "sibling" }],
	siblingHoldsSession: true,
	siblingHoldsNew: true,
	siblingChain: "from the leaf",
	siblingMergedB: false,
	edits: "none" as "none" | { leaf: boolean; shared: boolean },
	flush: "ok",
	close: "ok",
};

/** SM1's expectation for `first`: the in-place changes of `rewrite` are in the sibling. */
function sm1Expected(first: FirstWrite) {
	return { ...SM1_EXPECTED, edits: first === "rewrite" ? { leaf: true, shared: true } : ("none" as const) };
}

/**
 * What SM1's cut-between arm asserts, where the switch adopted B whole at the load and the manager writes on it
 * (strict from version 13, Sol v12 finding 2): every record of B as B stored it, A's leaf absent, so no branch from it,
 * and the manager's records one chain from B's leaf. No claims-on cell of the cut or whole-stream arm uses it from
 * version 13: there the session leaves the journal as `replaced`, with claims as without.
 */
async function sm1ChainResult(
	db: LeaseDb,
	file: string,
	b: { content: string; title: string | null },
	leafA: string,
	leafB: string,
	notices: SessionPersistenceNotice[],
	wrote: { added: string; flush: string; close: string; sibling: string | undefined },
) {
	const row = await db.row(file);
	const journal = row?.content ?? "";
	const byId = new Map(records(journal).map(record => [record.id as string, record] as const));
	const ofB = records(b.content);
	const changed = ofB.filter(record => !Bun.deepEquals(byId.get(record.id as string), record));
	return {
		file: wrote.sibling === file ? "journal" : "another",
		notices: notices.map(notice => String(notice.reason)),
		bChanged: changed.map(record => record.id as string),
		aLeaf: byId.has(leafA) ? "present" : "absent",
		chain: chainFrom(journal, new Set(ofB.map(record => record.id as string)), leafB),
		mineInJournal: byId.has(wrote.added),
		title: row?.title === b.title ? "B's" : row?.title === "mine: a title set after B" ? "mine" : `${row?.title}`,
		flush: wrote.flush,
		close: wrote.close,
	};
}

function sm1ChainExpected(first: FirstWrite) {
	return {
		file: "journal",
		notices: [] as string[],
		bChanged: [] as string[],
		aLeaf: "absent",
		chain: "from the leaf",
		mineInJournal: true,
		title: first === "title" ? "mine" : "B's",
		flush: "ok",
		close: "ok",
	};
}

const SM3_ARMS = {
	a: "no other write, the cleanup removes the row",
	b: "a second store appends before the cleanup's read, the row and the turn stay",
	c: "a second store appends between the cleanup's read and its delete, the row and the turn stay",
} as const;

const SM3_EXPECTED = {
	a: { status: "owned-elsewhere", created: true, peer: "none", row: "absent", other: "kept" },
	b: {
		status: "owned-elsewhere",
		created: true,
		peer: "before the cleanup's read",
		row: "kept with the turn",
		other: "kept",
	},
	c: { status: "owned-elsewhere", created: true, peer: "before the delete", row: "kept with the turn", other: "kept" },
} as const;

const SM4_EXPECTED = { moved: true, write: "ok", row: "written" } as const;

/** A second store's append of one turn to `file`: its length and its tag change. */
async function peerAppend(writer: SqlSessionStorage, file: string, text: string, parentId: string | null = null) {
	await writer.refresh({ paths: [file] });
	const append = writer.openWriter(file);
	await append.append(
		`${JSON.stringify({ type: "message", id: "peer0001", parentId, timestamp: "2026-12-05T00:00:09.000Z", message: userTurn(text) })}\n`,
	);
	await append.close();
	await writer.drain();
	expect((await writer.readText(file)).includes(text)).toBe(true);
}

/**
 * A whole write of `file`'s stored text and one more turn through `store`, its base `file`'s current size (no tag),
 * made for `owner` (`pinOwner`, 4.4: the write sends that owner's pin of `file`, if it holds one, as its base):
 * `ok` or `refused`, and whether the row then holds it. The store's listing is refreshed first, so only a pin can
 * refuse it.
 */
async function writeAtCurrentSize(db: LeaseDb, store: SqlSessionStorage, file: string, owner?: object) {
	const current = (await db.row(file))!;
	const next = `${current.content}${JSON.stringify({ type: "message", id: "late0001", parentId: "peer0001", timestamp: "2026-12-05T00:00:10.000Z", message: userTurn("a write at P's current size") })}\n`;
	await store.refresh({ paths: [file] });
	const write = await (async () => {
		await store.writeTextAtomic(file, next, { expectedSize: current.byteLen, pinOwner: owner });
		await store.drain();
	})().then(
		() => "ok",
		(error: unknown) =>
			error instanceof SessionWriteConflictError
				? "refused"
				: error instanceof Error
					? `${error.name}: ${error.message}`
					: String(error),
	);
	const after = await db.row(file);
	return {
		write,
		row: after?.content === next ? "written" : after?.content === current.content ? "unchanged" : "changed",
	};
}

/** The init-from-cut member's chunked read that also names the stored head (`SessionStorage.readChunksWithHead`). */
type ChunksWithHead = (
	path: string,
	fromByte: number,
	headBytes: number,
) => AsyncIterable<Uint8Array | { readonly head?: Uint8Array }>;

/** A storage's chunked read (`SessionStorage.readChunks`): with the `"stored"` view, a start record, then stored bytes. */
type ChunksRead = (
	path: string,
	fromByte?: number,
	view?: "stored",
	maxBytes?: number,
) => AsyncIterable<Uint8Array | { readonly journalRevision?: unknown }>;

/** The older turn before the cut that B edits in place in `prefix=edited`: the same id and byte length (Sol S-04). */
const PREFIX_ORIGINAL = '"content":"start"';
const PREFIX_EDITED = '"content":"stop!"';

/**
 * When B commits in the cut arm. `"after the last read"`: after the last read of the file the switch makes before it
 * adopts A, the read of the entries before the cut where the build reads them at the load (`history A` in the log),
 * else once the switch returns, which no read of the file followed. `"before the history read"`: as the read of the
 * entries before the cut starts, after the verification; a build that makes no such read gets B once the switch
 * returns.
 *
 * Member head 2e4b4ff7: the switch verifies its read by one statement, `readStoredCover` (`verified` in the log), not
 * by a second read with head; unit S then reads the row's revision (`readStoredRevision`), which is not logged.
 */
type CutSchedule = "after the last read" | "before the history read";

/** A switch logs the schedule of a cut arm cell; these are the two the "after the last read" schedule allows. */
const AFTER_LAST_READ_SCHEDULES = [
	["read A", "verified", "history A", "committed B", "adopted"],
	["read A", "verified", "adopted", "committed B"],
];

/** What the cut arm with B between the verification read and the history read asserts: the switch adopts B whole. */
const CUT_BETWEEN_EXPECTED = { adopted: "B", olderTurn: "B's", ...sm1ChainExpected("append") };

/**
 * The cut arm's stimulus: a session seeded over 1 MiB with a compaction (A), B made from it (with `prefix: "edited"`,
 * B also changes the older turn `start` to `stop!` in place), and a switch into A through a store whose reads of the
 * file are logged in `observed` (`read A|B`: a read with head; `history A|B`: a read of the stored bytes before the
 * cut) and commit B by `schedule`.
 */
async function cutSwitch(
	db: LeaseDb,
	claims: boolean,
	size: "same" | "other",
	prefix: "same" | "edited",
	schedule: CutSchedule,
) {
	const writer = await db.open({ claims: false });
	const projectA = db.dir.join("project-a");
	const projectB = db.dir.join("project-b");
	fs.mkdirSync(projectA, { recursive: true });
	fs.mkdirSync(projectB, { recursive: true });
	const sessionDir = db.dir.join("sessions");
	const { file, leaf: leafA } = await seedCut(writer, projectA, sessionDir);
	const a = (await db.row(file))!;
	const seedIds = entryIds(a.content);
	expect(a.content).toContain(PREFIX_ORIGINAL);
	const edited = prefix === "edited" ? a.content.replace(PREFIX_ORIGINAL, PREFIX_EDITED) : a.content;
	const b = replacement(edited.replace(projectA, projectB), leafA, "the last answer", "the next answer", size);
	expect(b.text.includes(PREFIX_EDITED)).toBe(prefix === "edited");
	const store = await db.open(storeOptions(claims));
	const observed: string[] = [];
	let committed = false;
	const commitB = async () => {
		if (committed) return;
		committed = true;
		await writer.writeText(file, b.text);
		await writer.drain();
		observed.push("committed B");
	};
	let loading = true;
	let headReads = 0;
	let verified = false;
	const withCover = store as unknown as { readStoredCover?: (...args: unknown[]) => Promise<unknown> };
	const realCover = withCover.readStoredCover?.bind(store);
	if (!realCover) throw new Error("this base has no readStoredCover: the cut arm runs on member head 2e4b4ff7 only");
	Object.defineProperty(store, "readStoredCover", {
		configurable: true,
		value: async (target: string, ...rest: unknown[]) => {
			try {
				return await realCover(target, ...rest);
			} finally {
				if (target === file && loading) {
					verified = true;
					observed.push("verified");
				}
			}
		},
	});
	const withHead = store as unknown as { readChunksWithHead?: ChunksWithHead };
	const realHeadRead = withHead.readChunksWithHead?.bind(store);
	if (!realHeadRead) throw new Error("this base has no readChunksWithHead: the cut arm runs on the member only");
	Object.defineProperty(store, "readChunksWithHead", {
		configurable: true,
		value: async function* (target: string, from: number, head: number) {
			const index = target === file ? ++headReads : 0;
			for await (const item of realHeadRead(target, from, head)) {
				if (index && !(item instanceof Uint8Array)) {
					observed.push(`read ${Buffer.from(item.head ?? new Uint8Array()).includes(projectA) ? "A" : "B"}`);
				}
				yield item;
			}
		},
	});
	const realChunks = (store.readChunks as unknown as ChunksRead).bind(store);
	Object.defineProperty(store, "readChunks", {
		configurable: true,
		value: async function* (target: string, from?: number, view?: "stored", maxBytes?: number) {
			// A read of the stored bytes from the start up to a limit, after the verification: the entries before the cut.
			const history = target === file && verified && !from && view === "stored" && maxBytes !== undefined;
			let logged = false;
			if (history && loading && schedule === "before the history read") await commitB();
			try {
				for await (const item of realChunks(target, from, view, maxBytes)) {
					if (history && !logged && item instanceof Uint8Array) {
						logged = true;
						observed.push(`history ${Buffer.from(item).includes(projectA) ? "A" : "B"}`);
					}
					yield item;
				}
			} finally {
				if (history && loading && schedule === "after the last read") await commitB();
			}
		},
	});
	const manager = SessionManager.create(projectA, sessionDir, store, { suppressBreadcrumb: true });
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	await manager.setSessionFile(file, { admit: true } as unknown as Parameters<SessionManager["setSessionFile"]>[1]);
	loading = false;
	observed.push("adopted");
	// Either schedule on a build that read nothing of the file after the verification: B commits once the switch returns.
	await commitB();
	const stored = (await db.row(file))!;
	expect(stored.content).toBe(b.text);
	const adopted = manager.getLeafId() === leafA ? "A" : manager.getLeafId() === b.leafB ? "B" : "unknown";
	return {
		file,
		leafA,
		seedIds,
		known: recordIds(a.content),
		b,
		store,
		manager,
		notices,
		observed,
		stored,
		adopted,
	};
}

/**
 * Over the 8 MiB streaming threshold with no compaction, so a switch reads it whole as one stored stream; no title.
 * The appends store it in many parts; the whole-stream arm then stores it whole once, so that a later store of its
 * exact bytes keeps the stored parts and the cover the member's verification compares, and moves only the tag.
 */
async function seedStreamed(writer: SqlSessionStorage, cwd: string, sessionDir: string) {
	const manager = SessionManager.create(cwd, sessionDir, writer, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage(userTurn("start"));
	const block = "w".repeat(256 * KiB);
	for (let n = 0; n < 36; n++) {
		manager.appendMessage(n % 2 === 0 ? userTurn(`${n} ${block}`) : reply(`${n} ${block}`));
	}
	manager.appendMessage(userTurn("the last request"));
	const leaf = manager.appendMessage(reply("the last answer"));
	const file = manager.getSessionFile()!;
	await manager.close();
	await writer.drain();
	return { file, leaf };
}

/** The row's revision where the build reads one (`readStoredRevision`, unit S), for the log and the setup checks. */
async function storedRevision(store: SqlSessionStorage, file: string): Promise<string | undefined> {
	if (!("readStoredRevision" in store) || typeof store.readStoredRevision !== "function") return undefined;
	return JSON.stringify(await store.readStoredRevision(file));
}

// `SQLREV_CLAIMS=off` runs the claims-off cells only, as on MySQL 5.7, where the store claims no session.
const CLAIMS: readonly boolean[] = process.env.SQLREV_CLAIMS === "off" ? [false] : [false, true];

function storeOptions(claims: boolean) {
	return claims ? { lease: STILL } : { claims: false };
}

/** The SM1 claim arm runs only where the store claims sessions. */
const CLAIM_ROWS = ROWS.has("SM1claim") && CLAIMS.includes(true);

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url || !ROWS.has("SM1"))(`SM1 whole read (${adapter})`, () => {
		for (const claims of CLAIMS) {
			for (const size of ["same", "other"] as const) {
				for (const first of ["append", "title", "rewrite", "drop"] as const) {
					it(`SM1 whole ${adapter} claims=${claims} B=${size} first=${first}`, async () => {
						await using db = await openLeaseDb(adapter, url!);
						const writer = await db.open({ claims: false });
						const cwd = db.dir.join("project");
						fs.mkdirSync(cwd, { recursive: true });
						const sessionDir = db.dir.join("sessions", "project");
						const { file, leaf: leafA } = await seedWhole(writer, cwd, sessionDir);
						const a = (await db.row(file))!;
						const seedIds = entryIds(a.content);
						expect(seedIds).toContain(leafA);
						const store = await db.open(storeOptions(claims));
						const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
						const notices: SessionPersistenceNotice[] = [];
						manager.onPersistenceNotice(notice => notices.push(notice));
						if (claims) await manager.claimOpenedSession();
						expect(manager.getLeafId()).toBe(leafA);
						// The load's read returned (open adopted A); now a second store publishes B.
						const b = replacement(a.content, leafA, "the last request", "the next request", size);
						await writer.writeText(file, b.text);
						await writer.drain();
						const stored = (await db.row(file))!;
						expect(stored.content).toBe(b.text);
						const wrote = await writeAfterB(manager, first);
						await store.drain().catch(() => undefined);
						const result = await sm1Result(
							db,
							file,
							stored,
							{ ids: seedIds, leaf: leafA, known: recordIds(a.content) },
							b.leafB,
							notices,
							wrote,
						);
						console.log(
							"SM1",
							JSON.stringify({ adapter, claims, size, first, firstOutcome: wrote.firstOutcome, result }),
						);
						expect(result).toEqual(sm1Expected(first));
					}, 120_000);
				}
			}
		}
	});

	describe.skipIf(!url || !ROWS.has("SM1ctl"))(`SM1 control (${adapter})`, () => {
		for (const claims of CLAIMS) {
			it(`SM1 control ${adapter} claims=${claims}: no change after the read, the manager writes the journal`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const sessionDir = db.dir.join("sessions", "project");
				const { file, leaf: leafA } = await seedWhole(writer, cwd, sessionDir);
				const store = await db.open(storeOptions(claims));
				const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				if (claims) await manager.claimOpenedSession();
				const added = manager.appendMessage(userTurn("mine: a turn with nothing changed"));
				const flush = await outcome(manager.flush());
				await manager.setSessionName("mine: a later title", "user");
				const close = await outcome(manager.close());
				const journal = lines((await db.row(file))?.content ?? "");
				expect({
					flush,
					close,
					notices: notices.length,
					file: manager.getSessionFile() === file,
					parent: journal.find(row => row.id === added)?.parentId,
					title: (await db.row(file))?.title,
				}).toEqual({
					flush: "ok",
					close: "ok",
					notices: 0,
					file: true,
					parent: leafA,
					title: "mine: a later title",
				});
			}, 120_000);
		}
	});

	// The claim arm (v13, init-from-cut round 21): B commits after the open adopted A and before the claim, and the
	// manager then closes with no write of its own. The claim's check finds the read gone and the session leaves the
	// journal as `replaced` there (5.1), so A's body goes to a sibling though no write follows. `B=none` is the control:
	// the session stays. The drain after close has no catch: a pin the claim settled leaves no failure to report.
	describe.skipIf(!url || !CLAIM_ROWS)(`SM1 claim, no write after it (${adapter})`, () => {
		for (const size of ["same", "other", "none"] as const) {
			it(`SM1 claim ${adapter} B=${size}: a claim after B leaves the journal with no write after it`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const sessionDir = db.dir.join("sessions", "project");
				const { file, leaf: leafA } = await seedWhole(writer, cwd, sessionDir);
				const a = (await db.row(file))!;
				const store = await db.open(storeOptions(true));
				const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				expect(manager.getLeafId()).toBe(leafA);
				const b =
					size === "none"
						? undefined
						: replacement(a.content, leafA, "the last request", "the next request", size);
				if (b) {
					await writer.writeText(file, b.text);
					await writer.drain();
					expect((await db.row(file))?.content).toBe(b.text);
				}
				const claimed = await outcome(manager.claimOpenedSession());
				const sibling = manager.getSessionFile();
				const close = await outcome(manager.close());
				const drained = await outcome(store.drain());
				const journal = await db.row(file);
				const siblingText = sibling && sibling !== file ? ((await db.row(sibling))?.content ?? "") : "";
				const siblingIds = new Set(records(siblingText).map(row => row.id));
				const result = {
					claimed,
					close,
					drained,
					notices: notices.map(notice => ({
						reason: String(notice.reason),
						from: notice.from === file ? "journal" : notice.from,
						to: notice.to === sibling ? "sibling" : notice.to,
					})),
					left: sibling !== file,
					journal: journal?.content === (b?.text ?? a.content) ? (b ? "B" : "A") : "changed",
					siblingHoldsSession: siblingText !== "" && entryIds(a.content).every(id => siblingIds.has(id)),
					siblingMergedB: b !== undefined && siblingIds.has(b.leafB),
				};
				console.log("SM1claim", JSON.stringify({ adapter, size, result }));
				expect(result).toEqual({
					claimed: "ok",
					close: "ok",
					drained: "ok",
					notices: b ? [{ reason: "replaced", from: "journal", to: "sibling" }] : [],
					left: b !== undefined,
					journal: b ? "B" : "A",
					siblingHoldsSession: b !== undefined,
					siblingMergedB: false,
				});
			}, 120_000);
		}
	});

	// The cut arm: B commits after the last read of the file the switch makes before it adopts A (the 6955 probe's
	// stimulus, moved past the read of the entries before the cut where the build makes it at the load).
	// `prefix=edited`: B also edits an older turn before the cut in place (same id, same byte length): the sibling
	// must hold the turn as A held it, not as B does (S-04).
	describe.skipIf(!url || !ROWS.has("SM1cut"))(`SM1 cut, member composition (${adapter})`, () => {
		for (const claims of CLAIMS) {
			for (const size of ["same", "other"] as const) {
				for (const first of ["append", "title", "rewrite", "drop"] as const) {
					for (const prefix of ["same", "edited"] as const) {
						const name = `SM1 cut ${adapter} claims=${claims} B=${size} first=${first}`;
						it(
							prefix === "edited" ? `${name} prefix=edited` : name,
							async () => {
								await using db = await openLeaseDb(adapter, url!);
								const cut = await cutSwitch(db, claims, size, prefix, "after the last read");
								// The schedule: every read of the file the switch made read A, and B committed after the last.
								const end = Math.max(cut.observed.indexOf("committed B"), cut.observed.indexOf("adopted"));
								expect(AFTER_LAST_READ_SCHEDULES).toContainEqual(cut.observed.slice(0, end + 1));
								const wrote = await writeAfterB(cut.manager, first);
								await cut.store.drain().catch(() => undefined);
								// Claims on or off (version 13, owner decision on Anth v12 F1): the session leaves the journal as
								// `replaced` with nothing merged into it; with claims, S's pin wins over the claim's read again.
								const result = await sm1Result(
									db,
									cut.file,
									cut.stored,
									{ ids: cut.seedIds, leaf: cut.leafA, known: cut.known },
									cut.b.leafB,
									cut.notices,
									wrote,
								);
								const sibling =
									wrote.sibling && wrote.sibling !== cut.file
										? (await db.row(wrote.sibling))?.content
										: undefined;
								const olderTurn = {
									original: sibling?.includes(PREFIX_ORIGINAL) ?? false,
									peer: sibling?.includes(PREFIX_EDITED) ?? false,
								};
								const { adopted, observed } = cut;
								console.log(
									"SM1cut",
									JSON.stringify({
										adapter,
										claims,
										size,
										first,
										prefix,
										adopted,
										observed,
										firstOutcome: wrote.firstOutcome,
										result,
										olderTurn,
									}),
								);
								expect({ ...result, olderTurn }).toEqual({
									...sm1Expected(first),
									olderTurn: { original: true, peer: false },
								});
							},
							240_000,
						);
					}
				}
			}
		}
	});

	// The cut arm with B committed between the verification and the read of the entries before the cut, which also
	// edits an older turn in place: the read before the cut is of B's revision, not of the one verified, so the switch
	// reads again and adopts B whole, and the manager writes after B's leaf, B's older turn in its entries.
	describe.skipIf(!url || !ROWS.has("SM1cut"))(`SM1 cut, B before the history read (${adapter})`, () => {
		for (const claims of CLAIMS) {
			it(`SM1 cut-between ${adapter} claims=${claims} prefix=edited`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const cut = await cutSwitch(db, claims, "same", "edited", "before the history read");
				// B committed after the switch verified A's read (2e4b4ff7: one `readStoredCover`).
				expect(cut.observed.slice(0, 2)).toEqual(["read A", "verified"]);
				expect(cut.observed.indexOf("committed B")).toBeGreaterThan(1);
				const added = cut.manager.appendMessage(userTurn("mine: a turn written after B"));
				const flush = await outcome(cut.manager.flush());
				const sessionFile = cut.manager.getSessionFile();
				const close = await outcome(cut.manager.close());
				await cut.store.drain().catch(() => undefined);
				const journal = (await db.row(cut.file))?.content ?? "";
				// Version 13 (decision 2): strict here alone: B's records as stored, no branch from A's leaf, one chain.
				const chained = await sm1ChainResult(db, cut.file, cut.stored, cut.leafA, cut.b.leafB, cut.notices, {
					added,
					flush,
					close,
					sibling: sessionFile,
				});
				const result = {
					adopted: cut.adopted,
					olderTurn: journal.includes(PREFIX_EDITED) && !journal.includes(PREFIX_ORIGINAL) ? "B's" : "A's or none",
					...chained,
				};
				console.log("SM1cut-between", JSON.stringify({ adapter, claims, observed: cut.observed, result }));
				expect(result).toEqual(CUT_BETWEEN_EXPECTED);
			}, 240_000);
		}
	});

	// Finding 10: a session over the streaming threshold with no compaction is read whole as one stored stream. Member
	// head 2e4b4ff7 verifies the read by one statement (`readStoredCover`, `proof.kind === "cover"`), not by a second
	// stream's fingerprint. `rewrite=exact`: a second store stores A's exact bytes between the load's read and the
	// verification, which moves the row's tag and keeps the cover, so only a revision check finds that the path no
	// longer holds the revision the load read: unit S's check (`readStoredRevision`) makes the switch read again and
	// adopt the new read with its revision. `B=after`: B commits after the last verification; the first write is refused
	// and leaves (SM1's expectations). `B=none`: nothing changes after the verification; the manager writes the journal
	// (SM1 control's expectations).
	describe.skipIf(!url || !ROWS.has("SM1cut"))(`SM1 whole-stream verification (${adapter})`, () => {
		for (const claims of CLAIMS) {
			for (const [rewrite, after] of [
				["none", true],
				["exact", true],
				["exact", false],
			] as const) {
				it(`SM1 whole-stream ${adapter} claims=${claims} rewrite=${rewrite} B=${after ? "after" : "none"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const writer = await db.open({ claims: false });
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const sessionDir = db.dir.join("sessions", "project");
					const { file, leaf: leafA } = await seedStreamed(writer, cwd, sessionDir);
					// Store the seed whole once: the exact store below then keeps every stored part, and so the member's cover,
					// and moves only the tag, the case only unit S's revision check (`#storedRevisionIs`) finds.
					await writer.writeText(file, (await db.row(file))!.content);
					await writer.drain();
					const a = (await db.row(file))!;
					expect(a.byteLen).toBeGreaterThan(8 * 1024 * 1024);
					expect(a.content).not.toContain('"type":"compaction"');
					const seedIds = entryIds(a.content);
					const b = replacement(a.content, leafA, "the last request", "the next request", "same");
					const store = await db.open(storeOptions(claims));
					const observed: string[] = [];
					const tags: { before?: string; rewritten?: string } = {};
					let loading = true;
					let wholeReads = 0;
					let verifiedAt = -1;
					let loadRevision: { size?: unknown; tag?: unknown } | undefined;
					let committed = false;
					const commitB = async () => {
						if (committed || !after) return;
						committed = true;
						await writer.writeText(file, b.text);
						await writer.drain();
						observed.push("committed B");
					};
					// Member head 2e4b4ff7: the verification is one `readStoredCover` statement; unit S then reads the row's
					// revision (`readStoredRevision`). B commits after the last of them, before the adoption; a build that
					// reads no revision there gets B once the switch returns.
					const realCover = (
						store as unknown as { readStoredCover?: (...args: unknown[]) => Promise<unknown> }
					).readStoredCover?.bind(store);
					if (!realCover)
						throw new Error("this base has no readStoredCover: the arm runs on member head 2e4b4ff7 only");
					Object.defineProperty(store, "readStoredCover", {
						configurable: true,
						value: async (target: string, ...rest: unknown[]) => {
							try {
								return await realCover(target, ...rest);
							} finally {
								if (target === file && loading) {
									observed.push("verification read");
									verifiedAt = observed.length;
								}
							}
						},
					});
					const realRevision = (
						store as unknown as { readStoredRevision?: (path: string) => Promise<unknown> }
					).readStoredRevision?.bind(store);
					if (realRevision) {
						Object.defineProperty(store, "readStoredRevision", {
							configurable: true,
							value: async (target: string) => {
								const answer = (await realRevision(target)) as { size?: unknown; tag?: unknown } | undefined;
								// Right after a verification, the row still holds the revision the load read started on: the
								// switch adopts that read, so B commits after its last check.
								const holds = answer?.size === loadRevision?.size && answer?.tag === loadRevision?.tag;
								if (target === file && loading && verifiedAt === observed.length && holds) await commitB();
								return answer;
							},
						});
					}
					const realChunks = (store.readChunks as unknown as ChunksRead).bind(store);
					Object.defineProperty(store, "readChunks", {
						configurable: true,
						value: async function* (target: string, from?: number, view?: "stored", maxBytes?: number) {
							// A whole stored read of the file while the switch loads: the load's read, then its verification.
							const whole = loading && target === file && !from && view === "stored" && maxBytes === undefined;
							const index = whole ? ++wholeReads : 0;
							try {
								for await (const item of realChunks(target, from, view, maxBytes)) {
									if (index && !(item instanceof Uint8Array)) {
										loadRevision = (item as { journalRevision?: { size?: unknown; tag?: unknown } })
											.journalRevision;
									}
									yield item;
								}
							} finally {
								if (index >= 1) observed.push("load read");
								if (index === 1) {
									if (rewrite === "exact") {
										tags.before = await storedRevision(writer, file);
										await writer.writeText(file, a.content);
										await writer.drain();
										tags.rewritten = await storedRevision(writer, file);
										observed.push("stored A's bytes again");
									}
								}
							}
						},
					});
					const manager = SessionManager.create(cwd, sessionDir, store, { suppressBreadcrumb: true });
					const notices: SessionPersistenceNotice[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice));
					await manager.setSessionFile(file);
					loading = false;
					observed.push("adopted");
					await commitB();
					// The load read, the exact store after it, the verification; a build that holds the read to its revision
					// reads again after the exact store (2e4b4ff7 with unit S), and B commits after the last verification.
					expect(observed.slice(0, rewrite === "exact" ? 3 : 2)).toEqual([
						"load read",
						...(rewrite === "exact" ? ["stored A's bytes again"] : []),
						"verification read",
					]);
					if (after) {
						expect(observed.lastIndexOf("committed B")).toBeGreaterThan(
							observed.lastIndexOf("verification read"),
						);
					}
					// The exact store moved the tag where the build reads one (unit S), and kept the bytes.
					if (rewrite === "exact" && tags.before !== undefined) expect(tags.rewritten).not.toBe(tags.before);
					expect(manager.getLeafId()).toBe(leafA);
					if (after) {
						const stored = (await db.row(file))!;
						expect(stored.content).toBe(b.text);
						const wrote = await writeAfterB(manager, "append");
						await store.drain().catch(() => undefined);
						// Claims on or off (version 13): replaced, nothing merged; with claims, S's pin wins over the read again.
						const result = await sm1Result(
							db,
							file,
							stored,
							{ ids: seedIds, leaf: leafA, known: recordIds(a.content) },
							b.leafB,
							notices,
							wrote,
						);
						console.log(
							"SM1whole-stream",
							JSON.stringify({ adapter, claims, rewrite, after, observed, tags, result }),
						);
						expect(result).toEqual(sm1Expected("append"));
						return;
					}
					expect((await db.row(file))?.content).toBe(a.content);
					const added = manager.appendMessage(
						userTurn("mine: a turn with nothing changed after the verification"),
					);
					const flush = await outcome(manager.flush());
					const sessionFile = manager.getSessionFile();
					const close = await outcome(manager.close());
					await store.drain().catch(() => undefined);
					const journal = lines((await db.row(file))?.content ?? "");
					const result = {
						flush,
						close,
						notices: notices.map(notice => String(notice.reason)),
						file: sessionFile === file ? "journal" : "another",
						parent: journal.find(row => row.id === added)?.parentId === leafA ? "A's leaf" : "another",
					};
					console.log(
						"SM1whole-stream",
						JSON.stringify({ adapter, claims, rewrite, after, observed, tags, result }),
					);
					expect(result).toEqual({ flush: "ok", close: "ok", notices: [], file: "journal", parent: "A's leaf" });
				}, 240_000);
			}
		}
	});

	// SM2: claims off. The drop of the manager that holds the journal deletes only the revision it holds.
	describe.skipIf(!url || !ROWS.has("SM2"))(`SM2 held drop (${adapter})`, () => {
		for (const arm of [
			"arm i: own write first, then a turn",
			"arm ii: a turn before any own write",
			"arm iii: an equal-length change before any own write",
		] as const) {
			it(`SM2 ${adapter} ${arm}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const file = db.dir.join("sessions", "project", "active.jsonl");
				const original = transcript(Bun.randomUUIDv7(), "the seed turn", db.dir.path());
				await writer.writeText(file, original);
				await writer.drain();
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				let mark: string;
				try {
					if (arm === "arm i: own write first, then a turn") {
						manager.appendMessage(userTurn("mine: the manager's own turn"));
						await manager.flush();
					}
					if (arm === "arm iii: an equal-length change before any own write") {
						const changed = original.replace("the seed turn", "the peer turn");
						expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));
						await writer.writeText(file, changed);
						await writer.drain();
						mark = "the peer turn";
					} else {
						mark = "a peer turn appended to the held journal";
						await writer.refresh({ paths: [file] });
						const append = writer.openWriter(file);
						await append.append(
							`${JSON.stringify({ type: "message", id: "peer0001", parentId: "m1", timestamp: "2026-11-17T00:00:09.000Z", message: userTurn(mark) })}\n`,
						);
						await append.close();
						await writer.drain();
					}
					const before = (await db.row(file))!;
					expect(before.content).toContain(mark);
					const drop = await manager.dropSession(file).then(
						() => "deleted",
						(error: unknown) => (error instanceof SessionWriteConflictError ? "refused" : String(error)),
					);
					const afterDrop = await db.row(file);
					const close = await outcome(manager.close());
					const afterClose = await db.row(file);
					const result = {
						drop,
						afterDrop: afterDrop === undefined ? "absent" : afterDrop.content.includes(mark) ? "kept" : "changed",
						afterClose:
							afterClose === undefined ? "absent" : afterClose.content.includes(mark) ? "kept" : "changed",
						close,
					};
					console.log("SM2", JSON.stringify({ adapter, arm, result }));
					expect(result).toEqual({ drop: "refused", afterDrop: "kept", afterClose: "kept", close: "ok" });
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	describe.skipIf(!url || !ROWS.has("SM2ctl"))(`SM2 control (${adapter})`, () => {
		for (const arm of ["no own write", "after own write"] as const) {
			it(`SM2 control ${adapter} ${arm}: nothing changed, the drop deletes`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const file = db.dir.join("sessions", "project", "active.jsonl");
				await writer.writeText(file, transcript(Bun.randomUUIDv7(), "the seed turn", db.dir.path()));
				await writer.drain();
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				try {
					if (arm === "after own write") {
						manager.appendMessage(userTurn("mine: the manager's own turn"));
						await manager.flush();
					}
					const drop = await outcome(manager.dropSession(file));
					expect({ drop, row: await db.row(file) }).toEqual({ drop: "ok", row: undefined });
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});

	// SM3: claims off. createWithSessionId withdraws when another session names its id; its cleanup removes the row only
	// while the row holds what the creation wrote (5.3). The created path is taken from the creation's own write, so the
	// row is read whether or not the cleanup deletes.
	describe.skipIf(!url || !ROWS.has("SM3"))(`SM3 creation cleanup (${adapter})`, () => {
		for (const arm of ["a", "b", "c"] as const) {
			it(`SM3 ${adapter} arm ${arm}: ${SM3_ARMS[arm]}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const store = await db.open({ claims: false });
				const writer = await db.open({ claims: false });
				const previous = defaultSessionStorage();
				setDefaultSessionStorage(store);
				try {
					const id = "01a1f800-0000-7000-8000-0000000000a1";
					const cwd = db.dir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const sessionDir = db.dir.join("sessions", "project");
					const other = path.join(sessionDir, `2026-12-05T00-00-00-001Z_${id}.jsonl`);
					await writer.writeText(other, transcript(id, "another launch's session", cwd));
					await writer.drain();
					await store.refresh({ dirs: [sessionDir] });
					const mark = "a peer turn appended to the created row";
					const events: string[] = [];
					let created: string | undefined;
					let checked = false;
					let peer = "none";
					const append = async (at: string) => {
						peer = at;
						await peerAppend(writer, created!, mark);
						events.push(`peer appended ${at}`);
					};
					// The creation's write names the created path.
					const realWrite = store.writeTextAtomic.bind(store);
					Object.defineProperty(store, "writeTextAtomic", {
						configurable: true,
						value: async (...args: Parameters<typeof realWrite>) => {
							const written = await realWrite(...args);
							if (created === undefined && args[0] !== other && args[0].endsWith(`_${id}.jsonl`)) {
								created = args[0];
								events.push("created");
							}
							return written;
						},
					});
					// The look for another session naming the id comes right before the cleanup.
					const realFind = (store as unknown as { findPathsById?: (...args: unknown[]) => Promise<unknown> })
						.findPathsById;
					if (realFind) {
						Object.defineProperty(store, "findPathsById", {
							configurable: true,
							value: async (...args: unknown[]) => {
								const rows = await realFind.apply(store, args);
								if (created !== undefined && !checked) {
									checked = true;
									events.push("id check");
								}
								return rows;
							},
						});
					}
					// Arm b's barrier: the cleanup's read of the created row (S reads it; E9 does not).
					const realRead = store.readText.bind(store) as unknown as (
						file: string,
						view?: "stored",
					) => Promise<unknown>;
					Object.defineProperty(store, "readText", {
						configurable: true,
						value: async (file: string, view?: "stored") => {
							if (checked && file === created && view === "stored") {
								events.push("cleanup read");
								if (arm === "b" && peer === "none") await append("before the cleanup's read");
							}
							return realRead(file, view);
						},
					});
					// Arm c's barrier, and arm b's on a build with no read: the cleanup's delete of the created row.
					const realDelete = store.deleteSessionWithArtifacts.bind(store);
					Object.defineProperty(store, "deleteSessionWithArtifacts", {
						configurable: true,
						value: async (...args: Parameters<typeof realDelete>) => {
							if (created !== undefined && args[0] === created) {
								events.push("delete");
								if (arm !== "a" && peer === "none") await append("before the delete");
							}
							return realDelete(...args);
						},
					});
					const creation = await SessionManager.createWithSessionId(cwd, sessionDir, id, async () => false);
					if (creation.status === "created") await creation.manager.close();
					const kept = created === undefined ? undefined : await db.row(created);
					const result = {
						status: creation.status,
						created: created !== undefined,
						peer,
						row: kept === undefined ? "absent" : kept.content.includes(mark) ? "kept with the turn" : "kept",
						other: (await db.row(other)) === undefined ? "absent" : "kept",
					};
					console.log("SM3", JSON.stringify({ adapter, arm, events, result }));
					expect(result).toEqual(SM3_EXPECTED[arm]);
				} finally {
					setDefaultSessionStorage(previous);
				}
			}, 120_000);
		}
	});

	// SM4: a manager loads P (its read pins P for that manager); a second store appends a turn to P; the manager changes
	// file; then a write to P through the same storage instance for the manager (`pinOwner: manager`), with P's current
	// size as its base, lands (4.4). The control changes no file, so the manager's pin still holds and the same write is
	// refused: the probe can see a pin left behind. A write with no owner sends no pin (4.4), so it could not see one.
	for (const control of [false, true]) {
		const row = control ? "SM4ctl" : "SM4";
		describe.skipIf(!url || !ROWS.has(row))(`${row} the pin goes with the file (${adapter})`, () => {
			for (const claims of CLAIMS) {
				for (const arm of control ? (["no change of file"] as const) : (["new session", "switch"] as const)) {
					it(`${row} ${adapter} claims=${claims} ${arm}`, async () => {
						await using db = await openLeaseDb(adapter, url!);
						const writer = await db.open({ claims: false });
						const cwd = db.dir.join("project");
						fs.mkdirSync(cwd, { recursive: true });
						const sessionDir = db.dir.join("sessions", "project");
						const { file } = await seedWhole(writer, cwd, sessionDir);
						const store = await db.open(storeOptions(claims));
						const manager = await SessionManager.open(file, sessionDir, store, { suppressBreadcrumb: true });
						try {
							if (claims) await manager.claimOpenedSession();
							await peerAppend(writer, file, "a peer turn appended to P");
							if (arm === "new session") await manager.newSession();
							if (arm === "switch") {
								const other = path.join(sessionDir, "switched-to.jsonl");
								await writer.writeText(other, transcript(Bun.randomUUIDv7(), "another session", cwd));
								await writer.drain();
								await manager.setSessionFile(other);
							}
							const moved = manager.getSessionFile() !== file;
							const written = await writeAtCurrentSize(db, store, file, manager);
							const result = { moved, ...written };
							console.log(row, JSON.stringify({ adapter, claims, arm, file: manager.getSessionFile(), result }));
							expect(result).toEqual(
								control ? { moved: false, write: "refused", row: "unchanged" } : SM4_EXPECTED,
							);
						} finally {
							await manager.close().catch(() => undefined);
						}
					}, 120_000);
				}
			}
		});
	}
}

// SM3 arm d (plan review finding S-01): claims off, as arms a, b and c. A peer commits a title update right after the
// creation's first write (its header insert), before the creation goes on. A title keeps `byte_len`, so a second
// publish of the creation's header at that size passes E9's size check and lays the creation's title back over the
// peer's; the cleanup then reads the row as the creation wrote it and deletes it. The barrier is a wrapper of the
// store's `writeTextAtomic`: once the creation's write has returned (committed), the peer's title commits before the
// wrapper returns, on every engine alike. A barrier inside the insert's own transaction would hold the row (on SQLite,
// the database) and so block the peer's update. The created path, its bytes and the barrier come from the wrapper.
const SM3D_TITLE = "a title a peer set right after the creation's insert";

const SM3D_EXPECTED = { status: "owned-elsewhere", row: "kept", bytes: "the creation's", title: SM3D_TITLE } as const;

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url || !ROWS.has("SM3"))(`SM3 creation cleanup, arm d (${adapter})`, () => {
		it(`SM3 ${adapter} arm d: a peer's title right after the creation's insert stays, with the row`, async () => {
			await using db = await openLeaseDb(adapter, url!);
			const store = await db.open({ claims: false });
			const writer = await db.open({ claims: false });
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(store);
			try {
				const id = "01a1f800-0000-7000-8000-0000000000d1";
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const sessionDir = db.dir.join("sessions", "project");
				const other = path.join(sessionDir, `2026-12-05T00-00-00-001Z_${id}.jsonl`);
				await writer.writeText(other, transcript(id, "another launch's session", cwd));
				await writer.drain();
				await store.refresh({ dirs: [sessionDir] });
				const events: string[] = [];
				// What the wrapper saw: the created path, the bytes the creation wrote, the row's title read right after
				// the peer's commit, and the barrier's own failure, if any.
				const barrier: { created?: string; text?: string; titleAfterPeer?: string | null; error?: unknown } = {};
				const realWrite = store.writeTextAtomic.bind(store);
				Object.defineProperty(store, "writeTextAtomic", {
					configurable: true,
					value: async (...args: Parameters<typeof realWrite>) => {
						const [file, text] = args;
						const written = await realWrite(...args);
						if (barrier.created === undefined && file !== other && file.endsWith(`_${id}.jsonl`)) {
							barrier.created = file;
							barrier.text = text;
							events.push("created");
							try {
								await writer.refresh({ paths: [file] });
								await writer.updateSessionTitle(file, {
									title: SM3D_TITLE,
									source: "user",
									updatedAt: "2026-12-05T00:00:09.000Z",
								});
								await writer.drain();
								barrier.titleAfterPeer = (await db.row(file))?.title;
								events.push("peer title");
							} catch (error) {
								barrier.error = error;
							}
						} else if (file === barrier.created) {
							events.push("publish again");
						}
						return written;
					},
				});
				// A whole publish of the created path after the creation's (E9's `ensureOnDisk()`) is logged only.
				const realLines = store.writeLinesAtomic.bind(store);
				Object.defineProperty(store, "writeLinesAtomic", {
					configurable: true,
					value: async (...args: Parameters<typeof realLines>) => {
						if (args[0] === barrier.created) events.push("publish again");
						return realLines(...args);
					},
				});
				const creation = await SessionManager.createWithSessionId(cwd, sessionDir, id, async () => false);
				if (creation.status === "created") await creation.manager.close();
				const { created, text: createdText, titleAfterPeer, error: barrierError } = barrier;
				if (created === undefined || createdText === undefined || titleAfterPeer !== SM3D_TITLE) {
					throw new Error(
						`UNKNOWN: the peer's title did not commit right after the creation's insert (created: ${created}, ` +
							`the row's title after it: ${titleAfterPeer}, barrier error: ${String(barrierError)})`,
					);
				}
				const kept = await db.row(created);
				const result = {
					status: creation.status,
					row: kept === undefined ? "absent" : "kept",
					bytes: kept === undefined ? "none" : kept.content === createdText ? "the creation's" : "other",
					title: kept === undefined ? null : kept.title,
				};
				console.log("SM3", JSON.stringify({ adapter, arm: "d", events, result }));
				expect(result).toEqual(SM3D_EXPECTED);
			} finally {
				setDefaultSessionStorage(previous);
			}
		}, 120_000);
	});
}
