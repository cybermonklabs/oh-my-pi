/**
 * The follow's copy and recovery (r6 section 13, 06:11Z), on a SQL store that takes receipts.
 *
 * - U-a: a read answers with the bytes the store holds, never with the refusal of a write queued on its path before it,
 *   and a tree copy goes on after a transcript it could not copy, then fails once, naming each one.
 * - U-b2: a fresh file's create refused over a row another writer made, holding no entry of this manager, is recovered
 *   once: the session moves off it. A second such collision, at the sibling, is reported, as before: each flush
 *   sends the create again, and the store refuses it.
 * - U-b3: only a store that defers its synchronous publishes takes that rule. On file storage the same collision at
 *   open rejects the open, as before.
 * - U-c: only a lease refusal of the transcript's current file starts a parent follow. A late refusal of the file a
 *   follow has left starts none, so the transcript does not fork while its parent goes on in the same process.
 *
 * The rows of a lost lease (U-a through the manager, U-b2 and U-c) run on PostgreSQL, MySQL and MariaDB only: a SQLite
 * claim is the process's OS lock (`#takeSqliteLock` in `SqlSessionStorage.claim`, sql-session-storage.ts:6233-6237),
 * which no store of a live process loses, so a parent there never moves off for a lost lease and no subagent
 * transcript follows it.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import type { JournalRevision } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionLine,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { copyTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { answerOf, count, line, session } from "./sql-chain9-fixture";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const OPTIONS = { suppressBreadcrumb: true } as const;

/** The first line of a subagent transcript the task tool writes under its parent's stem. */
function subagentHeader(id: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2027-01-01T00:00:00.000Z", cwd: "/w" })}\n`;
}

/** A client that holds the first statement `matches` accepts once armed, before it is sent, until the test opens it. */
interface HoldingClient {
	readonly client: SqlSessionStorageClient;
	/** Hold the next matching statement; later ones pass. */
	arm(): void;
	/** Resolves once a statement waits. */
	readonly reached: Promise<void>;
	/** Send the held statement. */
	open(): void;
}

function holdingFirst(
	client: SqlSessionStorageClient,
	matches: (query: string, values: readonly unknown[] | undefined) => boolean,
): HoldingClient {
	let armed = false;
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (armed && matches(query, values)) {
				armed = false;
				reached.resolve();
				await gate.promise;
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => wrap(client).unsafe(query, values),
			transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, wrap),
		},
		arm() {
			armed = true;
		},
		reached: reached.promise,
		open() {
			gate.resolve();
		},
	};
}

/** Whether `values` binds `value`. */
function binds(values: readonly unknown[] | undefined, value: string): boolean {
	return values?.includes(value) === true;
}

