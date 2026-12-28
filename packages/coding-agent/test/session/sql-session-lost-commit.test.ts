/**
 * A session whose write the store committed without the answer reaching it. Whether it landed is unknown, so the next
 * write reads the store back first, takes what it finds of the session's as stored and sends the rest: the session
 * keeps its id and its file, and the store ends with each entry once, in order. That holds while more entries come,
 * while the store is away, however many answers are lost in a row, and for a session's very first write. A read of the
 * store that fails proves nothing about whose file it is, also in the recovery of a real other writer's conflict; a
 * file that was read and is another session's, or a lease another holder took, still moves the session off.
 * SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	TcpProxy,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

const ID = "01a1f200-0000-7000-8000-00000000000c";
const STEM = `2026-11-17T00-00-00-000Z_${ID}`;

/** One store's connections to its server: they can lose the answer to a COMMIT that landed, or refuse every statement. */
class Link {
	/** How many of the next commits that write a session's row land without their answer. */
	loseAnswers = 0;
	/** The store is away from the moment an answer is lost. */
	goesAway = false;
	lost = 0;
	away = false;
	readonly #driver: string;
	readonly #writesRow: RegExp;

	constructor(adapter: SqlSessionStorageAdapter, table: string) {
		this.#driver = adapter === "mysql" ? "MYSQL" : "POSTGRES";
		this.#writesRow = new RegExp(`\\b(?:INSERT (?:IGNORE )?INTO|UPDATE) \\S*${table}\\b`);
	}

	readonly wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const reserve = client.reserve?.bind(client);
		return {
			options: client.options,
			unsafe: this.#watch(client, { rowWritten: false }).unsafe,
			transaction: async callback => {
				this.#reach();
				const state = { rowWritten: false };
				await client.transaction(transaction => callback(this.#watch(transaction, state)));
				this.#answerCommit(state);
			},
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve && {
				reserve: async () => {
					this.#reach();
					const connection = await reserve();
					return {
						unsafe: this.#watch(connection, { rowWritten: false }).unsafe,
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			}),
		};
	};

	#reach(): void {
		if (this.away) throw this.#failure("Failed to connect", "CONNECTION_REFUSED");
	}

	#answerCommit(state: { rowWritten: boolean }): void {
		if (!state.rowWritten || this.loseAnswers === 0) return;
		state.rowWritten = false;
		this.loseAnswers--;
		this.lost++;
		if (this.goesAway) this.away = true;
		throw this.#failure("Connection closed", "CONNECTION_CLOSED");
	}

	#failure(message: string, code: string): Error {
		return Object.assign(new Error(message), { code: `ERR_${this.#driver}_${code}` });
	}

	#watch(executor: SqlSessionStorageTransaction, state: { rowWritten: boolean }): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				this.#reach();
				const answer = await executor.unsafe(query, values);
				if (this.#writesRow.test(query)) state.rowWritten = true;
				if (query === "COMMIT") this.#answerCommit(state);
				return answer;
			},
		};
	}
}

const KINDS = ["session", "subagent's transcript"] as const;

interface Rig extends AsyncDisposable {
	db: LeaseDb;
	link: Link;
	storage: SqlSessionStorage;
	manager: SessionManager;
	id: string;
	file: string;
	notices: SessionPersistenceNotice[];
}

const sessionsDir = (db: LeaseDb): string => path.join(db.dir.path(), "sessions", "-project-");

/** A store on its own {@link Link}, with the parent session that holds the turn "before", and its claim, open. */
async function openParent(adapter: SqlSessionStorageAdapter, url: string) {
	const db = await openLeaseDb(adapter, url);
	const link = new Link(adapter, db.table);
	const storage = await db.open({ lease: STILL, wrap: link.wrap });
	const file = path.join(sessionsDir(db), `${STEM}.jsonl`);
	await storage.writeText(file, transcript(ID, "before"));
	const parent = await SessionManager.open(file, sessionsDir(db), storage, { suppressBreadcrumb: true });
	await parent.claimOpenedSession();
	await parent.flush();
	return { db, link, storage, parent };
}

function openWorker(parent: SessionManager, storage: SqlSessionStorage): Promise<SessionManager> {
	const parentFile = parent.getSessionFile() ?? "";
	return SessionManager.open(path.join(parentFile.replace(/\.jsonl$/, ""), "Worker.jsonl"), undefined, storage, {
		initialCwd: "/project",
		parentSession: parentFile,
		suppressBreadcrumb: true,
	});
}

