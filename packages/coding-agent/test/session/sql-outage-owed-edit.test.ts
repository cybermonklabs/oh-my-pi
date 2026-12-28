/**
 * An in-place edit, or a title, that a store refused while it took no write at all: it was away, or read-only. No append
 * carries such a change, so once the store takes writes again it is sent after the first entry that lands, or by the
 * next `flush()`, which never says that all is stored before. The body goes once: not at the tries made while the store
 * is away, and no append sends it again when the store goes away in the middle of it.
 * SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { type LinkRefusal, RefusingLink } from "../helpers/refusing-sql-link";
import { SQL } from "bun";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const ID = "01a1f200-0000-7000-8000-00000000000e";
const MIB = 1024 * 1024;
/** More than the small question, the appends and the title of any case here send or are answered. */
const SMALL = 128 * 1024;

const sessionFile = (db: LeaseDb): string =>
	path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);

/** A session of about 5 MiB: "before" as `m1`, then turns of 128 KiB. */
function longTranscript(): string {
	const message = { role: "user", content: "x".repeat(SMALL), timestamp: 1 };
	const lines = [transcript(ID, "before")];
	for (let n = 2; n <= 41; n++) {
		const entry = { type: "message", id: `m${n}`, parentId: `m${n - 1}`, timestamp: "2026-11-17T00:00:00.000Z" };
		lines.push(`${JSON.stringify({ ...entry, message })}\n`);
	}
	return lines.join("");
}

/** The text of every stored user turn that is not padding, in file order. */
async function storedTurns(db: LeaseDb): Promise<string[]> {
	return ((await db.row(sessionFile(db)))?.content ?? "")
		.split("\n")
		.filter(line => line.includes('"type":"message"'))
		.map((line): { message: { content: string } } => JSON.parse(line))
		.map(entry => entry.message.content)
		.filter(text => text.length < 100);
}

const settled = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "stored",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);

interface Rig extends AsyncDisposable {
	db: LeaseDb;
	link: RefusingLink;
	manager: SessionManager;
	/** Change `m1` in place and ask for the rewrite that carries it. */
	edit(text: string): Promise<string>;
	/** How many whole bodies the manager gave its store. */
	wholeWrites(): number;
}

/** The stored session `content`, resumed with its claim held, behind a {@link RefusingLink}. */
async function openRig(
	adapter: SqlSessionStorageAdapter,
	url: string,
	content = transcript(ID, "before"),
): Promise<Rig> {
	const db = await openLeaseDb(adapter, url);
	const link = new RefusingLink(
		adapter,
		() => new SQL(db.dsn, { max: 1, connection: { default_transaction_read_only: "on" } }),
	);
	const storage = await db.open({ lease: STILL, wrap: link.wrap });
	const file = sessionFile(db);
	await storage.writeText(file, content);
	let wholeWrites = 0;
	const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
	storage.writeLinesAtomic = (...args) => {
		wholeWrites++;
		return writeLinesAtomic(...args);
	};
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	await manager.claimOpenedSession();
	await manager.flush();
	link.take();
	return {
		db,
		link,
		manager,
		edit(text) {
			manager.updateEntryBody("m1", entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = text;
			});
			return settled(manager.rewriteEntries());
		},
		wholeWrites: () => wholeWrites,
		async [Symbol.asyncDispose]() {
			link.refusal = undefined;
			link.closesAfter = undefined;
			await manager.close().catch(() => undefined);
			await storage.drain().catch(() => undefined);
			await db[Symbol.asyncDispose]();
		},
	};
}

/** No wait before a send no caller waits for: the first of the random waits is the shortest. */
const sendAtOnce = () => vi.spyOn(Math, "random").mockReturnValue(0);

afterEach(() => {
	vi.restoreAllMocks();
});

/** What takes no write at all, by adapter; the store knows no code of a read-only MySQL server. */
const AWAY: Record<SqlSessionStorageAdapter, readonly LinkRefusal[]> = {
	sqlite: ["down", "closed", "readOnly"],
	// A transaction-mode pooler passes no start parameter on, so its connections have no read-only default.
	postgres: [
		"down",
		"closed",
		"readOnly",
		"recovering",
		...(POSTGRES_TRANSACTION_POOLER ? [] : (["readOnlyDefault"] as const)),
	],
	mysql: ["down", "closed"],
};

