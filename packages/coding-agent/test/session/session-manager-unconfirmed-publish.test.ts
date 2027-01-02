/**
 * A session on an indexed store (SQL, Redis) whose own publish is still
 * unconfirmed when its next write arrives: the store queues a publish and
 * confirms it later, so the next entry, flush or rewrite meets this
 * session's own queued body. Each caller below must keep every entry
 * without reporting a persistence failure. A first publish that landed
 * without its answer is met the same way, by the next write that expects no
 * file: the session goes on from it only where the store holds exactly the
 * bytes it sent. Those cases run on SQLite always, and on PostgreSQL and
 * MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { formatPersistenceNotice } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { NO_JOURNAL_TAG } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readTerminalBreadcrumbEntry } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	isSessionStoreOutage,
	type SessionStorage,
	SessionWriteNotSentError,
	SessionWriteOutcomeUnknownError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { readStoredSession } from "../helpers/sql-session-storage";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript as storedTranscript,
} from "./sql-session-lease-fixture";
import { journalWrite } from "./sql-chain9-fixture";
import { lostReplyClient, lostReplyFault } from "./sql-lost-reply-fault";
import { TestClient } from "./sql-transaction-recorder";

let cleanup: AsyncDisposableStack;
let testDir: TempDir;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	testDir = cleanup.adopt(TempDir.createSync("@omp-unconfirmed-publish-"), dir => dir.removeSync());
	useAgentDir(cleanup, testDir.join("agent"));
	const previousStorage = defaultSessionStorage();
	cleanup.defer(() => setDefaultSessionStorage(previousStorage));
	for (const key of ["TMUX_PANE", "ZELLIJ_PANE_ID", "OMP_SESSION_EXCLUSIVE"]) {
		const value = process.env[key];
		cleanup.defer(() => restoreEnvValue(key, value));
	}
	process.env.TMUX_PANE = "%unconfirmed-publish-test";
	delete process.env.ZELLIJ_PANE_ID;
	delete process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => void vi.restoreAllMocks());
});

afterEach(async () => {
	await cleanup.disposeAsync();
});

type SqlClient = InstanceType<typeof SQL>;

const SESSION_TABLE = "omp_session_files";

function userMessage(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

function assistantMessage(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "claude-opus-5-5",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/** The header and entries the manager holds, as the store should hold them. */
function transcript(manager: SessionManager): unknown[] {
	return JSON.parse(JSON.stringify([manager.getHeader(), ...manager.getEntries()])) as unknown[];
}

/** The stored session's header and entries, one per line after the title slot. */
function storedRecords(content: string | null): unknown[] {
	return (content ?? "")
		.split("\n")
		.slice(1)
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line) as unknown);
}

/** What `promise` rejected with, or `undefined` when it resolved. */
function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

async function withSqliteStorage(
	run: (storage: SqlSessionStorage, client: SqlClient) => Promise<void>,
	wrap?: (client: SqlClient) => SqlSessionStorageClient,
): Promise<void> {
	const client = new SQL("sqlite::memory:");
	try {
		await run(await SqlSessionStorage.create({ client: wrap ? wrap(client) : client }), client);
	} finally {
		await client.end();
	}
}

function createWatchedSession(storage: SessionStorage, sessionDir: string, cwd = "/cwd") {
	const manager = SessionManager.create(cwd, sessionDir, storage);
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("expected a session file");
	/** Everything `SessionManager.onPersistenceError` delivered, which every mode shows as a warning. */
	const failures: Error[] = [];
	manager.onPersistenceError(error => failures.push(error));
	return { manager, sessionFile, failures };
}

interface PrintModeRun {
	sessionFile: string;
	failures: Error[];
	/** What the exit record's `flushSync()` threw, which `AgentSession` logs as a failed exit record. */
	exitRecordError: unknown;
	expected: unknown[];
}

/**
 * The calls `omp -p` makes on a new session's manager, in order: the opening
 * entries wait behind the lazy gate, the reply is the first write, and
 * dispose appends the exit record and calls `flushSync()` right behind it.
 * `beforeSeal` stands for the awaits dispose makes between recording the
 * exit and sealing the manager.
 */
async function runPrintModeSession(
	storage: SessionStorage,
	sessionDir: string,
	beforeSeal: () => Promise<void>,
): Promise<PrintModeRun> {
	const { manager, sessionFile, failures } = createWatchedSession(storage, sessionDir);

	// AgentSession's opening entries and the prompt: behind the lazy gate.
	manager.appendModelChange("anthropic/claude-opus-5-5");
	manager.appendThinkingLevelChange("xhigh");
	manager.appendCustomEntry("experiments", { v: 1 });
	manager.appendMessage(userMessage("Reply with pong."));
	// The reply materializes the session: its first write.
	manager.appendMessage(assistantMessage("pong"));

	// AgentSession#recordSessionExit, at the start of dispose.
	let exitRecordError: unknown;
	try {
		manager.appendCustomEntry("session_exit", { reason: "dispose", kind: "normal" });
		manager.flushSync();
	} catch (error) {
		exitRecordError = error;
	}

	await beforeSeal();
	// The end of AgentSession#dispose.
	manager.seal();
	await manager.close();

	return { sessionFile, failures, exitRecordError, expected: transcript(manager) };
}