/** The warnings `logger.warn` gets while `run` runs, by message. */
async function warningsDuring<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
	const warnings: string[] = [];
	const spy = spyOn(logger, "warn").mockImplementation((message: string) => {
		warnings.push(message);
	});
	try {
		return { result: await run(), warnings };
	} finally {
		spy.mockRestore();
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 the follow's copy and recovery (${adapter})`, () => {
		it("Read behind a refused write (r6 section 13, 06:11Z): a read queued behind an append the store refuses answers the bytes the store holds, not the append's refusal", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const s = session(71);
			let hold: HoldingClient | undefined;
			const store = await db.open({
				claims: false,
				wrap: client => {
					hold = holdingFirst(client, (_query, values) => binds(values, s.file));
					return hold.client;
				},
			});
			await store.writeText(s.file, line("a", "the owner's session"));
			await store.drain();
			const owner = {};
			const pinned = await store.readStoredRevision!(s.file);
			if (pinned === "absent") throw new Error("the first write left no row");
			store.pinRevision!(s.file, pinned, owner);
			// Another writer's row: the owner's pinned append is refused in its transaction.
			const PEER = line("p", "another writer's session, longer than the owner's");
			const peer = await db.open({ claims: false });
			await peer.writeText(s.file, PEER);
			await peer.drain();
			hold!.arm();
			const writer = store.openWriter(s.file, { pinOwner: owner });
			const appended = answerOf(writer.append(line("b", "the owner's append")));
			await hold!.reached;
			// Queued behind the held append: the read waits for it.
			const decoder = new TextDecoder();
			const read = (async () => {
				let text = "";
				for await (const chunk of store.readChunks(s.file)) text += decoder.decode(chunk, { stream: true });
				return text;
			})().then(
				text => text,
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
			hold!.open();
			expect({ appended: (await appended).answer, read: await read }).toEqual({
				appended: "SessionWriteConflictError",
				read: PEER,
			});
			await writer.close().catch(() => undefined);
		}, 60_000);

		it("Copy goes on after a failed transcript (r6 section 13, 06:11Z): a tree copy in which one transcript fails copies every other, then fails once, naming the one it could not copy", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const store = await db.open({ claims: false });
			const from = db.dir.join("sessions", "source");
			const to = db.dir.join("sessions", "copy");
			const names = ["A.jsonl", "B.jsonl", "C.jsonl"];
			for (const name of names) await store.writeText(path.join(from, name), subagentHeader(name));
			await store.drain();
			const failing = path.join(from, "A.jsonl");
			const readChunks = store.readChunks.bind(store);
			Object.defineProperty(store, "readChunks", {
				configurable: true,
				value: (file: string, fromByte?: number) => {
					if (file !== failing) return readChunks(file, fromByte);
					return (async function* () {
						yield* [];
						throw new Error("refused by the test: the read of one transcript");
					})();
				},
			});
			const failure = await copyTranscriptTree(store, from, to).then(
				() => undefined,
				(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
			);
			const copied: Record<string, string | undefined> = {};
			for (const name of names) copied[name] = (await db.row(path.join(to, name)))?.content;
			expect({
				failed: failure?.name,
				named: failure?.message.includes(failing) === true,
				copied,
			}).toEqual({
				failed: "TranscriptTreeCopyError",
				named: true,
				copied: {
					"A.jsonl": undefined,
					"B.jsonl": subagentHeader("B.jsonl"),
					"C.jsonl": subagentHeader("C.jsonl"),
				},
			});
		}, 60_000);
	});
}

/** What {@link followOverForeignRow} set up and saw. */
interface ForeignRowFollow {
	/** What the follow read at the parent's copy, before another writer made a row there. */
	readonly read: () => string;
	/** The parent's copy of the subagent transcript, where another writer made an empty row. */
	readonly target: () => string | undefined;
	/** The sibling the recovery moved the transcript to, where another writer made an empty row too (`collideAtSibling`). */
	readonly sibling: () => string | undefined;
	readonly subagent: SessionManager;
	/** Statements the subagent's store sent so far. */
	readonly statements: () => number;
	/** The subagent's persistence notices, by reason. */
	readonly notices: string[];
	readonly first: string;
	close(): Promise<void>;
}

/**
 * A subagent whose parent moved off for a lost lease, and whose follow finds no copy at the parent's copy: the copy of
 * its transcript fails. Right after the follow reads the file there as absent, another writer makes an empty row at
 * it, so the follow's create is refused (U-b2, r6 section 13, 07:10Z). With `collideAtSibling`, another writer makes
 * an empty row at the sibling the recovery moves to as well, before the first statement that names it is sent. With
 * `copyAtTarget`, the row made at the parent's copy is the subagent transcript as stored, as a copy that lands late.
 */