function rigOf(opened: Awaited<ReturnType<typeof openParent>>, manager: SessionManager): Rig {
	const { db, link, storage, parent } = opened;
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	return {
		db,
		link,
		storage,
		manager,
		id: manager.getSessionId(),
		file: manager.getSessionFile() ?? "",
		notices,
		async [Symbol.asyncDispose]() {
			link.away = false;
			link.goesAway = false;
			link.loseAnswers = 0;
			if (manager !== parent) await manager.close().catch(() => undefined);
			await parent.close().catch(() => undefined);
			await storage.drain().catch(() => undefined);
			await db[Symbol.asyncDispose]();
		},
	};
}

/** The parent session, or a subagent's transcript under it, that holds the turn "before". */
async function openRig(
	adapter: SqlSessionStorageAdapter,
	url: string,
	kind: (typeof KINDS)[number] = "session",
): Promise<Rig> {
	const opened = await openParent(adapter, url);
	if (kind === "session") return rigOf(opened, opened.parent);
	const worker = await openWorker(opened.parent, opened.storage);
	worker.appendMessage(userTurn("before"));
	await worker.flush();
	return rigOf(opened, worker);
}

/** The stored lines of `file` after its header, each turn's by its text; a line that does not follow the one before it says so. */
async function storedTurns(db: LeaseDb, file: string): Promise<string[]> {
	const lines = ((await db.row(file))?.content ?? "").split("\n").filter(line => line.trim().length > 0);
	const turns: string[] = [];
	let last: string | null = null;
	for (const line of lines) {
		const entry = JSON.parse(line) as {
			type: string;
			id: string;
			parentId?: string | null;
			message?: { content: string };
		};
		if (entry.type === "session" || entry.type === "title") continue;
		const text = entry.type === "message" ? entry.message?.content : entry.type;
		turns.push(`${text}${entry.parentId === last ? "" : " (out of order)"}`);
		last = entry.id;
	}
	return turns;
}

const turnLines = (content: string): string[] => content.split("\n").filter(line => line.includes('"type":"message"'));

/** What `work` settles with. */
const settled = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "stored",
		(error: unknown) => String(error),
	);

/** Append `text` with its COMMIT's answer lost, and wait until the session heard of the failure. */
async function appendUnanswered({ link, manager }: Rig, text: string): Promise<void> {
	const lost = link.lost;
	link.loseAnswers = 1;
	const failed = Promise.withResolvers<void>();
	const stop = manager.onPersistenceError(() => failed.resolve());
	manager.appendMessage(userTurn(text));
	await failed.promise;
	stop();
	expect(link.lost).toBe(lost + 1);
}

/** Run `during` once, before or after the store's index is loaded again for the next read-back of `file`. */
function onReadBack(storage: SqlSessionStorage, file: string, when: "before" | "after", during: () => void): void {
	const refresh = storage.refresh.bind(storage);
	let ran = false;
	vi.spyOn(storage, "refresh").mockImplementation(async scope => {
		const first = !ran && scope?.paths?.includes(file) === true;
		if (first) ran = true;
		if (first && when === "before") during();
		await refresh(scope);
		if (first && when === "after") during();
	});
}

/** Replace the row of `file` with `content`, as another process that claims nothing does. */
async function replaceRow(db: LeaseDb, file: string, content: string): Promise<void> {
	const other = await db.open({ claims: false });
	await other.writeText(file, content);
	await other.drain();
}

let exclusive: string | undefined;
beforeEach(() => {
	exclusive = process.env.OMP_SESSION_EXCLUSIVE;
	delete process.env.OMP_SESSION_EXCLUSIVE;
});
afterEach(() => {
	restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive);
	vi.restoreAllMocks();
});

/** Under `OMP_SESSION_EXCLUSIVE=1` a session that would move ends the process instead: count that, and go on. */
function exclusiveExits(): () => number {
	process.env.OMP_SESSION_EXCLUSIVE = "1";
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as unknown as typeof process.exit);
	return () => exit.mock.calls.length;
}

const POSTGRES = LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;

/** Wait until `manager` has stored all it owes: a login refused just before logins pass again can still fail a flush. */
const storedAgain = (manager: SessionManager): Promise<void> =>
	until(async () => (await settled(manager.flush())) === "stored", 5000);