describe("a print-mode session's first write", () => {
	for (const [window, beforeSeal] of [
		["is still unconfirmed when dispose seals the manager", () => Promise.resolve()],
		["confirms before dispose seals the manager", (storage: SqlSessionStorage) => storage.drain()],
	] as const) {
		it(`stores every entry without a persistence failure on SQL storage when it ${window}`, async () => {
			await withSqliteStorage(async (storage, client) => {
				const run = await runPrintModeSession(storage, path.resolve("/sessions/proj"), () => beforeSeal(storage));

				expect(run.failures).toEqual([]);
				expect(run.exitRecordError).toBeUndefined();
				expect(storedRecords(await readStoredSession(client, SESSION_TABLE, run.sessionFile))).toEqual(
					run.expected,
				);
			});
		});
	}

	it("stores every entry without a persistence failure on file storage", async () => {
		using dir = TempDir.createSync("@omp-print-mode-first-write-");
		const run = await runPrintModeSession(new FileSessionStorage(), dir.path(), () => Promise.resolve());

		expect(run.failures).toEqual([]);
		expect(run.exitRecordError).toBeUndefined();
		expect(storedRecords(await Bun.file(run.sessionFile).text())).toEqual(run.expected);
	});

	for (const acknowledgment of ["success", "lost reply"] as const) {
		it(`drops a deleted --continue target after a sealed first SQL save (${acknowledgment})`, async () => {
			// The lost reply is the store's own: its client loses the answer of the first save's COMMIT, and the store
			// settles the save's request by its id (r6 sections 6 and 10, item 6). A failure raised above the store names
			// no request, so nothing could settle it.
			let target = "";
			const fault = lostReplyFault(
				"sqlite",
				(query, values) => target !== "" && journalWrite(target)(query, values),
				{
					sqliteAfterCommit: true,
				},
			);
			await withSqliteStorage(
				async (storage, client) => {
					setDefaultSessionStorage(storage);
					const cwd = testDir.join("project");
					fs.mkdirSync(cwd, { recursive: true });
					const sessionDir = testDir.join("sessions");
					const older = SessionManager.create(cwd, sessionDir, storage);
					older.appendMessage(userMessage("the older conversation"));
					older.appendMessage(assistantMessage("the older answer"));
					await older.close();
					const olderFile = older.getSessionFile();

					const releaseLoad = Promise.withResolvers<void>();
					const load = storage.load.bind(storage);
					vi.spyOn(storage, "load").mockImplementationOnce(async scope => {
						await releaseLoad.promise;
						await load(scope);
					});
					const { manager, sessionFile, failures } = createWatchedSession(storage, sessionDir, cwd);
					try {
						manager.appendMessage(userMessage("the new conversation"));
						manager.appendMessage(assistantMessage("the new answer"));
						const expected = transcript(manager);
						expect(await readStoredSession(client, SESSION_TABLE, sessionFile)).toBeNull();
						if (acknowledgment === "lost reply") {
							target = sessionFile;
							fault.armed = true;
						}

						// The load cannot finish until seal has raised the terminal write barrier.
						manager.seal();
						releaseLoad.resolve();
						await manager.close();
						expect({ failures, lost: fault.lost }).toEqual({
							failures: [],
							lost: acknowledgment === "lost reply" ? 1 : 0,
						});
						expect(storedRecords(await readStoredSession(client, SESSION_TABLE, sessionFile))).toEqual(expected);

						await storage.deleteSessionWithArtifacts(sessionFile);
						await storage.drain();
						expect(await readTerminalBreadcrumbEntry()).toBeNull();
						const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage);
						try {
							expect(resumed.getSessionFile()).toBe(olderFile);
							const dump = JSON.stringify(resumed.getEntries());
							expect(dump).toContain("the older conversation");
							expect(dump).not.toContain("the new conversation");
						} finally {
							await resumed.close();
						}
					} finally {
						releaseLoad.resolve();
						manager.seal();
						await manager.close().catch(() => undefined);
					}
				},
				client => lostReplyClient(client, "sqlite", fault),
			);
		});
	}

	it("keeps --continue on a newer conversation when a sealed first SQL save finishes later", async () => {
		await withSqliteStorage(async (storage, client) => {
			setDefaultSessionStorage(storage);
			const cwd = testDir.join("project");
			fs.mkdirSync(cwd, { recursive: true });
			const sessionDir = testDir.join("sessions");
			const releaseLoad = Promise.withResolvers<void>();
			const load = storage.load.bind(storage);
			vi.spyOn(storage, "load").mockImplementationOnce(async scope => {
				await releaseLoad.promise;
				await load(scope);
			});
			const { manager, sessionFile, failures } = createWatchedSession(storage, sessionDir, cwd);
			try {
				manager.appendMessage(userMessage("the sealed conversation"));
				manager.appendMessage(assistantMessage("the sealed answer"));
				const expected = transcript(manager);
				expect(await readStoredSession(client, SESSION_TABLE, sessionFile)).toBeNull();
				manager.seal();

				const newer = SessionManager.create(cwd, sessionDir, storage);
				const newerFile = newer.getSessionFile();
				if (!newerFile) throw new Error("Expected the newer session file");
				try {
					newer.appendMessage(userMessage("the newer conversation"));
					newer.appendMessage(assistantMessage("the newer answer"));
				} finally {
					await newer.close();
				}
				expect(storedRecords(await readStoredSession(client, SESSION_TABLE, newerFile))).toEqual(transcript(newer));
				expect(await readTerminalBreadcrumbEntry()).toMatchObject({
					cwd,
					sessionFile: newerFile,
					exists: true,
					fresh: false,
				});

				releaseLoad.resolve();
				await manager.close();
				expect(failures).toEqual([]);
				expect(storedRecords(await readStoredSession(client, SESSION_TABLE, sessionFile))).toEqual(expected);
				expect(await readTerminalBreadcrumbEntry()).toMatchObject({
					cwd,
					sessionFile: newerFile,
					exists: true,
					fresh: false,
				});
				const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage);
				try {
					expect(resumed.getSessionFile()).toBe(newerFile);
					const dump = JSON.stringify(resumed.getEntries());
					expect(dump).toContain("the newer conversation");
					expect(dump).not.toContain("the sealed conversation");
				} finally {
					await resumed.close();
				}
			} finally {
				releaseLoad.resolve();
				manager.seal();
				await manager.close().catch(() => undefined);
			}
		});
	});

	it("drops a deleted --continue target when seal overtakes the first SQL save's committed reply", async () => {
		await withSqliteStorage(async (storage, client) => {
			setDefaultSessionStorage(storage);
			const cwd = testDir.join("project");
			fs.mkdirSync(cwd, { recursive: true });
			const sessionDir = testDir.join("sessions");
			const older = SessionManager.create(cwd, sessionDir, storage);
			older.appendMessage(userMessage("the older conversation"));
			older.appendMessage(assistantMessage("the older answer"));
			await older.close();
			const olderFile = older.getSessionFile();
			await storage.load({ dirs: [sessionDir] });

			const { manager, sessionFile, failures } = createWatchedSession(storage, sessionDir, cwd);
			manager.appendMessage(userMessage("the epoch-confirmed conversation"));
			const expected = transcript(manager);
			const committed = Promise.withResolvers<void>();
			const releaseReply = Promise.withResolvers<void>();
			const publish = storage.writeLinesAtomic.bind(storage);
			const publication = vi
				.spyOn(storage, "writeLinesAtomic")
				.mockImplementationOnce(async (file, lines, options) => {
					// The real store has passed its final commit guard and committed before the reply is held.
					const answer = await publish(file, lines, options);
					committed.resolve();
					await releaseReply.promise;
					// The store's answer names the request's outcome, which the session takes (r6 section 1).
					return answer;
				});
			const saving = rejectionOf(manager.ensureOnDisk());
			try {
				expect(await Promise.race([committed.promise.then(() => true), saving.then(() => false)])).toBe(true);
				expect(storedRecords(await readStoredSession(client, SESSION_TABLE, sessionFile))).toEqual(expected);
				expect(await readTerminalBreadcrumbEntry()).toMatchObject({
					cwd,
					sessionFile,
					exists: true,
					fresh: true,
				});

				manager.seal();
				releaseReply.resolve();
				expect(await saving).toBeUndefined();
				await manager.close();
				expect(failures).toEqual([]);
				expect(storedRecords(await readStoredSession(client, SESSION_TABLE, sessionFile))).toEqual(expected);
				// No terminal rewrite can hide a missing freshness transition in the epoch-confirmed branch.
				expect(publication.mock.calls.filter(([file]) => file === sessionFile)).toHaveLength(1);
				expect(await readTerminalBreadcrumbEntry()).toMatchObject({
					cwd,
					sessionFile,
					exists: true,
					fresh: false,
				});

				await storage.deleteSessionWithArtifacts(sessionFile);
				await storage.drain();
				expect(await readTerminalBreadcrumbEntry()).toBeNull();
				const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage);
				try {
					expect(resumed.getSessionFile()).toBe(olderFile);
					const dump = JSON.stringify(resumed.getEntries());
					expect(dump).toContain("the older conversation");
					expect(dump).not.toContain("the epoch-confirmed conversation");
				} finally {
					await resumed.close();
				}
			} finally {
				releaseReply.resolve();
				await saving;
				manager.seal();
				await manager.close().catch(() => undefined);
			}
		});
	});
});