async function followOverForeignRow(
	db: LeaseDb,
	{ collideAtSibling, copyAtTarget = false }: { collideAtSibling: boolean; copyAtTarget?: boolean },
): Promise<ForeignRowFollow> {
	let statements = 0;
	let target: string | undefined;
	let read: JournalRevision | undefined;
	let sibling: string | undefined;
	let siblingRow: Promise<void> | undefined;
	const peerRow = async (file: string, content = ""): Promise<void> => {
		const peer = await db.open({ claims: false });
		await peer.writeText(file, content);
		await peer.drain();
	};
	const namesSibling = (values: readonly unknown[] | undefined): string | undefined => {
		if (target === undefined) return undefined;
		const at = path.dirname(target);
		return values?.find(
			(value): value is string =>
				typeof value === "string" && value !== target && value.endsWith(".jsonl") && path.dirname(value) === at,
		);
	};
	const store = await db.open({
		lease: STILL,
		wrap: client => {
			const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				async unsafe(query, values) {
					statements++;
					if (collideAtSibling) {
						const named = namesSibling(values);
						if (named !== undefined && sibling === undefined) {
							sibling = named;
							siblingRow = peerRow(named);
						}
						if (named !== undefined && named === sibling) await siblingRow;
					}
					return executor.unsafe(query, values);
				},
			});
			return {
				options: client.options,
				unsafe: (query, values) => wrap(client).unsafe(query, values),
				transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, wrap),
			};
		},
	});
	const parent = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), store, OPTIONS);
	parent.appendMessage(userTurn("the parent's first turn"));
	parent.appendMessage(createAssistantMessage("the parent's reply"));
	await parent.flush();
	const file = parent.getSessionFile()!;
	const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
	await store.writeText(child, subagentHeader("Worker"));
	await store.drain();
	const subagent = await SessionManager.open(child, undefined, store, OPTIONS);
	const first = "the subagent's first turn";
	subagent.appendMessage(userTurn(first));
	await subagent.flush();
	const notices: string[] = [];
	subagent.onPersistenceNotice(notice => notices.push(notice.reason));
	// The parent's copy of the subagent transcript fails, so the follow finds none at the parent's copy.
	const readChunks = store.readChunks.bind(store);
	Object.defineProperty(store, "readChunks", {
		configurable: true,
		value: (at: string, fromByte?: number) => {
			if (at !== child) return readChunks(at, fromByte);
			return (async function* () {
				yield* [];
				throw new Error("refused by the test: the copy's read of the subagent transcript");
			})();
		},
	});
	// Right after the follow reads the parent's copy as absent, another writer makes an empty row there.
	const readRevision = store.readStoredRevision!.bind(store);
	Object.defineProperty(store, "readStoredRevision", {
		configurable: true,
		value: async (at: string) => {
			const revision = await readRevision(at);
			if (target === undefined && at !== child && path.basename(at) === "Worker.jsonl") {
				target = at;
				read = revision;
				await peerRow(at, copyAtTarget ? ((await db.row(child))?.content ?? "") : "");
			}
			return revision;
		},
	});
	await db.ageLease(parent.getSessionId(), STILL.expiryMs + 30_000);
	const taker = await SessionManager.open(file, undefined, await db.open({ lease: STILL }), OPTIONS);
	taker.appendMessage(userTurn("the taker's turn"));
	await taker.flush();
	parent.appendMessage(userTurn("the parent's turn after the takeover"));
	await parent.flush().catch(() => undefined);
	return {
		read: () => String(read),
		target: () => target,
		sibling: () => sibling,
		subagent,
		statements: () => statements,
		notices,
		first,
		async close() {
			await subagent.close().catch(() => undefined);
			await parent.close().catch(() => undefined);
			await taker.close().catch(() => undefined);
		},
	};
}

/** `run`'s answer: "ok", or the name of the error it rejected with. */
function answerName(run: Promise<unknown>): Promise<string> {
	return run.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? error.name : String(error)),
	);
}

/** The first line of a session file another writer makes where a new session is about to write its first. */
const OTHER_WRITERS_HEADER = `${JSON.stringify({ type: "session", version: 3, id: "another-writer", timestamp: "2027-01-01T00:00:00.000Z", cwd: "/elsewhere" })}\n`;

