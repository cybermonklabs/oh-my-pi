/**
 * A SQL session store compares the revision a manager read (byte length and the row's tag) before a manager write:
 * SM1 (a write after another store changed the journal the manager read), SM2 (the drop of the journal the manager
 * holds), SM3 (the creation cleanup of `createWithSessionId`), SM4 (a manager's read of a file stops counting once
 * it moves to another file) and MWD (the drop after its drain's refusal waits for the recovery that refusal starts),
 * on SQLite, PostgreSQL and MySQL (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`).
 * Every row asserts the stored rows directly (`LeaseDb.row`) and the refusal or its absence. Each stimulus uses only
 * calls the base store has, so the file runs on the base (where the same-length rows fail) and on this change.
 * No sleep or timer: each race is ordered by a wrapper of the storage call it races, and awaits.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	joinSessionLines,
	SessionWriteConflictError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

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
 * pinned refusal at another site, after which the next write reaches the recovery.
 */
type FirstWrite = "append" | "title" | "rewrite" | "drop";

/** The in-place changes the `rewrite` first write makes: to A's leaf, and to a turn A and B both hold. */
const EDIT_LEAF = "mine: an in-place change to A's leaf";
const EDIT_SHARED = "mine: an in-place change to a turn A and B share";

/** Change two loaded entries in place, as a pruning pass does before `rewriteEntries`. */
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
	const journalIds = recordIds(journal?.content ?? "");
	return {
		journalBytes: journal === undefined ? "absent" : journal.content === b.content ? "B" : "changed",
		journalTitle: journal?.title === b.title ? "B" : `changed to ${journal?.title}`,
		managerRecordInB: journal?.content.includes("mine:") ?? false,
		// Every record of B (its header, entries and leaf) is still in the journal, and whether the manager's new turn is.
		journalHoldsB: [...recordIds(b.content)].every(id => journalIds.has(id)),
		journalHoldsNew: journalIds.has(wrote.added),
		notices: notices.map(notice => ({
			reason: String(notice.reason),
			from: notice.from === file ? "journal" : notice.from,
			to: notice.to === wrote.sibling ? "sibling" : notice.to,
		})),
		siblingHoldsSession: sibling !== undefined && seed.ids.every(id => siblingIds.has(id)),
		siblingHoldsNew: siblingIds.has(wrote.added),
		// The manager's records in the sibling follow A's leaf, one chain. `seed.known` holds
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
	journalHoldsB: true,
	journalHoldsNew: false,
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
 * SM1 where B has another size, the manager's store claims and the first write is not the drop: the size refusal
 * is recovered as it was before this change (the session reads the journal back, keeps B's entries and stores its
 * own there; nothing moves). Only that shape is asserted: the title and the in-place edits follow the recovery's
 * own rules, which this change leaves as they were. A store that claims nothing checks no append's size, so the other
 * store's bytes would stay under the session's writes: there the session leaves ({@link SM1_EXPECTED}).
 */
const SM1_RECOVERED = {
	journalBytes: "changed",
	managerRecordInB: true,
	journalHoldsB: true,
	journalHoldsNew: true,
	notices: [],
	siblingHoldsSession: false,
	siblingHoldsNew: false,
	siblingChain: "no sibling",
	siblingMergedB: false,
	flush: "ok",
	close: "ok",
};

/** Whether SM1's arm is the size refusal the session recovers in place ({@link SM1_RECOVERED}). */
function sm1Recovered(claims: boolean, size: "same" | "other", first: FirstWrite): boolean {
	return claims && size === "other" && first !== "drop";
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

/**
 * Run `then` once, right after the creation's write of session `id` returns: the first whole write (`writeLinesAtomic`
 * or `writeTextAtomic`) of a path named for `id` other than `other`. `createWithSessionId` looks for another session
 * naming the id before it writes and again after, so only a session that appears in between reaches the cleanup. Each
 * later whole write of the created path is pushed to `events` as `publish again`. Returns the created path and bytes.
 */
function onCreation(
	store: SqlSessionStorage,
	id: string,
	other: string,
	events: string[],
	then: (file: string) => Promise<void>,
): { created?: string; text?: string } {
	const seen: { created?: string; text?: string } = {};
	const after = async (file: string, text: string): Promise<void> => {
		if (seen.created === undefined && file !== other && file.endsWith(`_${id}.jsonl`)) {
			seen.created = file;
			seen.text = text;
			events.push("created");
			await then(file);
		} else if (file === seen.created) events.push("publish again");
	};
	const realText = store.writeTextAtomic.bind(store);
	Object.defineProperty(store, "writeTextAtomic", {
		configurable: true,
		value: async (...args: Parameters<typeof realText>) => {
			const written = await realText(...args);
			await after(args[0], args[1]);
			return written;
		},
	});
	const realLines = store.writeLinesAtomic.bind(store);
	Object.defineProperty(store, "writeLinesAtomic", {
		configurable: true,
		value: async (...args: Parameters<typeof realLines>) => {
			const [file, lines, options] = args;
			const all = Array.from(lines);
			await realLines(file, all, options);
			await after(file, joinSessionLines(all));
		},
	});
	return seen;
}

/** Another launch's session of `id` at `other`, written through `writer`. */
async function anotherLaunch(writer: SqlSessionStorage, other: string, id: string, cwd: string): Promise<void> {
	await writer.writeText(other, transcript(id, "another launch's session", cwd));
	await writer.drain();
}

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
 * made for `owner` (`pinOwner`: the write sends that owner's pin of `file`, if it holds one, as its base):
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

const CLAIMS: readonly boolean[] = [false, true];

function storeOptions(claims: boolean) {
	return claims ? { lease: STILL } : { claims: false };
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SM1 whole read (${adapter})`, () => {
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
						if (sm1Recovered(claims, size, first)) {
							const { journalTitle: _title, edits: _edits, ...shape } = result;
							expect(shape).toEqual(SM1_RECOVERED);
						} else {
							expect(result).toEqual(sm1Expected(first));
						}
					}, 120_000);
				}
			}
		}
	});

	describe.skipIf(!url)(`SM1 control (${adapter})`, () => {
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

	// SM2: claims off. The drop of the manager that holds the journal deletes only the revision it holds.
	describe.skipIf(!url)(`SM2 held drop (${adapter})`, () => {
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

		// Arm iv: a turn the manager queued and did not flush when a second store changed the journal. The drop
		// drains it first: the pin refuses it and the session moves to a sibling with its entries. The journal is
		// then the second store's, and the drop deletes nothing of it.
		it(`SM2 ${adapter} arm iv: a turn queued before a peer's change, then the drop`, async () => {
			await using db = await openLeaseDb(adapter, url!);
			const writer = await db.open({ claims: false });
			const file = db.dir.join("sessions", "project", "active.jsonl");
			const original = transcript(Bun.randomUUIDv7(), "the seed turn", db.dir.path());
			await writer.writeText(file, original);
			await writer.drain();
			const store = await db.open({ claims: false });
			const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
			try {
				const changed = original.replace("the seed turn", "the peer turn");
				expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));
				await writer.writeText(file, changed);
				await writer.drain();
				const queued = "mine: a turn queued before the drop";
				manager.appendMessage(userTurn(queued));
				const drop = await manager.dropSession(file).then(
					() => "deleted",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
				const afterDrop = await db.row(file);
				const sibling = manager.getSessionFile();
				const close = await outcome(manager.close());
				const siblingRow = sibling && sibling !== file ? await db.row(sibling) : undefined;
				const result = {
					drop: /^Cannot delete session .*Nothing was deleted\.$/.test(drop) ? "refused" : drop,
					afterDrop: afterDrop === undefined ? "absent" : afterDrop.content === changed ? "the peer's" : "changed",
					close,
					siblingHoldsTurn: siblingRow?.content.includes(queued) ?? false,
				};
				console.log("SM2", JSON.stringify({ adapter, arm: "iv", result }));
				expect(result).toEqual({ drop: "refused", afterDrop: "the peer's", close: "ok", siblingHoldsTurn: true });
			} finally {
				await manager.close().catch(() => undefined);
			}
		}, 120_000);
	});

	describe.skipIf(!url)(`SM2 control (${adapter})`, () => {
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
	// while the row holds what the creation wrote. Another launch writes a session naming the id right after the
	// creation's write, and the created path comes from that write, so the row is read whether or not the cleanup deletes.
	describe.skipIf(!url)(`SM3 creation cleanup (${adapter})`, () => {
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
					// The creation's write names the created path; another launch's session follows it.
					onCreation(store, id, other, events, async file => {
						created = file;
						await anotherLaunch(writer, other, id, cwd);
						events.push("another launch");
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
					// Arm b's barrier: the cleanup's read of the created row (the base makes none).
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
	// size as its base, lands. The control changes no file, so the manager's pin still holds and the same write is
	// refused: the probe can see a pin left behind. A write with no owner sends no pin, so it could not see one.
	for (const control of [false, true]) {
		const row = control ? "SM4ctl" : "SM4";
		describe.skipIf(!url)(`${row} the pin goes with the file (${adapter})`, () => {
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

// SM3 arm d: claims off, as arms a, b and c. A peer commits a title update right after the creation's first write (its
// header insert), and another launch's session naming the id follows. A title keeps `byte_len`, so the base's cleanup,
// which compares no revision, deletes the row and the peer's title with it. The barrier is a wrapper of the store's
// whole writes (`onCreation`): once the creation's write has returned (committed), the peer's title commits before the
// wrapper returns, on every engine alike. A barrier inside the insert's own transaction would hold the row (on SQLite,
// the database) and so block the peer's update. The created path, its bytes and the barrier come from the wrapper.
const SM3D_TITLE = "a title a peer set right after the creation's insert";

const SM3D_EXPECTED = { status: "owned-elsewhere", row: "kept", bytes: "the creation's", title: SM3D_TITLE } as const;

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SM3 creation cleanup, arm d (${adapter})`, () => {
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
				const events: string[] = [];
				// What the wrapper saw beside the created path and bytes: the row's title read right after the peer's
				// commit, and the barrier's own failure, if any.
				const barrier: { titleAfterPeer?: string | null; error?: unknown } = {};
				const seen = onCreation(store, id, other, events, async file => {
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
						await anotherLaunch(writer, other, id, cwd);
						events.push("another launch");
					} catch (error) {
						barrier.error = error;
					}
				});
				const creation = await SessionManager.createWithSessionId(cwd, sessionDir, id, async () => false);
				if (creation.status === "created") await creation.manager.close();
				const { created, text: createdText } = seen;
				const { titleAfterPeer, error: barrierError } = barrier;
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

const SEED_TURN = "the seed turn";
/** The peer's turn: the seed turn changed, of the same byte length. */
const PEER_TURN = "the peer turn";

/** A session of one turn at `<sessions>/project/active.jsonl`, written through `writer`. */
async function seed(db: LeaseDb, writer: SqlSessionStorage, cwd: string) {
	const sessionDir = db.dir.join("sessions", "project");
	const file = path.join(sessionDir, "active.jsonl");
	await writer.writeText(file, transcript(Bun.randomUUIDv7(), SEED_TURN, cwd));
	await writer.drain();
	return { sessionDir, file };
}

/**
 * Another store's whole write of `file`: its stored bytes with the seed turn changed to the peer's, of the same byte
 * length. Its tag changes; its length does not. Returns the bytes it wrote, read back.
 */
async function peerRewrite(db: LeaseDb, writer: SqlSessionStorage, file: string): Promise<string> {
	const current = (await db.row(file))!;
	expect(current.content).toContain(SEED_TURN);
	const changed = current.content.replace(SEED_TURN, PEER_TURN);
	expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(current.content));
	await writer.refresh({ paths: [file] });
	await writer.writeText(file, changed);
	await writer.drain();
	expect((await db.row(file))?.content).toBe(changed);
	return changed;
}

/** What a row holds: `absent`, the peer's bytes (`peer`), or other bytes. */
function held(row: { content: string } | undefined, peer: string | undefined): string {
	if (row === undefined) return "absent";
	return peer !== undefined && row.content === peer ? "the peer's" : "other";
}

/** `turns` turns of the event loop (`setImmediate`), with no timer: the bound of a wait the code may never end. */
async function loopTurns(turns: number): Promise<void> {
	for (let turn = 0; turn < turns; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

const CASES = [
	{ control: false, row: "MW" },
	{ control: true, row: "MWctl" },
] as const;

for (const { adapter, url } of LEASE_BACKENDS) {
	// MWD: claims off. Another store rewrites the journal at its length; the manager then queues a turn and does not
	// flush it; then the drop. The drop's drain sends the turn, the pin refuses it, and the recovery that refusal starts
	// moves the session to a sibling with the turn. The drop waits for that recovery, so it deletes nothing. The
	// stimulus orders the recovery after the drop's delete starts: it holds the store's `confirmWrites`, which the
	// recovery awaits before it moves off, until the delete starts (or for a bounded number of event-loop turns, when
	// none starts), and it sends the delete once the session moved off (its "replaced" notice). A drop that does not
	// wait for the recovery then deletes the journal while it holds the other store's session, with no pin left to
	// compare it against. In the control no other store writes, the turn lands, and the drop deletes the journal.
	describe.skipIf(!url)(`MWD the drop after its drain's refusal (${adapter})`, () => {
		for (const { control, row } of CASES) {
			it(`${row}D ${adapter}: ${control ? "no other write, the drop deletes" : "the drop waits for the recovery, the other store's journal stays"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const { file } = await seed(db, writer, db.dir.path());
				const store = await db.open({ claims: false });
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const notices: SessionPersistenceNotice[] = [];
				const movedOff = Promise.withResolvers<void>();
				manager.onPersistenceNotice(notice => {
					notices.push(notice);
					if (notice.reason === "replaced") movedOff.resolve();
				});
				try {
					const peer = control ? undefined : await peerRewrite(db, writer, file);
					const queued = "mine: a turn queued before the drop";
					manager.appendMessage(userTurn(queued));
					let armed = false;
					const deleteStarted = Promise.withResolvers<void>();
					const realConfirm = store.confirmWrites.bind(store);
					Object.defineProperty(store, "confirmWrites", {
						configurable: true,
						value: async (...args: Parameters<typeof realConfirm>) => {
							if (armed) await Promise.race([deleteStarted.promise, loopTurns(50)]);
							return realConfirm(...args);
						},
					});
					let deleteSent = false;
					const realDelete = store.deleteSessionWithArtifacts.bind(store);
					Object.defineProperty(store, "deleteSessionWithArtifacts", {
						configurable: true,
						value: async (...args: Parameters<typeof realDelete>) => {
							if (armed && args[0] === file) {
								deleteSent = true;
								deleteStarted.resolve();
								await Promise.race([movedOff.promise, loopTurns(50)]);
							}
							return realDelete(...args);
						},
					});
					armed = true;
					const drop = await manager.dropSession(file).then(
						() => "deleted",
						(error: unknown) =>
							error instanceof Error &&
							/it changed after this session read it, and this session moved to .*Nothing was deleted\.$/.test(
								error.message,
							)
								? "refused, moved to a sibling"
								: error instanceof Error
									? `${error.name}: ${error.message}`
									: String(error),
					);
					armed = false;
					const afterDrop = held(await db.row(file), peer);
					const sibling = manager.getSessionFile();
					const close = await outcome(manager.close());
					const siblingRow = sibling !== undefined && sibling !== file ? await db.row(sibling) : undefined;
					const result = {
						drop,
						afterDrop,
						close,
						siblingHoldsTurn: siblingRow?.content.includes(queued) ?? false,
						notices: notices.map(notice => String(notice.reason)),
					};
					console.log("MWD", JSON.stringify({ adapter, control, deleteSent, result }));
					expect(result).toEqual(
						control
							? { drop: "deleted", afterDrop: "absent", close: "ok", siblingHoldsTurn: false, notices: [] }
							: {
									drop: "refused, moved to a sibling",
									afterDrop: "the peer's",
									close: "ok",
									siblingHoldsTurn: true,
									notices: ["replaced"],
								},
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});
}

/** A statement that writes: an insert, update, delete or replace, also inside a `WITH`. */
const WRITE_STATEMENT = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b|^\s*WITH\b[\s\S]*\b(?:INSERT|UPDATE|DELETE)\b/i;

/**
 * A store's link to its server. While `away`, it refuses every statement, as a server that cannot be reached does
 * (`ERR_POSTGRES_CONNECTION_REFUSED`, an outage). With `loseAnswer`, the next write commits and then its answer is
 * lost (`ERR_POSTGRES_CONNECTION_CLOSED`): a transaction after its commit, a statement outside one after it ran, and
 * the COMMIT of a transaction the store opened with BEGIN, or a write outside any. A store that can still read confirms such a write
 * itself; with `awayAfterLoss` it cannot, and the outcome stays unknown to it.
 */
class Outage {
	away = false;
	loseAnswer = false;
	/** With `loseAnswer`: once the answer is lost, the link is `away` too, so the store cannot read what landed. */
	awayAfterLoss = false;

	readonly wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const reserve = client.reserve?.bind(client);
		return {
			options: client.options,
			unsafe: this.#answering(client).unsafe,
			transaction: async callback => {
				this.#reach();
				const result = await client.transaction(transaction => callback(this.#watch(transaction)));
				this.#loseOnce();
				return result;
			},
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve && {
				reserve: async () => {
					this.#reach();
					const connection = await reserve();
					return {
						unsafe: this.#answering(connection).unsafe,
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			}),
		};
	};

	#reach(): void {
		if (this.away) throw Object.assign(new Error("Failed to connect"), { code: "ERR_POSTGRES_CONNECTION_REFUSED" });
	}

	/** With `loseAnswer`: the write committed, its answer is lost now. */
	#loseOnce(): void {
		if (!this.loseAnswer) return;
		this.loseAnswer = false;
		if (this.awayAfterLoss) this.away = true;
		throw Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
	}

	/**
	 * `executor` outside a transaction the client opened: the COMMIT of one the store opened with BEGIN, or a write
	 * outside any, is where an answer is lost.
	 */
	#answering(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		let open = false;
		return {
			unsafe: async (query, values) => {
				this.#reach();
				const result = await executor.unsafe(query, values);
				if (/^\s*(?:BEGIN|START TRANSACTION)\b/i.test(query)) open = true;
				else if (/^\s*(?:COMMIT|ROLLBACK|END)\b/i.test(query)) {
					const committed = open && /^\s*(?:COMMIT|END)\b/i.test(query);
					open = false;
					if (committed) this.#loseOnce();
				} else if (!open && WRITE_STATEMENT.test(query)) this.#loseOnce();
				return result;
			},
		};
	}

	#watch(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				this.#reach();
				return executor.unsafe(query, values);
			},
		};
	}
}

/** How often each of `texts` is in `text`. */
function copies(text: string, texts: readonly string[]): number[] {
	return texts.map(each => text.split(each).length - 1);
}

const SM5_AWAY = "mine: sent while the store was away";
const SM5_BACK = "mine: sent once the store was back";

// SM5: the manager's first write after its load has an outcome the store cannot know; then the store answers again.
// Arm i: the write went out while the store could not be reached, and nothing changed the journal since, so the next
// write lands in the journal, with no move. Arm ii: the same, but a second store changed the journal at the same length
// meanwhile, so the next write is refused, and the session leaves for a sibling with its entries, the journal kept as
// the second store left it. Arm iii: the write landed and its answer was lost. This change does not know the revision
// such a write leaves, so the next write is refused as in arm ii: the session leaves for a sibling with both turns, and
// the journal holds the landed turn once and nothing more.
for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SM5 a write whose outcome is unknown (${adapter})`, () => {
		for (const arm of [
			"i: nothing changed the journal",
			"ii: a second store changed it at the same length",
			"iii: the write landed and its answer was lost",
		] as const) {
			it(`SM5 ${adapter} arm ${arm}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const writer = await db.open({ claims: false });
				const outage = new Outage();
				const store = await db.open({ claims: false, wrap: outage.wrap });
				const file = db.dir.join("sessions", "project", "active.jsonl");
				const original = transcript(Bun.randomUUIDv7(), "the seed turn", db.dir.path());
				await writer.writeText(file, original);
				await writer.drain();
				const manager = await SessionManager.open(file, undefined, store, { suppressBreadcrumb: true });
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				try {
					const key = arm.slice(0, arm.indexOf(":"));
					const lost = key === "iii";
					if (lost) {
						outage.loseAnswer = true;
						outage.awayAfterLoss = true;
					} else outage.away = true;
					manager.appendMessage(userTurn(SM5_AWAY));
					const whileAway = await outcome(manager.flush());
					outage.away = false;
					if (lost) {
						const landed = (await db.row(file))?.content ?? "";
						if (outage.loseAnswer || copies(landed, [SM5_AWAY])[0] !== 1) {
							throw new Error(
								`UNKNOWN: the write whose answer was lost did not land once (answer still pending: ${outage.loseAnswer}, ` +
									`copies stored: ${copies(landed, [SM5_AWAY])[0]})`,
							);
						}
					}
					const changed = original.replace("the seed turn", "the peer turn");
					expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));
					if (key === "ii") {
						await writer.writeText(file, changed);
						await writer.drain();
					}
					manager.appendMessage(userTurn(SM5_BACK));
					const back = await outcome(manager.flush());
					const now = manager.getSessionFile();
					const close = await outcome(manager.close());
					const journal = (await db.row(file))?.content ?? "";
					const sibling = now && now !== file ? ((await db.row(now))?.content ?? "") : "";
					const result = {
						whileAway: whileAway === "ok" ? "ok" : "refused",
						back,
						close,
						moved: now !== file,
						notices: notices.map(notice => notice.reason),
						journal:
							journal === changed
								? "the peer's"
								: journal.startsWith(original)
									? "the seed's, then more"
									: "other",
						journalTurns: copies(journal, [SM5_AWAY, SM5_BACK]),
						siblingTurns: copies(sibling, [SM5_AWAY, SM5_BACK]),
					};
					console.log("SM5", JSON.stringify({ adapter, arm, result }));
					expect(result).toEqual(
						key === "i"
							? {
									whileAway: "refused",
									back: "ok",
									close: "ok",
									moved: false,
									notices: [],
									journal: "the seed's, then more",
									journalTurns: [1, 1],
									siblingTurns: [0, 0],
								}
							: key === "ii"
								? {
										whileAway: "refused",
										back: "ok",
										close: "ok",
										moved: true,
										notices: ["replaced"],
										journal: "the peer's",
										journalTurns: [0, 0],
										siblingTurns: [1, 1],
									}
								: {
										whileAway: "refused",
										back: "ok",
										close: "ok",
										moved: true,
										notices: ["replaced"],
										journal: "the seed's, then more",
										journalTurns: [1, 0],
										siblingTurns: [1, 1],
									},
					);
				} finally {
					await manager.close().catch(() => undefined);
				}
			}, 120_000);
		}
	});
}