/** What the store's error says for `refusal`. */
const saying = (refusal: LinkRefusal): string =>
	refusal === "readOnlyDefault" ? "keeps a read-only default" : `the store is ${refusal}`;

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a change that an absent ${adapter} store refused`, () => {
		for (const refusal of AWAY[adapter]) {
			it(`is stored once by the flush after the store is back, so a SIGKILL then loses nothing (${refusal})`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const file = sessionFile(db);
				const seed = await db.open({ claims: false });
				await seed.writeText(file, transcript(ID, "before"));
				await seed.drain();
				await using role = await LeaseProcess.start(
					{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
					db.dir.path(),
				);
				await role.run({ op: "hold", file, sessionDir: path.dirname(file) });
				await role.run({ op: "refuse", refusal });
				const edited = await role.run({ op: "edit", entryId: "m1", text: "edited in place" });
				const refusedToo = await role.run({ op: "append", text: "while the store refuses" });
				await role.run({ op: "refuse" });
				const appended = await role.run({ op: "append", text: "after it" });
				await role.kill();
				expect({
					edited: edited.error,
					entryRefusedToo: refusedToo.error,
					flushed: appended.error ?? "stored",
					turns: await storedTurns(db),
				}).toEqual({
					edited: expect.stringContaining(saying(refusal)),
					entryRefusedToo: expect.stringContaining(saying(refusal)),
					flushed: "stored",
					turns: ["edited in place", `held by ${role.pid}`, "while the store refuses", "after it"],
				});
			}, 60_000);

			it(`goes once for a session of 5 MiB, and not at the tries made meanwhile (${refusal})`, async () => {
				await using rig = await openRig(adapter, url ?? "", longTranscript());
				const { db, link, manager, edit } = rig;
				link.refusal = refusal;
				const refused = [await edit("edited in place")];
				link.take();
				// With nothing but the change to send: a read-only store answers the question, then refuses the body
				// before any of it is sent, and one that is away gets no body at all.
				const wholeWrites = rig.wholeWrites();
				for (let n = 0; n < 2; n++) refused.push(await settled(manager.flush()));
				const bodiesTried = rig.wholeWrites() - wholeWrites;
				for (let n = 0; n < 4; n++) {
					manager.appendMessage(userTurn(`try ${n}`));
					refused.push(await settled(manager.flush()));
				}
				const whileAway = link.take();
				link.refusal = undefined;
				const flushed = await settled(manager.flush());
				const back = link.take();
				manager.appendMessage(userTurn("after it"));
				await manager.flush();
				const afterwards = link.take();
				// SQLite has no fence, and its first statements carry the start of a body to the local file.
				const sentBound = adapter === "sqlite" ? 5 * MIB : SMALL;
				expect({
					refused: refused.filter(text => !text.includes(saying(refusal))),
					bodiesTried,
					whileAway: { sent: whileAway.sent < sentBound, answered: whileAway.answered < SMALL },
					flushed,
					back: { bodies: Math.floor(back.sent / (5 * MIB)), answered: back.answered < SMALL },
					afterwards: { sent: afterwards.sent < SMALL, answered: afterwards.answered < SMALL },
					turns: await storedTurns(db),
				}).toEqual({
					refused: [],
					bodiesTried: refusal === "down" || refusal === "closed" ? 0 : 2,
					whileAway: { sent: true, answered: true },
					flushed: "stored",
					back: { bodies: 1, answered: true },
					afterwards: { sent: true, answered: true },
					turns: ["edited in place", "try 0", "try 1", "try 2", "try 3", "after it"],
				});
			}, 60_000);
		}

		it("follows the first entry that lands, without a flush", async () => {
			sendAtOnce();
			await using rig = await openRig(adapter, url ?? "");
			const { db, link, manager, edit } = rig;
			link.refusal = "down";
			await edit("edited in place");
			link.refusal = undefined;
			manager.appendMessage(userTurn("after it"));
			await until(async () => (await storedTurns(db))[0] === "edited in place", 5000);
			expect({ turns: await storedTurns(db), unsaved: manager.holdsUnsavedChange() }).toEqual({
				turns: ["edited in place", "after it"],
				unsaved: false,
			});
		}, 30_000);

		it("waits a random time after that entry, which a flush cuts short", async () => {
			vi.spyOn(Math, "random").mockReturnValue(0.99);
			await using rig = await openRig(adapter, url ?? "");
			const { db, link, manager, edit } = rig;
			link.refusal = "down";
			await edit("edited in place");
			link.refusal = undefined;
			// A change that did not wait would go before the second entry.
			for (const [n, text] of ["after it", "after that"].entries()) {
				manager.appendMessage(userTurn(text));
				await until(async () => (await storedTurns(db)).length === n + 2, 5000);
			}
			const entriesFirst = await storedTurns(db);
			const started = performance.now();
			await manager.flush();
			expect({
				entriesFirst,
				cutShort: performance.now() - started < 2000,
				turns: await storedTurns(db),
			}).toEqual({
				entriesFirst: ["before", "after it", "after that"],
				cutShort: true,
				turns: ["edited in place", "after it", "after that"],
			});
		}, 30_000);

		it("goes again by a flush alone, once for each, when the store goes away in the middle of the body", async () => {
			sendAtOnce();
			await using rig = await openRig(adapter, url ?? "", longTranscript());
			const { db, link, manager, edit } = rig;
			link.refusal = "down";
			await edit("edited in place");
			link.refusal = undefined;
			link.closesAfter = 2 * MIB;
			manager.appendMessage(userTurn("lands before the body"));
			// Not at the cut itself: an entry recorded before the refused body has ended waits for the next one.
			await until(() => manager.getPersistenceFailure()?.message === "the store is closed", 10_000);
			link.refusal = undefined;
			link.take();
			// A body that an entry sent again would go before the next entry.
			for (let n = 0; n < 3; n++) {
				manager.appendMessage(userTurn(`entry ${n}`));
				await until(async () => (await storedTurns(db)).length === n + 3, 10_000);
			}
			const byAppends = link.take();
			const afterAppends = await storedTurns(db);
			link.closesAfter = 2 * MIB;
			const cutFlush = await settled(manager.flush());
			const byCutFlush = link.take();
			link.refusal = undefined;
			const flushed = await settled(manager.flush());
			const byFlush = link.take();
			const entries = ["lands before the body", "entry 0", "entry 1", "entry 2"];
			expect({
				byAppends: byAppends.sent < SMALL,
				afterAppends,
				cutFlush,
				byCutFlush: byCutFlush.sent < 3 * MIB,
				flushed,
				bodiesByFlush: Math.floor(byFlush.sent / (5 * MIB)),
				turns: await storedTurns(db),
			}).toEqual({
				byAppends: true,
				afterAppends: ["before", ...entries],
				cutFlush: "the store is closed",
				byCutFlush: true,
				flushed: "stored",
				bodiesByFlush: 1,
				turns: ["edited in place", ...entries],
			});
		}, 60_000);

		it("is stored in its slot, with no whole body, when it is a title", async () => {
			await using rig = await openRig(adapter, url ?? "", longTranscript());
			const { db, link, manager } = rig;
			await manager.setSessionName("the old title", "user");
			await manager.flush();
			link.refusal = "down";
			await settled(manager.setSessionName("the new title", "user"));
			const whileAway = await settled(manager.flush());
			link.refusal = undefined;
			link.take();
			const flushed = await settled(manager.flush());
			const { sent } = link.take();
			const row = await db.row(sessionFile(db));
			expect({
				whileAway,
				flushed,
				small: sent < SMALL,
				title: row?.title,
				unsaved: manager.holdsUnsavedChange(),
			}).toEqual({
				whileAway: "the store is down",
				flushed: "stored",
				small: true,
				title: "the new title",
				unsaved: false,
			});
		}, 60_000);
	});

	describe.skipIf(!url)(`an edit that a full ${adapter} store refused`, () => {
		it("is named in the log once, with the session's file, also when an entry was refused before it", async () => {
			const logged = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
			await using rig = await openRig(adapter, url ?? "");
			const { link, manager, edit } = rig;
			link.refusal = "full";
			manager.appendMessage(userTurn("refused first"));
			await settled(manager.flush());
			const before = logged.mock.calls.length;
			const refused = await edit("edited in place");
			const lines = logged.mock.calls
				.slice(before)
				.map(([message, context]) => JSON.stringify({ message, context }));
			expect({ refused, lines: lines.filter(line => line.includes(ID)).length }).toEqual({
				refused: "the store is full",
				lines: 1,
			});
		}, 30_000);

		it("waits for the close, while entries and flushes go on without it", async () => {
			sendAtOnce();
			await using rig = await openRig(adapter, url ?? "");
			const { db, link, manager, edit } = rig;
			link.refusal = "full";
			await edit("edited in place");
			link.refusal = undefined;
			const wholeWrites = rig.wholeWrites();
			manager.appendMessage(userTurn("after it"));
			const flushed = await settled(manager.flush());
			const beforeClose = { turns: await storedTurns(db), wholeWrites: rig.wholeWrites() - wholeWrites };
			const closed = await settled(manager.close());
			expect({ flushed, beforeClose, closed, turns: await storedTurns(db) }).toEqual({
				flushed: "stored",
				beforeClose: { turns: ["before", "after it"], wholeWrites: 0 },
				closed: "stored",
				turns: ["edited in place", "after it"],
			});
		}, 30_000);
	});
}