describe("a /btw branch's first write", () => {
	it("stores the branched question and answer without a persistence failure on SQL storage", async () => {
		await withSqliteStorage(async (storage, client) => {
			const { manager, failures } = createWatchedSession(storage, path.resolve("/sessions/proj"));
			manager.appendMessage(userMessage("ping"));
			manager.appendMessage(assistantMessage("pong"));

			// AgentSession#branchFromBtw: flush, branch at the leaf, then the /btw
			// question and answer with no await between them.
			await manager.flush();
			const leafId = manager.getLeafId();
			if (!leafId) throw new Error("expected a leaf");
			const branchFile = manager.createBranchedSession(leafId);
			if (!branchFile) throw new Error("expected a branch file");
			manager.appendMessage(userMessage("btw question"));
			manager.appendMessage(assistantMessage("btw answer"));
			const flushError = await rejectionOf(manager.flush());

			expect(failures).toEqual([]);
			expect(flushError).toBeUndefined();
			expect(storedRecords(await readStoredSession(client, SESSION_TABLE, branchFile))).toEqual(transcript(manager));
		});
	});
});

describe("ensureOnDisk() during a new session's first write", () => {
	it("stores the session without a persistence failure on SQL storage", async () => {
		await withSqliteStorage(async (storage, client) => {
			const { manager, sessionFile, failures } = createWatchedSession(storage, path.resolve("/sessions/proj"));
			manager.appendMessage(assistantMessage("pong"));
			const ensureError = await rejectionOf(manager.ensureOnDisk());
			const flushError = await rejectionOf(manager.flush());

			expect(failures).toEqual([]);
			expect(ensureError).toBeUndefined();
			expect(flushError).toBeUndefined();
			expect(storedRecords(await readStoredSession(client, SESSION_TABLE, sessionFile))).toEqual(
				transcript(manager),
			);
		});
	});
});

