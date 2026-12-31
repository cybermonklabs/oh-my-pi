/**
 * A SQL session store compares the revision a manager read (byte length and the row's tag) before a manager write:
 * SM1 (a write after another store changed the journal the manager read), SM2 (the drop of the journal the manager
 * holds), SM3 (the creation cleanup of `createWithSessionId`) and SM4 (a manager's read of a file stops counting once
 * it moves to another file), on SQLite, PostgreSQL and MySQL (`OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL`).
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
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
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
						expect(result).toEqual(sm1Expected(first));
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
