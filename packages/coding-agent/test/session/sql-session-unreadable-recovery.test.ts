/**
 * After a write conflict a session reads its file back, to keep what another writer added. A read that got no answer
 * says nothing of the file, on every store and for every error but one that found a directory at the path or a file
 * above it: the session keeps its id and its entries, reports the failure, and reads again at its next write, flush
 * or close. A close reads such a file up to three times; a close whose reads all get no answer leaves the file as it
 * is and stores the transcript in a sibling, once the store takes it, or stops the session under
 * `OMP_SESSION_EXCLUSIVE=1`; a subagent's transcript goes to a sibling under that variable too, and its session goes
 * on. A file that now holds another session's journal moves the session off it, or stops it under that variable. A
 * file that holds no session header (nothing, or a first record that is not a session's header) is the session's own,
 * damaged: its bytes are kept beside it, and the session keeps its id and stores its whole transcript there again. A
 * store in memory and SQLite always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import {
	SessionExclusiveStopError,
	SessionManager,
	type SessionPersistenceNotice,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	rejection,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";
import { storeUnreachable } from "../helpers/store-unreachable";

const ID = "01a1f200-0000-7000-8000-0000000004ea";
const WORKER = "01a1f200-0000-7000-8000-0000000004ec";

/**
 * A store's connections to its server, which refuse every statement while `away`, and the next one with `failNext`.
 * With `dropsNextSelect` the server takes the connection and closes it at the next `SELECT`. With `losesNextAnswer` it
 * commits the next write and is `away` before it says so.
 */
class Link {
	away = false;
	failNext: Error | undefined;
	dropsNextSelect = false;
	losesNextAnswer = false;

	readonly wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
		const reserve = client.reserve?.bind(client);
		return {
			options: client.options,
			unsafe: this.#watch(client).unsafe,
			transaction: async callback => {
				this.#reach();
				await client.transaction(transaction => callback(this.#watch(transaction)));
				this.#answerCommit();
			},
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve && {
				reserve: async () => {
					this.#reach();
					const connection = await reserve();
					const { unsafe } = this.#watch(connection);
					return {
						unsafe: async (query, values) => {
							const rows = await unsafe(query, values);
							if (query === "COMMIT") this.#answerCommit();
							return rows;
						},
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			}),
		};
	};

	#answerCommit(): void {
		if (!this.losesNextAnswer) return;
		this.losesNextAnswer = false;
		this.away = true;
		throw Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
	}

	#reach(): void {
		const failure = this.failNext;
		this.failNext = undefined;
		if (failure) throw failure;
		if (this.away) throw Object.assign(new Error("Failed to connect"), { code: "ERR_POSTGRES_CONNECTION_REFUSED" });
	}

	#watch(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values) => {
				if (this.dropsNextSelect && query.startsWith("SELECT ")) {
					this.dropsNextSelect = false;
					throw Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
				}
				this.#reach();
				return executor.unsafe(query, values);
			},
		};
	}
}

/** Session {@link ID} open on its own {@link Link}, its file changed since by an older build, which claims nothing. */
async function changedByAnOlderBuild(db: LeaseDb) {
	const link = new Link();
	const storage = await db.open({ lease: STILL, wrap: link.wrap });
	const file = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	await storage.writeText(file, transcript(ID, "before"));
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	await manager.claimOpenedSession({});
	await manager.flush();
	await appendAsOlderBuild(db, file, "older", "the older build's turn");
	return { link, storage, file, manager, notices };
}

/** Run `during` once, before or after the next recovery loads the stored size of `file` again, ahead of its read. */
function onNextReadBack(storage: SqlSessionStorage, file: string, when: "before" | "after", during: () => void): void {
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

/** The texts of the user turns stored in `file`, sorted: which are there, and how often. */
async function storedTurns(db: LeaseDb, file: string): Promise<string[]> {
	return ((await db.row(file))?.content ?? "")
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as { type: string; message?: { content: string } })
		.flatMap(entry => (entry.type === "message" && entry.message ? [entry.message.content] : []))
		.sort();
}

/** Save another session on `storage`: its landed write sends what a refused close held, and its close waits for it. */
async function saveAnotherSession(storage: SqlSessionStorage, file: string): Promise<void> {
	const other = SessionManager.create("/project", path.dirname(file), storage, { suppressBreadcrumb: true });
	other.appendMessage(userTurn("another session's turn"));
	await other.ensureOnDisk();
	await other.close();
}