interface StoredMessage {
	content: string | { text: string }[];
	/** What a shell command wrote. */
	output?: string;
}

/** What the stored messages say, in file order: their text, or a shell command's output. */
function messageTexts(records: unknown[]): string[] {
	return (records as { message?: StoredMessage }[]).flatMap(({ message }) => {
		if (message === undefined) return [];
		if (message.output !== undefined) return [message.output];
		return typeof message.content === "string" ? [message.content] : message.content.map(block => block.text);
	});
}

/** A SQL store that claims its sessions, on a server that can commit a write and lose its answer, or answer nothing. */
interface LossyStore {
	readonly db: LeaseDb;
	readonly storage: SqlSessionStorage;
	readonly sessionDir: string;
	/** Whether the server answers nothing. */
	away: boolean;
	/** The commits that landed without their answer. */
	lost: number;
	/**
	 * Lose the answer to the next commit that writes a session's row, and with `goesAway` the server from then on.
	 * `asItLands` runs between that commit and its failure.
	 */
	loseNextAnswer(options: { goesAway: boolean; asItLands?: () => void }): void;
}

async function openLossyStore(adapter: SqlSessionStorageAdapter, url: string): Promise<LossyStore> {
	const db = cleanup.use(await openLeaseDb(adapter, url));
	const driver = adapter === "mysql" ? "MYSQL" : "POSTGRES";
	const connectionError = (message: string, code: "CLOSED" | "REFUSED"): Error =>
		Object.assign(new Error(message), { code: `ERR_${driver}_CONNECTION_${code}` });
	const writesRow = new RegExp(`\\b(?:INSERT(?: IGNORE)? INTO|UPDATE) \\S*${db.table}\\b`);
	const client = new TestClient();
	const store: LossyStore = {
		db,
		storage: await db.open({ lease: STILL, wrap: inner => client.wrap(inner) }),
		sessionDir: path.join(db.dir.path(), "sessions"),
		away: false,
		lost: 0,
		loseNextAnswer({ goesAway, asItLands }) {
			client.afterCommit = async record => {
				if (!record.statements.some(statement => writesRow.test(statement))) return;
				client.afterCommit = undefined;
				store.lost++;
				store.away = goesAway;
				asItLands?.();
				throw connectionError("Connection closed", "CLOSED");
			};
		},
	};
	client.beforeReach = () => {
		if (store.away) throw connectionError("Failed to connect", "REFUSED");
	};
	// The fixture's disposal releases the store's claims on the server.
	cleanup.defer(() => {
		store.away = false;
	});
	return store;
}