describe.skipIf(!POSTGRES)("a pooler that ends a session's logins with client_login_timeout (postgres)", () => {
	it("answers no claim, append, read-back or heartbeat: the session keeps its id and its claim, and stores each entry once", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES ?? "");
		const proxy = TcpProxy.for(POSTGRES ?? "");
		try {
			const lease = { expiryMs: 6000, heartbeatMs: 500 };
			const storage = await db.open({ dsn: proxy.urlFor(POSTGRES ?? ""), lease });
			const file = path.join(sessionsDir(db), `${STEM}.jsonl`);
			await storage.writeText(file, transcript(ID, "before"));
			const manager = await SessionManager.open(file, sessionsDir(db), storage, { suppressBreadcrumb: true });
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));
			const refusal = "PostgresError: client_login_timeout";
			// A read that needs a login shows that the pool has given up every ended connection.
			const refuseLogins = async (): Promise<void> => {
				proxy.refuseLogins("client_login_timeout");
				await until(async () => (await settled(storage.readText(file))) === refusal, 5000);
			};

			await refuseLogins();
			manager.appendMessage(userTurn("claimed first"));
			const claim = await settled(manager.flush());
			proxy.refuseLogins(undefined);
			await storedAgain(manager);

			await refuseLogins();
			manager.appendMessage(userTurn("appended"));
			const append = await settled(manager.flush());
			const readBack = await settled(manager.flush());
			// Two intervals with nothing sent but the heartbeat.
			const refused = proxy.loginsRefused;
			await until(() => proxy.loginsRefused >= refused + 2, 5000);
			proxy.refuseLogins(undefined);
			await storedAgain(manager);

			expect({
				claim,
				append,
				readBack,
				lost: storage.sessionClaimLost?.(ID),
				id: manager.getSessionId(),
				notices,
				turns: await storedTurns(db, file),
			}).toEqual({
				claim: refusal,
				append: refusal,
				readBack: refusal,
				lost: false,
				id: ID,
				notices: [],
				turns: ["before", "claimed first", "appended"],
			});
			await manager.close();
		} finally {
			proxy.stop();
		}
	}, 40_000);
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a session's write that a ${adapter} store commits without its answer`, () => {
		for (const kind of KINDS) {
			it(`leaves a ${kind} its id and each entry stored once, in order, when more entries come before and during the read-back`, async () => {
				await using rig = await openRig(adapter, url ?? "", kind);
				const { db, storage, manager, id, file, notices } = rig;
				await appendUnanswered(rig, "answer lost");
				const landed = (await db.row(file))?.content ?? "";
				onReadBack(storage, file, "before", () => {
					manager.appendMessage(userTurn("during the read-back"));
				});
				manager.appendMessage(userTurn("after it"));
				const flushed = await settled(manager.flush());
				const content = (await db.row(file))?.content ?? "";
				expect({
					flushed,
					notices,
					id: manager.getSessionId(),
					turns: await storedTurns(db, file),
					landedLinesKept: turnLines(landed).join("\n") === turnLines(content).slice(0, 2).join("\n"),
				}).toEqual({
					flushed: "stored",
					notices: [],
					id,
					turns: ["before", "answer lost", "after it", "during the read-back"],
					landedLinesKept: true,
				});
			}, 30_000);

			it(`leaves a ${kind} its id while the store is away, with the store's own error from flush(), and stores the rest after it`, async () => {
				await using rig = await openRig(adapter, url ?? "", kind);
				const { db, link, storage, manager, id, file, notices } = rig;
				await appendUnanswered(rig, "answer lost");
				onReadBack(storage, file, "after", () => {
					link.away = true;
				});
				manager.appendMessage(userTurn("after it"));
				const duringTheRead = await settled(manager.flush());
				manager.appendMessage(userTurn("while the store is away"));
				const whileAway = await settled(manager.flush());
				const idWhileAway = manager.getSessionId();
				link.away = false;
				const flushed = await settled(manager.flush());
				expect({
					duringTheRead,
					whileAway,
					idWhileAway,
					flushed,
					notices,
					id: manager.getSessionId(),
					turns: await storedTurns(db, file),
				}).toEqual({
					duringTheRead: "Error: Failed to connect",
					whileAway: "Error: Failed to connect",
					idWhileAway: id,
					flushed: "stored",
					notices: [],
					id,
					turns: ["before", "answer lost", "after it", "while the store is away"],
				});
			}, 30_000);

			it(`does not end the process of a ${kind} under OMP_SESSION_EXCLUSIVE=1`, async () => {
				const exits = exclusiveExits();
				await using rig = await openRig(adapter, url ?? "", kind);
				const { db, link, storage, manager, id, file } = rig;
				await appendUnanswered(rig, "answer lost");
				onReadBack(storage, file, "after", () => {
					link.away = true;
				});
				manager.appendMessage(userTurn("after it"));
				await settled(manager.flush());
				link.away = false;
				const flushed = await settled(manager.flush());
				expect({
					exits: exits(),
					flushed,
					id: manager.getSessionId(),
					turns: await storedTurns(db, file),
				}).toEqual({ exits: 0, flushed: "stored", id, turns: ["before", "answer lost", "after it"] });
			}, 30_000);
		}

		it("keeps an in-place edit owed, and stores it once the store is back", async () => {
			await using rig = await openRig(adapter, url ?? "");
			const { db, link, manager, id, file, notices } = rig;
			link.goesAway = true;
			await appendUnanswered(rig, "answer lost");
			manager.updateEntryBody("m1", entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = "edited in place";
			});
			const whileAway = [await settled(manager.rewriteEntries()), await settled(manager.rewriteEntries())];
			link.away = false;
			const rewritten = await settled(manager.rewriteEntries());
			manager.appendMessage(userTurn("after it"));
			const flushed = await settled(manager.flush());
			expect({
				storedWhileAway: whileAway.includes("stored"),
				rewritten,
				flushed,
				notices,
				id: manager.getSessionId(),
				turns: await storedTurns(db, file),
			}).toEqual({
				storedWhileAway: false,
				rewritten: "stored",
				flushed: "stored",
				notices: [],
				id,
				turns: ["edited in place", "answer lost", "after it"],
			});
		}, 30_000);

		it("stores a whole rewrite whose own answer was lost, by the close at the latest, and the entries after it", async () => {
			await using rig = await openRig(adapter, url ?? "");
			const { db, link, manager, id, file, notices } = rig;
			manager.updateEntryBody("m1", entry => {
				if (entry.type === "message" && entry.message.role === "user") entry.message.content = "edited in place";
			});
			link.goesAway = true;
			link.loseAnswers = 1;
			const lost = await settled(manager.rewriteEntries());
			link.away = false;
			manager.appendMessage(userTurn("after it"));
			const flushed = await settled(manager.flush());
			const closed = await settled(manager.close());
			expect({
				reportedStored: lost === "stored",
				flushed,
				closed,
				notices,
				id: manager.getSessionId(),
				turns: await storedTurns(db, file),
			}).toEqual({
				reportedStored: false,
				flushed: "stored",
				closed: "stored",
				notices: [],
				id,
				turns: ["edited in place", "after it"],
			});
		}, 30_000);

		it("never counts as another writer's race: the session keeps its id through more lost answers than those would take to move it", async () => {
			await using rig = await openRig(adapter, url ?? "");
			const { db, link, manager, id, file, notices } = rig;
			const turns = ["before"];
			for (let n = 1; n <= 6; n++) {
				link.loseAnswers = 1;
				turns.push(`turn ${n}`);
				manager.appendMessage(userTurn(`turn ${n}`));
				await settled(manager.flush());
			}
			const flushed = await settled(manager.flush());
			expect({
				lost: link.lost,
				flushed,
				notices,
				id: manager.getSessionId(),
				turns: await storedTurns(db, file),
			}).toEqual({ lost: 6, flushed: "stored", notices: [], id, turns });
		}, 30_000);

		for (const started of ["a new session", "a session under a launcher's id", "a subagent"] as const) {
			it(`leaves ${started} whose first write it was its id and every entry stored once, in order`, async () => {
				const opened = await openParent(adapter, url ?? "");
				const { db, link, storage } = opened;
				link.goesAway = true;
				link.loseAnswers = 1;
				// A subagent's transcript is written as it opens; any other new session's at its first entry.
				const manager =
					started === "a subagent"
						? await openWorker(opened.parent, storage)
						: SessionManager.create(
								"/project",
								sessionsDir(db),
								storage,
								started === "a new session" ? undefined : { sessionId: "01a1f200-0000-7000-8000-0000000000aa" },
							);
				await using rig = rigOf(opened, manager);
				const { id, file, notices } = rig;
				manager.appendMessage(userTurn("first"));
				await manager.ensureOnDisk().catch(() => undefined);
				await settled(manager.flush());
				const lost = link.lost;
				link.away = false;
				manager.appendMessage(userTurn("second"));
				const flushed = await settled(manager.flush());
				expect({
					lost,
					flushed,
					notices,
					id: manager.getSessionId(),
					turns: await storedTurns(db, file),
				}).toEqual({
					lost: 1,
					flushed: "stored",
					notices: [],
					id,
					turns: ["first", "second"],
				});
			}, 30_000);
		}

		for (const { row, header, outcome } of [
			{ row: "another session's", header: "01a1f200-0000-7000-8000-0000000000ff", outcome: "moves off it" },
			{ row: "another writer's under its own id", header: undefined, outcome: "leaves it alone and says so" },
		]) {
			it(`${outcome} when the row a new session's first write may have made is ${row}`, async () => {
				const opened = await openParent(adapter, url ?? "");
				const { db, link, storage } = opened;
				const manager = SessionManager.create("/project", sessionsDir(db), storage);
				await using rig = rigOf(opened, manager);
				const { id, file, notices } = rig;
				link.goesAway = true;
				link.loseAnswers = 1;
				manager.appendMessage(userTurn("first"));
				await manager.ensureOnDisk().catch(() => undefined);
				await settled(manager.flush());
				const theirs = transcript(header ?? id, "their turn");
				await replaceRow(db, file, theirs);
				link.away = false;
				manager.appendMessage(userTurn("second"));
				const flushed = await settled(manager.flush());
				const now = manager.getSessionFile() ?? "";
				expect({
					flushed: flushed.replace(/:.*/s, ""),
					notices: notices.map(notice => notice.reason),
					moved: manager.getSessionId() !== id,
					theirs: (await db.row(file))?.content,
					ours: now === file ? undefined : await storedTurns(db, now),
				}).toEqual(
					header
						? { flushed: "stored", notices: ["replaced"], moved: true, theirs, ours: ["first", "second"] }
						: {
								flushed: "SessionWriteConflictError",
								notices: [],
								moved: false,
								theirs,
								ours: undefined,
							},
				);
			}, 30_000);
		}

		it("is reported by flush() and close() as not stored when the process ends before the store is back, and the closed transcript is sent after it", async () => {
			await using rig = await openRig(adapter, url ?? "", "subagent's transcript");
			const { db, link, storage, manager, file } = rig;
			link.goesAway = true;
			await appendUnanswered(rig, "answer lost");
			manager.appendMessage(userTurn("after it"));
			const flushed = await settled(manager.flush());
			manager.seal();
			const closed = await settled(manager.close());
			const held = manager.holdsTranscript();
			link.away = false;
			const next = SessionManager.create("/project", sessionsDir(db), storage);
			next.appendMessage(userTurn("another session's write lands"));
			await next.ensureOnDisk();
			await next.close();
			expect({ flushed, closed, held, turns: await storedTurns(db, file) }).toEqual({
				flushed: "Error: Failed to connect",
				closed: "Error: Failed to connect",
				held: true,
				turns: ["before", "answer lost", "after it"],
			});
		}, 30_000);

		// A SQLite claim is an OS lock this process keeps while it runs: no other holder can take it.
		it.skipIf(adapter === "sqlite")(
			"still leaves the session to a holder that took its lease meanwhile, with every entry in the sibling",
			async () => {
				await using rig = await openRig(adapter, url ?? "");
				const { db, link, manager, id, file, notices } = rig;
				link.goesAway = true;
				await appendUnanswered(rig, "answer lost");
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				const other = await db.open({ lease: STILL });
				const release = await other.acquireSessionClaim?.(ID, file);
				const theirs = (await db.row(file))?.content;
				link.away = false;
				manager.appendMessage(userTurn("after it"));
				const flushed = await settled(manager.flush());
				const sibling = manager.getSessionFile() ?? "";
				expect({
					taken: typeof release,
					flushed,
					notices,
					moved: manager.getSessionId() !== id,
					left: (await db.row(file))?.content === theirs,
					turns: await storedTurns(db, sibling),
				}).toEqual({
					taken: "function",
					flushed: "stored",
					notices: [{ reason: "open-elsewhere", from: file, to: sibling }],
					moved: true,
					left: true,
					turns: ["before", "answer lost", "after it"],
				});
				release?.();
			},
			30_000,
		);

		it.skipIf(adapter === "sqlite")(
			"is reported as not stored by flush() and close() when a holder that took the lease stops the session under OMP_SESSION_EXCLUSIVE=1",
			async () => {
				const exits = exclusiveExits();
				await using rig = await openRig(adapter, url ?? "");
				const { db, link, manager, id, file } = rig;
				link.goesAway = true;
				await appendUnanswered(rig, "answer lost");
				await db.ageLease(ID, STILL.expiryMs + 60_000);
				const other = await db.open({ lease: STILL });
				const release = await other.acquireSessionClaim?.(ID, file);
				link.away = false;
				manager.appendMessage(userTurn("after it"));
				const flushed = await settled(manager.flush());
				const closed = await settled(manager.close());
				expect({
					exits: exits(),
					flushed: flushed.replace(/:.*/s, ""),
					closed: closed.replace(/:.*/s, ""),
					id: manager.getSessionId(),
					turns: await storedTurns(db, file),
				}).toEqual({
					exits: 1,
					flushed: "SessionExclusiveStopError",
					closed: "SessionExclusiveStopError",
					id,
					turns: ["before", "answer lost"],
				});
				release?.();
			},
			30_000,
		);

		it("still leaves the file to another session that replaced it meanwhile", async () => {
			await using rig = await openRig(adapter, url ?? "");
			const { db, manager, id, file, notices } = rig;
			await appendUnanswered(rig, "answer lost");
			const theirs = transcript(
				"01a1f200-0000-7000-8000-0000000000ff",
				"another session's turn, longer than ours was",
			);
			await replaceRow(db, file, theirs);
			manager.appendMessage(userTurn("after it"));
			const flushed = await settled(manager.flush());
			const sibling = manager.getSessionFile() ?? "";
			expect({
				flushed,
				notices,
				moved: manager.getSessionId() !== id,
				left: (await db.row(file))?.content,
				turns: await storedTurns(db, sibling),
			}).toEqual({
				flushed: "stored",
				notices: [{ reason: "replaced", from: file, to: sibling }],
				moved: true,
				left: theirs,
				turns: ["before", "answer lost", "after it"],
			});
		}, 30_000);

		it("keeps the turn an older build appended meanwhile, beside its own", async () => {
			await using rig = await openRig(adapter, url ?? "");
			const { db, manager, id, file, notices } = rig;
			await appendUnanswered(rig, "answer lost");
			await appendAsOlderBuild(db, file, "older", "the older build's turn");
			manager.appendMessage(userTurn("after it"));
			const flushed = await settled(manager.flush());
			expect({ flushed, notices, id: manager.getSessionId(), turns: await turnsStored(db, file) }).toEqual({
				flushed: "stored",
				notices: [],
				id,
				turns: ["after it", "answer lost", "before", "the older build's turn"],
			});
		}, 30_000);
	});

	describe.skipIf(!url)(`the recovery of an older build's append on a ${adapter} store`, () => {
		for (const { what, when, away } of [
			{ what: "another entry of the session's comes while it reads", when: "before", away: false },
			{ what: "the store goes away while it reads", when: "after", away: true },
		] as const) {
			it(`keeps the session's id, and every entry stored once, when ${what}`, async () => {
				await using rig = await openRig(adapter, url ?? "");
				const { db, link, storage, manager, id, file, notices } = rig;
				await appendAsOlderBuild(db, file, "older", "the older build's turn");
				onReadBack(storage, file, when, () => {
					if (away) link.away = true;
					else manager.appendMessage(userTurn("while it reads"));
				});
				manager.appendMessage(userTurn("refused"));
				const first = await settled(manager.flush());
				if (away) manager.appendMessage(userTurn("while it reads"));
				link.away = false;
				const flushed = await settled(manager.flush());
				expect({ first, flushed, notices, id: manager.getSessionId(), turns: await turnsStored(db, file) }).toEqual(
					{
						first: away ? "Error: Failed to connect" : "stored",
						flushed: "stored",
						notices: [],
						id,
						turns: ["before", "refused", "the older build's turn", "while it reads"],
					},
				);
			}, 30_000);
		}
	});
}

/** The texts of the stored turns, sorted: which are there, and how often, whatever branch each is on. */
async function turnsStored(db: LeaseDb, file: string): Promise<string[]> {
	return (await storedTurns(db, file)).map(turn => turn.replace(" (out of order)", "")).sort();
}