const settled = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "stored",
		(error: unknown) => String(error),
	);

let exclusive: string | undefined;
beforeEach(() => {
	exclusive = process.env.OMP_SESSION_EXCLUSIVE;
	delete process.env.OMP_SESSION_EXCLUSIVE;
});
afterEach(() => {
	restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive);
	vi.restoreAllMocks();
});

/** Under `OMP_SESSION_EXCLUSIVE=1` a session that may not go on ends the process: count that instead. */
function exclusiveExits(): () => number {
	process.env.OMP_SESSION_EXCLUSIVE = "1";
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as unknown as typeof process.exit);
	return () => exit.mock.calls.length;
}

/** A file that answers the read with another session's journal. */
const ANOTHER_SESSION = transcript("01a1f200-0000-7000-8000-0000000004eb", "another session");

/** What a file can hold that answers the read with no session header: the session's own file, damaged. */
const NO_SESSION_HEADER = [
	["nothing", ""],
	["no session header", "not a session\n"],
	[
		"an entry without its header",
		`${JSON.stringify({
			type: "message",
			id: "orphan",
			parentId: null,
			timestamp: "2026-11-17T00:00:09.000Z",
			message: userTurn("an entry without its header"),
		})}\n`,
	],
] as const;

async function writeAsOlderBuild(db: LeaseDb, file: string, body: string): Promise<void> {
	const older = await db.open({ claims: false });
	await older.writeText(file, body);
	await older.drain();
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a session whose file cannot be read back after a write conflict (${adapter})`, () => {
		it("keeps its id and stores each entry once when another entry of its own is refused during the read", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { storage, file, manager, notices } = await changedByAnOlderBuild(db);
			onNextReadBack(storage, file, "before", () => {
				manager.appendMessage(userTurn("mine during the read"));
			});
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			expect({ flushed, notices, id: manager.getSessionId(), turns: await storedTurns(db, file) }).toEqual({
				flushed: "stored",
				notices: [],
				id: ID,
				turns: ["before", "mine", "mine during the read", "the older build's turn"],
			});
			await manager.close();
		}, 30_000);

		for (const next of ["flush", "close"] as const) {
			it(`reports the store's error while the store is away, and stores each entry once at its next ${next}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { link, storage, file, manager, notices } = await changedByAnOlderBuild(db);
				onNextReadBack(storage, file, "after", () => {
					link.away = true;
				});
				manager.appendMessage(userTurn("mine"));
				const whileAway = await settled(manager.flush());
				const heldAway = manager.getEntries().length;
				link.away = false;
				if (next === "close") manager.seal();
				const after = await settled(next === "flush" ? manager.flush() : manager.close());
				expect({
					whileAway,
					heldAway,
					after,
					failure: manager.getPersistenceFailure(),
					notices,
					id: manager.getSessionId(),
					turns: await storedTurns(db, file),
				}).toEqual({
					whileAway: "Error: Failed to connect",
					heldAway: 2,
					after: "stored",
					failure: undefined,
					notices: [],
					id: ID,
					turns: ["before", "mine", "the older build's turn"],
				});
				if (next === "flush") await manager.close();
			}, 30_000);
		}

		it("stores its entry in its own file when the store comes back once the close's first read has failed", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { link, storage, file, manager, notices } = await changedByAnOlderBuild(db);
			onNextReadBack(storage, file, "after", () => {
				link.away = true;
			});
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			// The read-back is the first thing the close asks the store; the close's second read is answered.
			link.away = false;
			link.failNext = storeUnreachable("the server is away");
			manager.seal();
			const closed = await settled(manager.close());
			expect({ flushed, closed, notices, id: manager.getSessionId(), turns: await storedTurns(db, file) }).toEqual({
				flushed: "Error: Failed to connect",
				closed: "stored",
				notices: [],
				id: ID,
				turns: ["before", "mine", "the older build's turn"],
			});
		}, 30_000);

		it("leaves the file to its other writer and stores its entry in a sibling when the store stays away through every read of the close", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { link, storage, file, manager, notices } = await changedByAnOlderBuild(db);
			const left = (await db.row(file))?.content;
			onNextReadBack(storage, file, "after", () => {
				link.away = true;
			});
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			manager.seal();
			const closed = await settled(manager.close());
			const held = manager.holdsTranscript();
			link.away = false;
			await saveAnotherSession(storage, file);
			const sibling = manager.getSessionFile() ?? "";
			expect({
				flushed,
				landedAtClose: closed === "stored",
				held,
				notices,
				left: (await db.row(file))?.content,
				moved: await storedTurns(db, sibling),
				stillHeld: manager.holdsTranscript(),
			}).toEqual({
				flushed: "Error: Failed to connect",
				landedAtClose: false,
				held: true,
				notices: [{ reason: "replaced", from: file, to: sibling }],
				left,
				moved: ["before", "mine"],
				stillHeld: false,
			});
		}, 30_000);

		it("leaves the file to its other writer and stores its entry in a sibling when the store loads the file's size and then drops each read of it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { link, storage, file, manager, notices } = await changedByAnOlderBuild(db);
			const left = (await db.row(file))?.content;
			const refresh = storage.refresh.bind(storage);
			const refreshes = vi.spyOn(storage, "refresh").mockImplementation(async scope => {
				await refresh(scope);
				if (scope?.paths?.includes(file)) link.dropsNextSelect = true;
			});
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			manager.seal();
			const closed = await settled(manager.close());
			refreshes.mockRestore();
			await saveAnotherSession(storage, file);
			const sibling = manager.getSessionFile() ?? "";
			expect({
				flushed,
				closed,
				notices,
				left: (await db.row(file))?.content,
				moved: await storedTurns(db, sibling),
			}).toEqual({
				flushed: "Error: Connection closed",
				closed: "stored",
				notices: [{ reason: "replaced", from: file, to: sibling }],
				left,
				moved: ["before", "mine"],
			});
		}, 30_000);

		it("stops at its close under OMP_SESSION_EXCLUSIVE=1 when the store is still away, leaving that file as it is and writing no other", async () => {
			const exits = exclusiveExits();
			await using db = await openLeaseDb(adapter, url ?? "");
			const { link, storage, file, manager, notices } = await changedByAnOlderBuild(db);
			const left = (await db.row(file))?.content;
			onNextReadBack(storage, file, "after", () => {
				link.away = true;
			});
			manager.appendMessage(userTurn("mine"));
			await settled(manager.flush());
			const exitsWhileOpen = exits();
			manager.seal();
			const closed = await rejection(manager.close());
			await until(() => exits() > 0, 10_000, { what: "the stop to end the process" });
			link.away = false;
			expect({
				exitsWhileOpen,
				stop: closed instanceof SessionExclusiveStopError ? closed.reason : closed,
				held: manager.holdsTranscript(),
				notices,
				id: manager.getSessionId(),
				left: (await db.row(file))?.content,
				paths: await db.paths(),
			}).toEqual({
				exitsWhileOpen: 0,
				stop: "replaced",
				held: false,
				notices: [],
				id: ID,
				left,
				paths: [file],
			});
		}, 30_000);

		for (const [cause, conflict, stored, moved] of [
			[
				"an older build added an entry",
				async (db: LeaseDb, _link: Link, subagent: SessionManager) => {
					await appendAsOlderBuild(db, subagent.getSessionFile() ?? "", "older", "the older build's turn");
				},
				["the older build's turn", "the subagent's turn"],
				["mine", "the subagent's turn"],
			],
			[
				"the store went away before it answered the subagent's own write",
				async (_db: LeaseDb, link: Link, subagent: SessionManager) => {
					link.losesNextAnswer = true;
					subagent.appendMessage(userTurn("stored without an answer"));
					await settled(subagent.flush());
					link.away = false;
				},
				["stored without an answer", "the subagent's turn"],
				["mine", "stored without an answer", "the subagent's turn"],
			],
		] as const) {
			// SQLite answers in this process: its store finds its own write there and meets no conflict.
			if (stored[0] === "stored without an answer" && adapter !== "postgres") continue;
			it(`moves a subagent's transcript to a sibling at its close under OMP_SESSION_EXCLUSIVE=1 with the store away, when ${cause}, and its session goes on`, async () => {
				const exits = exclusiveExits();
				await using db = await openLeaseDb(adapter, url ?? "");
				const link = new Link();
				const storage = await db.open({ lease: STILL, wrap: link.wrap });
				const file = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(file, transcript(ID, "before"));
				const session = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
				await session.claimOpenedSession({});
				const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
				await storage.writeText(child, transcript(WORKER, "the subagent's turn"));
				const subagent = await SessionManager.open(child, undefined, storage, { suppressBreadcrumb: true });
				await subagent.flush();
				await conflict(db, link, subagent);
				onNextReadBack(storage, child, "after", () => {
					link.away = true;
				});
				subagent.appendMessage(userTurn("mine"));
				const flushed = await settled(subagent.flush());
				subagent.seal();
				await settled(subagent.close());
				link.away = false;
				session.appendMessage(userTurn("the session goes on"));
				await session.flush();
				await storage.drain();
				const sibling = subagent.getSessionFile() ?? "";
				expect({
					flushed,
					exits: exits(),
					left: await storedTurns(db, child),
					beside: path.dirname(sibling) === path.dirname(child) && sibling !== child,
					moved: await storedTurns(db, sibling),
					id: session.getSessionId(),
					session: await storedTurns(db, file),
				}).toEqual({
					flushed: "Error: Failed to connect",
					exits: 0,
					left: [...stored],
					beside: true,
					moved: [...moved],
					id: ID,
					session: ["before", "the session goes on"],
				});
				await session.close();
			}, 30_000);
		}

		it("goes on under OMP_SESSION_EXCLUSIVE=1 however often the read fails, and stores each entry once after it", async () => {
			const exits = exclusiveExits();
			await using db = await openLeaseDb(adapter, url ?? "");
			const { link, storage, file, manager } = await changedByAnOlderBuild(db);
			onNextReadBack(storage, file, "after", () => {
				link.away = true;
			});
			const whileAway: string[] = [];
			for (const text of ["mine 1", "mine 2", "mine 3", "mine 4", "mine 5"]) {
				manager.appendMessage(userTurn(text));
				whileAway.push(await settled(manager.flush()));
			}
			link.away = false;
			const after = await settled(manager.flush());
			expect({
				whileAway: [...new Set(whileAway)],
				after,
				exits: exits(),
				id: manager.getSessionId(),
				turns: await storedTurns(db, file),
			}).toEqual({
				whileAway: ["Error: Failed to connect"],
				after: "stored",
				exits: 0,
				id: ID,
				turns: ["before", "mine 1", "mine 2", "mine 3", "mine 4", "mine 5", "the older build's turn"],
			});
			await manager.close();
		}, 60_000);

		it("keeps its id when the read fails with an error that has no code, and stores each entry once at its next flush", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { link, storage, file, manager, notices } = await changedByAnOlderBuild(db);
			onNextReadBack(storage, file, "after", () => {
				link.failNext = new Error("the driver gave no code");
			});
			manager.appendMessage(userTurn("mine"));
			const unread = await settled(manager.flush());
			const after = await settled(manager.flush());
			expect({ unread, after, notices, id: manager.getSessionId(), turns: await storedTurns(db, file) }).toEqual({
				unread: "Error: the driver gave no code",
				after: "stored",
				notices: [],
				id: ID,
				turns: ["before", "mine", "the older build's turn"],
			});
			await manager.close();
		}, 30_000);

		for (const code of ["EISDIR", "ENOTDIR"]) {
			it(`goes on in a sibling, its entry stored there, when the store answers ${code}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { link, storage, file, manager, notices } = await changedByAnOlderBuild(db);
				onNextReadBack(storage, file, "after", () => {
					link.failNext = Object.assign(new Error(`${code}: read`), { code });
				});
				manager.appendMessage(userTurn("mine"));
				const flushed = await settled(manager.flush());
				const sibling = manager.getSessionFile() ?? "";
				expect({
					flushed,
					notices,
					left: await storedTurns(db, file),
					moved: await storedTurns(db, sibling),
				}).toEqual({
					flushed: "stored",
					notices: [{ reason: "replaced", from: file, to: sibling }],
					left: ["before", "the older build's turn"],
					moved: ["before", "mine"],
				});
				await manager.close();
			}, 30_000);
		}

		it("goes on in a sibling, its entry stored there, when the file holds another session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { file, manager, notices } = await changedByAnOlderBuild(db);
			await writeAsOlderBuild(db, file, ANOTHER_SESSION);
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			const sibling = manager.getSessionFile() ?? "";
			expect({
				flushed,
				notices,
				left: (await db.row(file))?.content,
				moved: await storedTurns(db, sibling),
			}).toEqual({
				flushed: "stored",
				notices: [{ reason: "replaced", from: file, to: sibling }],
				left: ANOTHER_SESSION,
				moved: ["before", "mine"],
			});
			await manager.close();
		}, 30_000);

		it("stops under OMP_SESSION_EXCLUSIVE=1 when the file holds another session, leaving that file as it is", async () => {
			const exits = exclusiveExits();
			await using db = await openLeaseDb(adapter, url ?? "");
			const { file, manager } = await changedByAnOlderBuild(db);
			await writeAsOlderBuild(db, file, ANOTHER_SESSION);
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			expect({
				stopped: exits() > 0,
				refused: flushed !== "stored",
				left: (await db.row(file))?.content,
			}).toEqual({
				stopped: true,
				refused: true,
				left: ANOTHER_SESSION,
			});
			await manager.close().catch(() => undefined);
		}, 30_000);

		for (const [held, body] of NO_SESSION_HEADER) {
			for (const exclusive of [false, true]) {
				it(`keeps its id${exclusive ? " under OMP_SESSION_EXCLUSIVE=1" : ""} when the file holds ${held}, keeping those bytes beside it and storing its whole transcript there again`, async () => {
					const exits = exclusive ? exclusiveExits() : () => 0;
					await using db = await openLeaseDb(adapter, url ?? "");
					const { storage, file, manager, notices } = await changedByAnOlderBuild(db);
					await writeAsOlderBuild(db, file, body);
					manager.appendMessage(userTurn("mine"));
					const flushed = await settled(manager.flush());
					const keptCopy = notices[0]?.keptCopy ?? "";
					expect({
						flushed,
						exits: exits(),
						id: manager.getSessionId(),
						sessionFile: manager.getSessionFile(),
						notices,
						besideAsNoSession: keptCopy.startsWith(`${file}.damaged-`),
						kept: await storage.readText(keptCopy),
						turns: await storedTurns(db, file),
					}).toEqual({
						flushed: "stored",
						exits: 0,
						id: ID,
						sessionFile: file,
						notices: [{ reason: "damaged", from: file, to: file, keptCopy }],
						besideAsNoSession: true,
						kept: body,
						turns: ["before", "mine"],
					});
					await manager.close();
				}, 30_000);
			}
		}
	});
}

/** A store that applies its writes at once, whose synchronous reads throw `failure` while it is set. */
class UnreadableStorage extends MemorySessionStorage {
	failure: Error | undefined;

	override readTextRangeSync(file: string, start: number, end: number): string {
		if (this.failure) throw this.failure;
		return super.readTextRangeSync(file, start, end);
	}
}

describe("a session whose file cannot be read back on a store that writes at once", () => {
	/** A session on such a store, its file changed since by another writer. */
	async function changedByAnotherWriter() {
		const storage = new UnreadableStorage();
		const file = `/sessions/-project-/2026-11-17T00-00-00-000Z_${ID}.jsonl`;
		storage.writeTextSync(file, transcript(ID, "before"));
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		const notices: SessionPersistenceNotice[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		const theirs = {
			type: "message",
			id: "theirs",
			parentId: null,
			timestamp: "2026-11-17T00:00:09.000Z",
			message: userTurn("another writer's turn"),
		};
		storage.writeTextSync(file, `${await storage.readText(file)}${JSON.stringify(theirs)}\n`);
		return { storage, file, manager, notices };
	}

	const TURNS = ["before", "another writer's turn", "mine"];
	const storedIn = async (storage: MemorySessionStorage, file: string | undefined): Promise<number[]> => {
		const stored = file ? await storage.readText(file) : "";
		return TURNS.map(text => stored.split(`"${text}"`).length - 1);
	};

	for (const next of ["flush", "close"] as const) {
		it(`keeps its id and its entry while a provider's server is away, and stores it at the next ${next}`, async () => {
			const { storage, file, manager, notices } = await changedByAnotherWriter();
			storage.failure = storeUnreachable("the provider's server is away");
			manager.appendMessage(userTurn("mine"));
			const whileAway = await settled(manager.flush());
			storage.failure = undefined;
			if (next === "close") manager.seal();
			const after = await settled(next === "flush" ? manager.flush() : manager.close());
			expect({
				whileAway,
				after,
				notices,
				id: manager.getSessionId(),
				turns: await storedIn(storage, file),
			}).toEqual({
				whileAway: "Error: the provider's server is away",
				after: "stored",
				notices: [],
				id: ID,
				turns: [1, 1, 1],
			});
			if (next === "flush") await manager.close();
		});
	}

	it("goes on in a sibling, its entry stored there, when the provider's server is still away at its close", async () => {
		const { storage, file, manager, notices } = await changedByAnotherWriter();
		const away = storeUnreachable("the provider's server is away");
		storage.failure = away;
		manager.appendMessage(userTurn("mine"));
		const whileAway = await settled(manager.flush());
		// The close reads the file whole, asynchronously.
		const wholeReads = vi.spyOn(storage, "readText").mockRejectedValue(away);
		manager.seal();
		const closed = await settled(manager.close());
		wholeReads.mockRestore();
		const sibling = manager.getSessionFile() ?? "";
		expect({
			whileAway,
			closed,
			notices,
			left: await storedIn(storage, file),
			moved: await storedIn(storage, sibling),
		}).toEqual({
			whileAway: "Error: the provider's server is away",
			closed: "stored",
			notices: [{ reason: "replaced", from: file, to: sibling }],
			left: [1, 1, 0],
			moved: [1, 0, 1],
		});
	});

	for (const code of ["EIO", "EMFILE", "EACCES"]) {
		it(`keeps its id and its entry when the read fails with ${code}, and stores it in its own file once the file reads again`, async () => {
			const { storage, file, manager, notices } = await changedByAnotherWriter();
			storage.failure = Object.assign(new Error(`${code}: read`), { code });
			manager.appendMessage(userTurn("mine"));
			const unread = await settled(manager.flush());
			storage.failure = undefined;
			const after = await settled(manager.flush());
			expect({ unread, after, notices, id: manager.getSessionId(), turns: await storedIn(storage, file) }).toEqual({
				unread: `Error: ${code}: read`,
				after: "stored",
				notices: [],
				id: ID,
				turns: [1, 1, 1],
			});
			await manager.close();
		});
	}

	for (const code of ["EISDIR", "ENOTDIR"]) {
		it(`goes on in a sibling, its entry stored there, when the read fails with ${code}`, async () => {
			const { storage, file, manager, notices } = await changedByAnotherWriter();
			storage.failure = Object.assign(new Error(`${code}: read`), { code });
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			const sibling = manager.getSessionFile() ?? "";
			expect({
				flushed,
				notices,
				left: await storedIn(storage, file),
				moved: await storedIn(storage, sibling),
			}).toEqual({
				flushed: "stored",
				notices: [{ reason: "replaced", from: file, to: sibling }],
				left: [1, 1, 0],
				moved: [1, 0, 1],
			});
			await manager.close();
		});
	}

	it("goes on in a sibling, its entry stored there, when the file holds another session", async () => {
		const { storage, file, manager, notices } = await changedByAnotherWriter();
		storage.writeTextSync(file, ANOTHER_SESSION);
		manager.appendMessage(userTurn("mine"));
		const flushed = await settled(manager.flush());
		const sibling = manager.getSessionFile() ?? "";
		expect({
			flushed,
			notices,
			left: await storage.readText(file),
			moved: await storedIn(storage, sibling),
		}).toEqual({
			flushed: "stored",
			notices: [{ reason: "replaced", from: file, to: sibling }],
			left: ANOTHER_SESSION,
			moved: [1, 0, 1],
		});
		await manager.close();
	});

	for (const [held, body] of NO_SESSION_HEADER) {
		it(`keeps its id when the file holds ${held}, keeping those bytes beside it and storing its whole transcript there again`, async () => {
			const { storage, file, manager, notices } = await changedByAnotherWriter();
			storage.writeTextSync(file, body);
			manager.appendMessage(userTurn("mine"));
			const flushed = await settled(manager.flush());
			const keptCopy = notices[0]?.keptCopy ?? "";
			expect({
				flushed,
				notices,
				id: manager.getSessionId(),
				kept: await storage.readText(keptCopy),
				turns: await storedIn(storage, file),
			}).toEqual({
				flushed: "stored",
				notices: [{ reason: "damaged", from: file, to: file, keptCopy }],
				id: ID,
				kept: body,
				turns: [1, 0, 1],
			});
			await manager.close();
		});
	}
});