function closedAfterTest(manager: SessionManager): SessionManager {
	cleanup.defer(() => manager.close().catch(() => undefined));
	return manager;
}

/** Edit the first turn in place, to a line as long: the store refuses a second read shorter than the first. */
function editFirstTurn(manager: SessionManager): void {
	const [turn] = manager.getEntries();
	if (!turn) throw new Error("expected the first turn");
	manager.updateEntryBody(turn.id, entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return;
		entry.message.content = [{ type: "text", text: "an edited turn" }];
	});
}

/** Fail the next save's spool once it was given every line, and edit the turn then: the store reads the lines again. */
function editAsSpoolFails(manager: SessionManager): void {
	const { write } = fs;
	let failed = false;
	vi.spyOn(fs, "write").mockImplementation(((fd: number, buffer: Uint8Array, ...rest: unknown[]): void => {
		if (failed || !Buffer.from(buffer).includes("the first turn")) {
			Reflect.apply(write, fs, [fd, buffer, ...rest]);
			return;
		}
		failed = true;
		editFirstTurn(manager);
		const callback = rest.pop() as (err: NodeJS.ErrnoException | null, written: number) => void;
		const full = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		setImmediate(() => callback(full, 0));
	}) as typeof fs.write);
}

/**
 * A new session saved before its first reply: the save landed, its answer was lost, and the server is away. The store
 * cannot settle the save's request by its id with the server away, so the save's outcome is unknown: the lost answer
 * is its cause, and it is the refusal that answer was (see isSessionStoreOutage). On SQLite too: its journal writes
 * take receipts, and the settle reads them (r6 sections 6 and 10, item 6).
 */
async function saveWithoutAnswer(
	store: LossyStore,
	{ beforeSave, asItLands }: { [when in "beforeSave" | "asItLands"]?: (manager: SessionManager) => void } = {},
): Promise<SessionManager> {
	const manager = closedAfterTest(SessionManager.create("/project", store.sessionDir, store.storage));
	manager.appendMessage(userMessage("the first turn"));
	beforeSave?.(manager);
	store.loseNextAnswer({ goesAway: true, asItLands: () => asItLands?.(manager) });
	const failure = await rejectionOf(manager.ensureOnDisk());
	expect(failure).toBeInstanceOf(SessionWriteOutcomeUnknownError);
	const { cause } = failure as Error;
	expect({ cause, outage: isSessionStoreOutage(failure) }).toMatchObject({
		cause: { message: "Connection closed" },
		outage: isSessionStoreOutage(cause),
	});
	return manager;
}

/**
 * A new session whose first reply was its first write: it landed, and only its answer was lost. The server still
 * answers, so the store settles the write's request by its id: its `done` receipt says it landed, and the flush
 * resolves (r6 section 6; section 13, 01:43Z, item 3).
 */
async function replyWithoutAnswer(
	store: LossyStore,
	asItLands?: (manager: SessionManager) => void,
): Promise<SessionManager> {
	const manager = closedAfterTest(SessionManager.create("/project", store.sessionDir, store.storage));
	manager.appendMessage(userMessage("the first turn"));
	store.loseNextAnswer({ goesAway: false, asItLands: () => asItLands?.(manager) });
	manager.appendMessage(assistantMessage("the first reply"));
	expect(await rejectionOf(manager.flush())).toBeUndefined();
	return manager;
}

/** A subagent's transcript whose header landed without its answer as it opened, and whose first turn was refused. */
async function openSubagentWithoutAnswer(store: LossyStore): Promise<SessionManager> {
	const parent = closedAfterTest(SessionManager.create("/project", store.sessionDir, store.storage));
	parent.appendMessage(assistantMessage("starting a subagent"));
	await parent.flush();
	const parentSession = parent.getSessionFile();
	if (!parentSession) throw new Error("expected a session file");
	store.loseNextAnswer({ goesAway: true });
	const file = path.join(parentSession.slice(0, -".jsonl".length), "Worker.jsonl");
	const worker = closedAfterTest(
		await SessionManager.open(file, undefined, store.storage, {
			initialCwd: "/project",
			parentSession,
			suppressBreadcrumb: true,
		}),
	);
	worker.appendMessage(userMessage("the first turn"));
	// The first turn's append depends on the header's request, whose outcome is unknown: it is not sent, and its cause
	// is that unknown (r6 section 13, 2026-12-31 23:35Z and 02:44Z).
	const refused = await rejectionOf(worker.flush());
	expect(refused).toBeInstanceOf(SessionWriteNotSentError);
	expect((refused as Error).cause).toBeInstanceOf(SessionWriteOutcomeUnknownError);
	return worker;
}