describe("CHAIN9 a fresh file's collision at open, file storage", () => {
	it("Fresh file at open, file storage (r6 section 13, 08:32Z): another writer makes the file between the load and the first write; the open rejects with SessionWriteConflictError, and the other writer's file is kept", async () => {
		using dir = TempDir.createSync("@omp-chain9-fresh-open-");
		const sessionDir = dir.join("sessions");
		const sessionFile = path.join(sessionDir, "raced.jsonl");
		/** Another writer makes the file between this manager's load and its first write. */
		class RacedStorage extends FileSessionStorage {
			override async writeTextAtomic(
				fpath: string,
				content: string,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				if (!fs.existsSync(sessionFile)) {
					fs.mkdirSync(sessionDir, { recursive: true });
					fs.writeFileSync(sessionFile, OTHER_WRITERS_HEADER);
				}
				return super.writeTextAtomic(fpath, content, options);
			}
		}
		const opened = await SessionManager.open(sessionFile, sessionDir, new RacedStorage(), {
			initialCwd: dir.path(),
		}).then(
			async manager => {
				await manager.close().catch(() => undefined);
				return "opened";
			},
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);
		expect({ opened, kept: fs.readFileSync(sessionFile, "utf8") }).toEqual({
			opened: SessionWriteConflictError.name,
			kept: OTHER_WRITERS_HEADER,
		});
	});
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 a fresh file's collision at open (${adapter})`, () => {
		it("Fresh file at open, SQL (r6 section 13, 08:32Z): another writer makes the row between the load and the first write; the open resolves, the session moves off once to a sibling, its entry is stored there once, and the other writer's row is kept", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const store = await db.open({ lease: STILL });
			const sessionDir = db.dir.join("sessions", "raced");
			const sessionFile = path.join(sessionDir, "raced.jsonl");
			let raced = false;
			// Before the first whole write of the session's file, another writer makes its row.
			const race = async (file: string): Promise<void> => {
				if (raced || file !== sessionFile) return;
				raced = true;
				const peer = await db.open({ claims: false });
				await peer.writeText(sessionFile, OTHER_WRITERS_HEADER);
				await peer.drain();
			};
			const writeTextAtomic = store.writeTextAtomic.bind(store);
			Object.defineProperty(store, "writeTextAtomic", {
				configurable: true,
				value: async (file: string, content: string, options?: WriteTextAtomicOptions) => {
					await race(file);
					return writeTextAtomic(file, content, options);
				},
			});
			const writeLinesAtomic = store.writeLinesAtomic.bind(store);
			Object.defineProperty(store, "writeLinesAtomic", {
				configurable: true,
				value: async (file: string, lines: Iterable<SessionLine>, options?: WriteTextAtomicOptions) => {
					await race(file);
					return writeLinesAtomic(file, lines, options);
				},
			});
			// The open's answer is read, not awaited bare: an open that rejects fails the row's own assertion.
			const opening = await SessionManager.open(sessionFile, sessionDir, store, OPTIONS).then(
				(opened): SessionManager | Error => opened,
				(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
			);
			const manager = opening instanceof SessionManager ? opening : undefined;
			try {
				const notices: string[] = [];
				manager?.onPersistenceNotice(notice => notices.push(notice.reason));
				const TURN = "the new session's first turn";
				manager?.appendMessage(userTurn(TURN));
				const flushed = manager ? await answerName(manager.flush()) : "not opened";
				const at = manager?.getSessionFile() ?? sessionFile;
				expect({
					opened: opening instanceof Error ? opening.name : "ok",
					raced,
					flushed,
					movedOff: at !== sessionFile,
					replaced: notices.filter(reason => reason === "replaced").length,
					kept: (await db.row(sessionFile))?.content,
					stored: count((await db.row(at))?.content, TURN),
				}).toEqual({
					opened: "ok",
					raced: true,
					flushed: "ok",
					movedOff: true,
					replaced: 1,
					kept: OTHER_WRITERS_HEADER,
					stored: 1,
				});
			} finally {
				await manager?.close().catch(() => undefined);
			}
		}, 60_000);

		it("Second collision at open: another writer makes the row of the session's file, and then the row of the sibling the session moves to, each before its first write; the second collision is reported, as before: the open rejects with SessionWriteConflictError, the session does not move again, and both rows are kept", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const store = await db.open({ lease: STILL });
			const sessionDir = db.dir.join("sessions", "raced");
			const sessionFile = path.join(sessionDir, "raced.jsonl");
			const raced: string[] = [];
			// Before the first whole write of the session's file, and then of the first sibling it writes, another writer
			// makes that file's row.
			const race = async (file: string): Promise<void> => {
				if (raced.length === 0 ? file !== sessionFile : raced.length > 1 || raced.includes(file)) return;
				if (path.dirname(file) !== sessionDir || !file.endsWith(".jsonl")) return;
				raced.push(file);
				const peer = await db.open({ claims: false });
				await peer.writeText(file, OTHER_WRITERS_HEADER);
				await peer.drain();
			};
			const writeTextAtomic = store.writeTextAtomic.bind(store);
			Object.defineProperty(store, "writeTextAtomic", {
				configurable: true,
				value: async (file: string, content: string, options?: WriteTextAtomicOptions) => {
					await race(file);
					return writeTextAtomic(file, content, options);
				},
			});
			const writeLinesAtomic = store.writeLinesAtomic.bind(store);
			Object.defineProperty(store, "writeLinesAtomic", {
				configurable: true,
				value: async (file: string, lines: Iterable<SessionLine>, options?: WriteTextAtomicOptions) => {
					await race(file);
					return writeLinesAtomic(file, lines, options);
				},
			});
			const opening = await SessionManager.open(sessionFile, sessionDir, store, OPTIONS).then(
				(opened): SessionManager | Error => opened,
				(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
			);
			const manager = opening instanceof SessionManager ? opening : undefined;
			try {
				const notices: string[] = [];
				manager?.onPersistenceNotice(notice => notices.push(notice.reason));
				const TURN = "the new session's first turn";
				manager?.appendMessage(userTurn(TURN));
				const flushed = manager ? await answerName(manager.flush()) : "not opened";
				const at = manager?.getSessionFile();
				const sibling = raced[1];
				expect({
					opened: opening instanceof Error ? opening.name : "ok",
					raced: raced.length,
					flushed,
					at: at === undefined ? "not opened" : at === sibling ? "the sibling" : "another file",
					replaced: notices.filter(reason => reason === "replaced").length,
					kept: [(await db.row(sessionFile))?.content, sibling && (await db.row(sibling))?.content],
				}).toEqual({
					opened: SessionWriteConflictError.name,
					raced: 2,
					flushed: "not opened",
					at: "not opened",
					replaced: 0,
					kept: [OTHER_WRITERS_HEADER, OTHER_WRITERS_HEADER],
				});
			} finally {
				await manager?.close().catch(() => undefined);
			}
		}, 60_000);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`CHAIN9 the follow's copy and recovery, lost lease (${adapter})`, () => {
		it("Copy behind a late refused append (r6 section 13, 06:11Z): a subagent append queued before the parent's move-off and refused after the copy starts reading leaves the copy whole: every transcript is copied, and the follow reads the copy", async () => {
			await using db = await openLeaseDb(adapter, url!);
			let sid = "";
			let hold: HoldingClient | undefined;
			// The held append keeps one connection: the pool is wider than the deployed two so the parent's write and
			// the copy's reads do not wait for it.
			const store = await db.open({
				lease: STILL,
				poolMax: 4,
				wrap: client => {
					hold = holdingFirst(
						client,
						(query, values) => query.includes(db.leaseTable) && (query.includes(sid) || binds(values, sid)),
					);
					return hold.client;
				},
			});
			const parent = SessionManager.create(
				db.dir.join("project"),
				db.dir.join("sessions", "-project-"),
				store,
				OPTIONS,
			);
			parent.appendMessage(userTurn("the parent's first turn"));
			parent.appendMessage(createAssistantMessage("the parent's reply"));
			await parent.flush();
			sid = parent.getSessionId();
			const file = parent.getSessionFile()!;
			const stem = file.slice(0, -".jsonl".length);
			const child = path.join(stem, "Worker.jsonl");
			const other = path.join(stem, "Worker2.jsonl");
			await store.writeText(child, subagentHeader("Worker"));
			await store.writeText(other, subagentHeader("Worker2"));
			await store.drain();
			const subagent = await SessionManager.open(child, undefined, store, OPTIONS);
			const FIRST = "the subagent's first turn";
			const LATE = "the subagent's late turn";
			subagent.appendMessage(userTurn(FIRST));
			await subagent.flush();
			// The revision the follow reads of the parent's copy.
			let read: JournalRevision | undefined;
			const readRevision = store.readStoredRevision!.bind(store);
			Object.defineProperty(store, "readStoredRevision", {
				configurable: true,
				value: async (at: string) => {
					const revision = await readRevision(at);
					if (read === undefined && at !== child && path.basename(at) === "Worker.jsonl") read = revision;
					return revision;
				},
			});
			// The copy's read of the subagent's transcript: the held append is let go once it waits.
			const copyReads = Promise.withResolvers<void>();
			const readChunks = store.readChunks.bind(store);
			Object.defineProperty(store, "readChunks", {
				configurable: true,
				value: (at: string, fromByte?: number) => {
					if (at === child) copyReads.resolve();
					return readChunks(at, fromByte);
				},
			});
			await db.ageLease(sid, STILL.expiryMs + 30_000);
			const taker = await SessionManager.open(file, undefined, await db.open({ lease: STILL }), OPTIONS);
			try {
				taker.appendMessage(userTurn("the taker's turn"));
				await taker.flush();
				const { warnings } = await warningsDuring(async () => {
					// The subagent's append waits before its lease check; the parent's write after it learns of the loss.
					hold!.arm();
					subagent.appendMessage(userTurn(LATE));
					const late = subagent.flush().catch(() => undefined);
					await hold!.reached;
					parent.appendMessage(userTurn("the parent's turn after the takeover"));
					const parentFlush = parent.flush().catch(() => undefined);
					await copyReads.promise;
					hold!.open();
					await Promise.all([late, parentFlush]);
					await until(
						async () => {
							await subagent.flush().catch(() => undefined);
							const at = subagent.getSessionFile()!;
							return at !== child && count((await db.row(at))?.content, LATE) > 0;
						},
						30_000,
						{ what: "the subagent's publish after the follow" },
					);
				});
				const sibling = parent.getSessionFile()!.slice(0, -".jsonl".length);
				const landed = subagent.getSessionFile()!;
				const content = (await db.row(landed))?.content;
				expect({
					copyWarnings: warnings.filter(warning => warning === "Failed to copy subagent transcripts").length,
					read: read === undefined || read === "absent" ? String(read) : "the copy",
					otherCopied: (await db.row(path.join(sibling, "Worker2.jsonl")))?.content,
					at: landed === path.join(sibling, "Worker.jsonl") ? "the parent's copy" : landed,
					entries: [count(content, FIRST), count(content, LATE)],
				}).toEqual({
					copyWarnings: 0,
					read: "the copy",
					otherCopied: subagentHeader("Worker2"),
					at: "the parent's copy",
					entries: [1, 1],
				});
			} finally {
				await subagent.close().catch(() => undefined);
				await parent.close().catch(() => undefined);
				await taker.close().catch(() => undefined);
			}
		}, 60_000);

		it("Fresh file over another writer's row (r6 section 13, 07:10Z): the follow finds no copy, another writer makes an empty row at the parent's copy, and the follow's create is refused; the recovery moves the transcript off that row once, every entry is stored once, and later flushes send SQL again", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const follow = await followOverForeignRow(db, { collideAtSibling: false });
			const { subagent } = follow;
			const SECOND = "the subagent's second turn";
			try {
				// Wait only for the follow's read of the parent's copy (a flush waits for the follow it started); what
				// the recovery did is then checked by the assertion below, not waited for.
				let recovered = "";
				await until(
					async () => {
						recovered = await answerName(subagent.flush());
						return follow.target() !== undefined;
					},
					30_000,
					{ what: "the follow's read of the parent's copy" },
				);
				const recoveredAt = subagent.getSessionFile()!;
				const publishedFirst = count((await db.row(recoveredAt))?.content, follow.first) > 0;
				const before = follow.statements();
				subagent.appendMessage(userTurn(SECOND));
				const flushed = await answerName(subagent.flush());
				const sent = follow.statements() - before;
				const landed = subagent.getSessionFile()!;
				const content = (await db.row(landed))?.content;
				expect({
					read: follow.read(),
					recovered,
					movedOff: recoveredAt !== follow.target(),
					publishedFirst,
					flushed,
					sentSql: sent > 0,
					left: (await db.row(follow.target()!))?.content,
					entries: [count(content, follow.first), count(content, SECOND)],
					replaced: follow.notices.filter(reason => reason === "replaced").length,
				}).toEqual({
					read: "absent",
					recovered: "ok",
					movedOff: true,
					publishedFirst: true,
					flushed: "ok",
					sentSql: true,
					left: "",
					entries: [1, 1],
					replaced: 1,
				});
			} finally {
				await follow.close();
			}
		}, 60_000);

		it("Second collision stays latched (r6 section 13, 07:10Z): after the recovery moved the transcript off another writer's row at the parent's copy, another writer's row at the sibling too is reported, as before: the transcript does not move again, and each later flush sends its create again, which the store refuses", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const follow = await followOverForeignRow(db, { collideAtSibling: true });
			const { subagent } = follow;
			try {
				let refused = "";
				// Wait only for the follow's read of the parent's copy (a flush waits for the follow it started); whether
				// the create at the sibling is refused is then checked by the assertion below, not waited for.
				await until(
					async () => {
						refused = await answerName(subagent.flush());
						return follow.target() !== undefined;
					},
					30_000,
					{ what: "the follow's read of the parent's copy" },
				);
				const before = follow.statements();
				subagent.appendMessage(userTurn("the subagent's turn after the second collision"));
				const flushed = await answerName(subagent.flush());
				const sent = follow.statements() - before;
				expect({
					read: follow.read(),
					refused,
					flushed,
					// As at d74: a latched create is not refused in the client; each flush sends it, and the store refuses it.
					sentAgain: sent > 0,
					at: subagent.getSessionFile() === follow.sibling() ? "the sibling" : subagent.getSessionFile(),
					sibling: follow.sibling() === undefined ? "no sibling" : (await db.row(follow.sibling()!))?.content,
					left: (await db.row(follow.target()!))?.content,
					replaced: follow.notices.filter(reason => reason === "replaced").length,
				}).toEqual({
					read: "absent",
					refused: "SessionWriteConflictError",
					flushed: "SessionWriteConflictError",
					sentAgain: true,
					at: "the sibling",
					sibling: "",
					left: "",
					replaced: 1,
				});
			} finally {
				await follow.close();
			}
		}, 60_000);

		it("Fresh file holding this manager's entries (r6 section 13, 07:10Z): the follow finds no copy, then the subagent transcript lands at the parent's copy before the follow's create, which is refused; a row that holds an entry this manager wrote is not taken, and the conflict is reported, as before", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const follow = await followOverForeignRow(db, { collideAtSibling: false, copyAtTarget: true });
			const { subagent } = follow;
			try {
				let refused = "";
				// Wait only for the follow's read of the parent's copy (a flush waits for the follow it started); whether
				// the create there is refused is then checked by the assertion below, not waited for.
				await until(
					async () => {
						refused = await answerName(subagent.flush());
						return follow.target() !== undefined;
					},
					30_000,
					{ what: "the follow's read of the parent's copy" },
				);
				const stored = (await db.row(follow.target()!))?.content;
				subagent.appendMessage(userTurn("the subagent's turn after the refusal"));
				const flushed = await answerName(subagent.flush());
				expect({
					read: follow.read(),
					refused,
					flushed,
					at: subagent.getSessionFile() === follow.target() ? "the parent's copy" : subagent.getSessionFile(),
					copy: count(stored, follow.first),
					unchanged: (await db.row(follow.target()!))?.content === stored,
					replaced: follow.notices.filter(reason => reason === "replaced").length,
				}).toEqual({
					read: "absent",
					refused: "SessionWriteConflictError",
					flushed: "SessionWriteConflictError",
					at: "the parent's copy",
					copy: 1,
					unchanged: true,
					replaced: 0,
				});
			} finally {
				await follow.close();
			}
		}, 60_000);

		it("No follow for a file left (r6 section 13, 06:11Z): a subagent append refused after its follow moved it to the parent's copy starts no second follow; the transcript stays in the copy while the parent goes on in the same process", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const store = await db.open({ lease: STILL });
			const parent = SessionManager.create(
				db.dir.join("project"),
				db.dir.join("sessions", "-project-"),
				store,
				OPTIONS,
			);
			parent.appendMessage(userTurn("the parent's first turn"));
			parent.appendMessage(createAssistantMessage("the parent's reply"));
			await parent.flush();
			const file = parent.getSessionFile()!;
			const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
			await store.writeText(child, subagentHeader("Worker"));
			await store.drain();
			const subagent = await SessionManager.open(child, undefined, store, OPTIONS);
			const FIRST = "the subagent's first turn";
			const LATE = "the subagent's late turn";
			subagent.appendMessage(userTurn(FIRST));
			await subagent.flush();
			const notices: string[] = [];
			subagent.onPersistenceNotice(notice => notices.push(notice.reason));
			// The subagent writes while the follow reads the parent's copy, before it moves the transcript there: that
			// write goes to the file the follow leaves, and its refusal comes after the follow.
			const readRevision = store.readStoredRevision!.bind(store);
			let appended = false;
			Object.defineProperty(store, "readStoredRevision", {
				configurable: true,
				value: async (at: string) => {
					const revision = await readRevision(at);
					if (!appended && at !== child && path.basename(at) === "Worker.jsonl") {
						appended = true;
						subagent.appendMessage(userTurn(LATE));
					}
					return revision;
				},
			});
			await db.ageLease(parent.getSessionId(), STILL.expiryMs + 30_000);
			const taker = await SessionManager.open(file, undefined, await db.open({ lease: STILL }), OPTIONS);
			try {
				taker.appendMessage(userTurn("the taker's turn"));
				await taker.flush();
				parent.appendMessage(userTurn("the parent's turn after the takeover"));
				await parent.flush().catch(() => undefined);
				await until(
					async () => {
						await subagent.flush().catch(() => undefined);
						return appended && subagent.getSessionFile() !== child;
					},
					30_000,
					{ what: "the subagent's follow" },
				);
				// The refused write of the file the follow left has settled; a flush waits for any follow it started.
				await store.drain(child).catch(() => undefined);
				await subagent.flush().catch(() => undefined);
				await subagent.flush().catch(() => undefined);
				const copy = path.join(parent.getSessionFile()!.slice(0, -".jsonl".length), "Worker.jsonl");
				const landed = subagent.getSessionFile()!;
				const content = (await db.row(landed))?.content;
				expect({
					at: landed === copy ? "the parent's copy" : landed,
					notices,
					entries: [count(content, FIRST), count(content, LATE)],
				}).toEqual({ at: "the parent's copy", notices: ["open-elsewhere"], entries: [1, 1] });
			} finally {
				await subagent.close().catch(() => undefined);
				await parent.close().catch(() => undefined);
				await taker.close().catch(() => undefined);
			}
		}, 60_000);
	});
}