/** The first writes of a session that can land without their answer, and the turns the session holds after each. */
const FIRST_WRITES: { write: string; start: (store: LossyStore) => Promise<SessionManager>; turns: string[] }[] = [
	{ write: "a save before the first reply", start: store => saveWithoutAnswer(store), turns: ["the first turn"] },
	{
		write: "a save, with its turn edited before the failure arrived",
		start: store => saveWithoutAnswer(store, { asItLands: editFirstTurn }),
		turns: ["an edited turn"],
	},
	{
		write: "a save whose spool failed, with its turn edited before the store read it again",
		start: store => saveWithoutAnswer(store, { beforeSave: editAsSpoolFails }),
		turns: ["an edited turn"],
	},
	{
		write: "the first reply",
		start: store => replyWithoutAnswer(store),
		turns: ["the first turn", "the first reply"],
	},
	{
		write: "the first reply, with its turn edited before the failure arrived",
		start: store => replyWithoutAnswer(store, editFirstTurn),
		turns: ["an edited turn", "the first reply"],
	},
	{
		write: "a subagent's header, with a later write refused too",
		start: openSubagentWithoutAnswer,
		turns: ["the first turn"],
	},
];

/** What a session can still do for its entries without recording another. */
const ENDINGS: { ending: string; end: (manager: SessionManager) => Promise<void> }[] = [
	{ ending: "is saved again", end: manager => manager.ensureOnDisk() },
	{ ending: "closes", end: manager => manager.close() },
	{
		ending: "is sealed and closes",
		end: manager => {
			manager.seal();
			return manager.close();
		},
	},
];

/**
 * What another writer can put at the file of a session whose own transcript there is `own`, and what the session does
 * once its first write's lost answer is settled by its id as landed (r6 section 6). That create pins the row it wrote
 * (r6 section 13, 01:43Z, A2), so a change of the same length is a pinned refusal and the session leaves
 * the file to its writer (`moves off`, r6 section 7). A change of another length is the store's size refusal: this
 * session's journal is read back, and the read does not prove the other writer's bytes an append to the ones the pin
 * held, so the session leaves the file to its writer there too (`moves off`); where the transcript is of its own
 * session id, the sibling takes their turn in.
 */
const OCCUPANTS: {
	occupant: string;
	content: (own: string, id: string) => string;
	outcome: "moves off";
	/** The sibling holds their turn too: the session read their transcript as its own before it left. */
	takesTheirs?: boolean;
}[] = [
	{
		occupant: "another session",
		content: () => storedTranscript(`01a1f200-0000-7000-8000-${"ff".padStart(12, "0")}`, "their turn"),
		outcome: "moves off",
	},
	{
		occupant: "another writer's transcript of the same session id",
		content: (_own, id) => storedTranscript(id, "their turn"),
		// The create's pin (CHAIN9 r6 section 7) is refused, and the read back does not prove their bytes an append to
		// the ones it held: the pin-proof rule writes no such row over in place (before it, the session merged here).
		outcome: "moves off",
		takesTheirs: true,
	},
	{
		occupant: "a transcript with the same header, entry ids and length but another text",
		content: own => own.replace("the first turn", "another's turn"),
		outcome: "moves off",
	},
];

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a new session's first write that lands without its answer (${adapter})`, () => {
		// If this regresses, every write after the lost answer is refused because a file is there, and the session
		// stores nothing more while it lives; or it goes on in a second file, or stores its first entries twice.
		for (const { write, start, turns } of FIRST_WRITES) {
			it(`leaves the session its id and file, with each entry stored once: ${write}`, async () => {
				const store = await openLossyStore(adapter, url ?? "");
				const manager = await start(store);
				const id = manager.getSessionId();
				const file = manager.getSessionFile() ?? "";
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				const paths = await store.db.paths();
				expect({ lost: store.lost, landed: paths.includes(file) }).toEqual({ lost: 1, landed: true });

				store.away = false;
				const outcomes: unknown[] = [];
				for (const text of ["the next turn", "the turn after it"]) {
					manager.appendMessage(userMessage(text));
					outcomes.push(await rejectionOf(manager.flush()));
				}

				const stored = storedRecords((await store.db.row(file))?.content ?? null);
				expect({
					outcomes,
					notices,
					id: manager.getSessionId(),
					file: manager.getSessionFile(),
					paths: await store.db.paths(),
					turns: messageTexts(stored),
				}).toEqual({
					outcomes: [undefined, undefined],
					notices: [],
					id,
					file,
					paths,
					turns: [...turns, "the next turn", "the turn after it"],
				});
				expect(stored).toEqual(transcript(manager));
			}, 30_000);
		}

		// If this regresses, a session with no entry to store once the server is back loses what it recorded meanwhile.
		for (const { ending, end } of ENDINGS) {
			it(`stores what the session recorded while the server was away once it ${ending}`, async () => {
				const store = await openLossyStore(adapter, url ?? "");
				const manager = await saveWithoutAnswer(store);
				const file = manager.getSessionFile() ?? "";
				manager.appendMessage(userMessage("a turn while the server was away"));
				// The turn's append depends on the save's request, whose outcome is unknown while the server is away: it
				// is not sent (r6 section 13, 2026-12-31 23:35Z and 02:44Z).
				expect(await rejectionOf(manager.flush())).toBeInstanceOf(SessionWriteNotSentError);
				const expected = transcript(manager);

				store.away = false;
				expect(await rejectionOf(end(manager))).toBeUndefined();

				const stored = storedRecords((await store.db.row(file))?.content ?? null);
				expect(messageTexts(stored)).toEqual(["the first turn", "a turn while the server was away"]);
				expect(stored).toEqual(expected);
			}, 30_000);
		}

		// If this regresses, an outage before the store settles the first write counts as another writer's file: the
		// session stores nothing more, moves to a second file, or has no recoveries left for the first real conflict after
		// it. The store settles that write by its id and reads no bytes back to do it (r6 sections 6 and 11), so each
		// outage here is met where the settle would run: the turn's append depends on that write, and is not sent.
		it("keeps the session its id and entries through outages before its first write is settled, and through a later conflict", async () => {
			const store = await openLossyStore(adapter, url ?? "");
			const manager = await saveWithoutAnswer(store);
			const id = manager.getSessionId();
			const file = manager.getSessionFile() ?? "";
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));
			const outages = ["outage 1", "outage 2", "outage 3", "outage 4"];
			for (const text of outages) {
				store.away = true;
				manager.appendMessage(userMessage(text));
				expect(await rejectionOf(manager.flush())).toBeInstanceOf(SessionWriteNotSentError);
			}

			store.away = false;
			manager.appendMessage(userMessage("after the outages"));
			expect(await rejectionOf(manager.flush())).toBeUndefined();
			await appendAsOlderBuild(store.db, file, "older1", "an older build's turn");
			manager.appendMessage(userMessage("after the older build"));
			expect(await rejectionOf(manager.flush())).toBeUndefined();

			const stored = storedRecords((await store.db.row(file))?.content ?? null);
			expect({
				notices,
				id: manager.getSessionId(),
				paths: await store.db.paths(),
				turns: messageTexts(stored),
			}).toEqual({
				notices: [],
				id,
				paths: [file],
				turns: [
					"the first turn",
					...outages,
					"after the outages",
					"an older build's turn",
					"after the older build",
				],
			});
		}, 30_000);

		// If this regresses, the write after a first publish that landed without its answer is compared by size alone:
		// another writer's change of the same length between the settle and that write is overwritten. PPf; PPctlf has
		// no other writer. The settle answers replayed and pins the create (CHAIN9 r6 section 7): nothing is read back.
		// The other writer's change lands after that settle, before the next write.
		for (const peer of [true, false]) {
			it(`${peer ? "PPf" : "PPctlf"}: a first publish settled as landed, then ${peer ? "another writer's change of the same length before the next write: the change stays, and the session goes on in a sibling" : "no other write: the next write lands in place"}`, async () => {
				const store = await openLossyStore(adapter, url ?? "");
				const manager = await saveWithoutAnswer(store);
				const file = manager.getSessionFile() ?? "";
				const own = (await store.db.row(file))?.content ?? "";
				const edited = own.replace("the first turn", "the FIRST turn");
				if (edited === own || Buffer.byteLength(edited) !== Buffer.byteLength(own)) {
					throw new Error("UNKNOWN: the other writer's change is not one of the same length");
				}
				store.away = false;
				// The settle the next write runs first (CHAIN9 r6 section 6), run here so the change comes after it.
				await store.storage.settleRequests!([file]);
				const pin = store.storage.pinnedRevision?.(file, manager);
				if (peer) {
					const writer = await store.db.open({ claims: false });
					await writer.refresh({ paths: [file] });
					await writer.writeText(file, edited);
					await writer.drain();
				}
				manager.appendMessage(userMessage("the next turn"));
				const outcome = await rejectionOf(manager.flush());
				const at = manager.getSessionFile() ?? "";
				const journal = (await store.db.row(file))?.content ?? "";
				const sibling = at === file ? null : ((await store.db.row(at))?.content ?? null);
				expect({
					outcome,
					pinned: pin !== undefined && pin.size === Buffer.byteLength(own) && pin.tag !== NO_JOURNAL_TAG,
					samePath: at === file,
					journalAsLeft: peer ? journal === edited : undefined,
					turns: messageTexts(storedRecords(peer ? journal : (sibling ?? journal))),
					siblingTurns: sibling === null ? null : messageTexts(storedRecords(sibling)),
				}).toEqual({
					outcome: undefined,
					pinned: true,
					samePath: !peer,
					journalAsLeft: peer ? true : undefined,
					turns: peer ? ["the FIRST turn"] : ["the first turn", "the next turn"],
					siblingTurns: peer ? ["the first turn", "the next turn"] : null,
				});
			}, 30_000);
		}

		// If this regresses, a session left while its commands ran loses their output: the copy that saves it is refused
		// at its session's own file, and again as it closes.
		it("stores each output of commands that outlive their session once, beside what another writer added", async () => {
			const store = await openLossyStore(adapter, url ?? "");
			const host = await replyWithoutAnswer(store);
			const id = host.getSessionId();
			const file = host.getSessionFile() ?? "";
			const copy = closedAfterTest(host.cloneCurrentSession());
			const notices: SessionPersistenceNotice[] = [];
			copy.onPersistenceNotice(notice => notices.push(notice));
			const command = {
				role: "bashExecution" as const,
				command: "make",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 1,
			};

			store.away = true;
			copy.appendMessage({ ...command, output: "the first output" });
			expect(await rejectionOf(copy.flush())).toMatchObject({ message: "Failed to connect" });
			await appendAsOlderBuild(store.db, file, "older1", "another writer's turn");
			store.away = false;
			copy.appendMessage({ ...command, output: "the second output" });
			const outcomes = [await rejectionOf(copy.flush()), await rejectionOf(copy.close())];

			const stored = storedRecords((await store.db.row(file))?.content ?? null);
			expect({
				outcomes,
				notices,
				id: copy.getSessionId(),
				file: copy.getSessionFile(),
				paths: await store.db.paths(),
				header: stored[0],
				turns: messageTexts(stored),
			}).toEqual({
				outcomes: [undefined, undefined],
				notices: [],
				id,
				file,
				paths: [file],
				header: transcript(host)[0],
				turns: [
					"the first turn",
					"the first reply",
					"another writer's turn",
					"the first output",
					"the second output",
				],
			});
		}, 30_000);

		// If this regresses, a session whose first write got no answer writes over the file another writer put there.
		for (const { occupant, content, outcome, takesTheirs } of OCCUPANTS) {
			it(`keeps ${occupant} another writer put at its file once its first write is settled as landed: ${outcome}`, async () => {
				const store = await openLossyStore(adapter, url ?? "");
				const manager = await saveWithoutAnswer(store);
				const id = manager.getSessionId();
				const file = manager.getSessionFile() ?? "";
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				const own = (await store.db.row(file))?.content ?? "";
				const theirs = content(own, id);
				expect({ landed: own.includes("the first turn"), differs: theirs !== own }).toEqual({
					landed: true,
					differs: true,
				});
				const other = await store.db.open({ claims: false });
				await other.writeText(file, theirs);
				await other.drain();

				store.away = false;
				const outcomes: unknown[] = [];
				for (const text of ["the next turn", "the turn after it"]) {
					manager.appendMessage(userMessage(text));
					outcomes.push(await rejectionOf(manager.flush()));
				}
				const closing = await rejectionOf(manager.close());
				const at = manager.getSessionFile() ?? "";
				const newId = manager.getSessionId();
				const stored = (await store.db.row(file))?.content;
				const ours = ["the first turn", "the next turn", "the turn after it"];

				expect({
					outcomes,
					closing,
					notices,
					// What the user reads: the file left changed on disk (another writer replaced it), and the new file,
					// named by the new session id, that the session saves to from now on.
					texts: notices.map(notice => {
						const text = formatPersistenceNotice(notice);
						return {
							why: text.includes("changed on disk and no longer reads as this session"),
							left: text.includes(path.basename(file)),
							newId: text.includes(newId),
						};
					}),
					namesNewId: path.basename(at).includes(newId),
					sameId: newId === id,
					paths: await store.db.paths(),
					stored,
					sibling: messageTexts(storedRecords((await store.db.row(at))?.content ?? null)),
				}).toEqual({
					outcomes: [undefined, undefined],
					closing: undefined,
					notices: [{ reason: "replaced", from: file, to: at }],
					texts: [{ why: true, left: true, newId: true }],
					namesNewId: true,
					sameId: false,
					paths: [file, at].sort(),
					stored: theirs,
					sibling: takesTheirs ? ["their turn", ...ours] : ours,
				});
			}, 30_000);
		}
	});
}
