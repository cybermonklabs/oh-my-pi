/**
 * Integration: `SessionManager` driven by `SqlSessionStorage` (SQLite) instead of the file-backed store.
 * The second block holds the session's own full rewrite at the store while an entry is recorded, on SQLite
 * always and on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	SessionManager,
	SessionMoveRefusedError,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { StartupMessageBarrier } from "@oh-my-pi/pi-coding-agent/session/startup-message-barrier";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";

// Storage keys are platform paths; `/sessions/...` is only drive-relative on Windows,
// so a resolved `open()` would address a different key than `create()` wrote.
const virtualDir = (dir: string): string => path.resolve(dir);

/** Records every statement and can hold the next one matching `holdQueryPrefix` until `allowReplace` resolves. */
class HeldSqlClient implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	holdNextReplace = false;
	holdQueryPrefix = "INSERT INTO omp_session_files";
	holdPath: string | undefined;
	loseNextTransactionAcknowledgement = false;
	failIndexReadAfterLostAcknowledgement = false;
	loseCreateAcknowledgementFor: string | undefined;
	#failNextIndexRead = false;
	readonly statements: string[] = [];
	readonly replaceStarted = Promise.withResolvers<void>();
	readonly allowReplace = Promise.withResolvers<void>();
	readonly #client: InstanceType<typeof SQL>;

	constructor(client: InstanceType<typeof SQL>) {
		this.#client = client;
		this.options = client.options;
	}

	unsafe(query: string, values?: unknown[]) {
		return this.#run(this.#client, query, values);
	}

	async transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		await this.#client.transaction(transaction =>
			callback({ unsafe: (query, values) => this.#run(transaction, query, values) }),
		);
		if (this.loseNextTransactionAcknowledgement) {
			this.loseNextTransactionAcknowledgement = false;
			this.#failNextIndexRead = this.failIndexReadAfterLostAcknowledgement;
			throw new Error("SQL transaction committed but its acknowledgement was lost");
		}
	}

	#run(executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) {
		this.statements.push(query);
		if (this.#failNextIndexRead && query.startsWith("SELECT path, mtime_ms")) {
			this.#failNextIndexRead = false;
			return executor.unsafe("SELECT omp_missing_move_ack_column");
		}
		let held = false;
		if (
			this.holdNextReplace &&
			query.startsWith(this.holdQueryPrefix) &&
			(!this.holdPath || values?.includes(this.holdPath))
		) {
			this.holdNextReplace = false;
			this.replaceStarted.resolve();
			held = true;
		}
		const operation = held
			? this.allowReplace.promise.then(() => executor.unsafe(query, values))
			: executor.unsafe(query, values);
		if (
			this.loseCreateAcknowledgementFor &&
			query.startsWith("INSERT INTO ") &&
			values?.[0] === this.loseCreateAcknowledgementFor
		) {
			this.loseCreateAcknowledgementFor = undefined;
			return operation.then(() => {
				throw new Error("SQL sidecar insert committed but its acknowledgement was lost");
			});
		}
		return operation;
	}
}

describe("SessionManager + SqlSessionStorage (SQLite)", () => {
	it("persists appended messages into SQL, reloads via open(), and lists sessions for the cwd", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/proj");
		const files: string[] = [];
		for (const text of ["alpha", "beta"]) {
			const manager = SessionManager.create("/cwd", sessionDir, storage);
			manager.appendMessage(assistant(text));
			await manager.flush();
			await storage.drain();
			await manager.close();
			files.push(manager.getSessionFile() as string);
		}
		expect(files[0].startsWith(sessionDir)).toBe(true);

		const [row] = (await client.unsafe(`SELECT content FROM omp_session_files WHERE path = ?`, [files[0]])) as Array<{
			content: string;
		}>;
		const lines = row.content
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		// The fixed-width title slot is always the first physical line; the session header follows.
		expect(lines.map(line => line.type)).toEqual(["title", "session", "message"]);
		expect(lines[2].message).toMatchObject({ role: "assistant", content: [{ text: "alpha" }] });

		const reopened = await SessionManager.open(files[0], sessionDir, storage);
		expect(reopened.getLeafEntry()?.type).toBe("message");
		await reopened.close();

		const sessions = await SessionManager.list("/cwd", sessionDir, storage);
		expect(sessions.map(s => s.path).sort()).toEqual(files.sort());
		await client.end();
	});

	it("rejects a stale rewrite after another SQL storage appends", async () => {
		const client = new SQL("sqlite::memory:");
		const sessionDir = virtualDir("/sessions/shared");
		const first = SessionManager.create("/cwd", sessionDir, await SqlSessionStorage.create({ client }));
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile() as string;

		const secondStorage = await SqlSessionStorage.create({ client });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable SQL peer turn", timestamp: Date.now() });
		await second.close();

		await expect(first.rewriteEntries()).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(await secondStorage.readText(sessionFile)).toContain("durable SQL peer turn");
		await client.end();
	});

	it("counts a new session as resumable only once SQL confirms its first write", async () => {
		// The index entry appears before the backend acknowledges the write; an exit-time
		// resume hint read in that window would advertise a session the exit then loses.
		const client = new SQL("sqlite::memory:");
		const heldClient = new HeldSqlClient(client);
		const manager = SessionManager.create(
			"/cwd",
			virtualDir("/sessions/unconfirmed"),
			await SqlSessionStorage.create({ client: heldClient }),
		);
		heldClient.holdNextReplace = true;

		const firstWrite = manager.ensureOnDisk();
		await heldClient.replaceStarted.promise;
		expect(manager.isSessionOnDisk()).toBe(true);
		expect(manager.isSessionConfirmedOnDisk()).toBe(false);

		heldClient.allowReplace.resolve();
		await firstWrite;
		expect(manager.isSessionConfirmedOnDisk()).toBe(true);
		await manager.close();
		await client.end();
	});

	it("does not confirm a new file whose atomic write a synchronous rewrite superseded", async () => {
		// SessionManager's synchronous rewrite fails the pending atomic write's commit guard
		// and queues its own publish; until that publish lands the store holds nothing.
		const client = new SQL("sqlite::memory:");
		const heldClient = new HeldSqlClient(client);
		const storage = await SqlSessionStorage.create({ client: heldClient });
		const sessionFile = path.join(virtualDir("/sessions/superseded"), "s.jsonl");
		let atomicStillCurrent = true;

		const atomic = storage.writeTextAtomic(sessionFile, "atomic\n", { commitGuard: () => atomicStillCurrent });
		await Promise.resolve();
		// The atomic write's optimistic index entry is in place, its publish not yet started.
		expect(storage.existsSync(sessionFile)).toBe(true);
		atomicStillCurrent = false;
		heldClient.holdNextReplace = true;
		storage.writeTextSync(sessionFile, "sync\n");
		await atomic;
		await heldClient.replaceStarted.promise;
		expect(storage.existsConfirmedSync(sessionFile)).toBe(false);

		heldClient.allowReplace.resolve();
		await storage.drain();
		expect(storage.existsConfirmedSync(sessionFile)).toBe(true);
		expect(await storage.readText(sessionFile)).toBe("sync\n");
		await client.end();
	});
});

/** SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database. Each case uses a table of its own. */
const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite::memory:" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL || undefined },
];

const WAITING_ENTRY = "entry recorded during the rewrite";

/** A real SQL session with a gate on its statements; optionally materialized by a saved draft. */
async function openHeldSession(adapter: SqlSessionStorageAdapter, url: string, draft?: string) {
	const raw = new SQL(url);
	const table = `omp_rewrite_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
	const client = new HeldSqlClient(raw);
	client.holdQueryPrefix = `UPDATE ${table} SET content`;
	const close = async (): Promise<void> => {
		client.allowReplace.resolve();
		if (adapter !== "sqlite") await raw.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
		await raw.end();
	};
	try {
		const storage = await SqlSessionStorage.create({ client, adapter, table });
		const manager = SessionManager.create("/cwd", virtualDir(`/sessions/${table}`), storage);
		const failures: string[] = [];
		manager.onPersistenceError(error => failures.push(error.message));
		if (draft !== undefined) {
			await manager.saveDraft(draft);
		} else {
			await manager.ensureOnDisk();
			manager.appendMessage(assistant("seed reply"));
			manager.appendMessage({ role: "user", content: "before rewrite", timestamp: Date.now() });
			await manager.flush();
			await storage.drain();
		}
		const sessionFile = manager.getSessionFile() as string;
		const placeholder = adapter === "postgres" ? "$1" : "?";
		return {
			client,
			storage,
			manager,
			sessionFile,
			failures,
			async rows(): Promise<Array<{ path: string; content: string }>> {
				return (await raw.unsafe(`SELECT path, content FROM ${table} ORDER BY path`)) as Array<{
					path: string;
					content: string;
				}>;
			},
			/** Let the database itself reject a rename or copy that would put both paths in the table. */
			async rejectCoexistence(first: string, second: string): Promise<void> {
				const literals = [first, second].map(file => `'${file.replaceAll("'", "''")}'`).join(", ");
				await raw.unsafe(`CREATE UNIQUE INDEX ${table}_collision ON ${table} ((1)) WHERE path IN (${literals})`);
			},
			/** A full write of the table's rows, stated against a size or not; an append never runs it. */
			fullWrite: new RegExp(`^(UPDATE ${table} SET content|INSERT INTO ${table} \\(path, content, mtime_ms, title)`),
			append: new RegExp(`^INSERT INTO ${table} \\(path, content, mtime_ms\\) VALUES`),
			/**
			 * Edit an entry in place and start `rewriteEntries()` (as `#markPendingRetryErrors` does); once its full write
			 * is held at the store, record {@link WAITING_ENTRY}. Returns the rewrite, its rejection swallowed.
			 */
			async holdRewriteWithWaitingEntry(): Promise<{ rewrite: Promise<unknown> }> {
				const turn = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
				if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected user turn");
				turn.message.content = "annotated before rewrite";
				client.holdNextReplace = true;
				const rewrite = manager.rewriteEntries().catch(() => undefined);
				await client.replaceStarted.promise;
				manager.appendMessage({ role: "user", content: WAITING_ENTRY, timestamp: Date.now() });
				return { rewrite };
			},
			appendUser(content: string) {
				manager.appendMessage({ role: "user", content, timestamp: Date.now() });
			},
			closeResult(): Promise<string> {
				return manager.close().then(
					() => "closed",
					(err: unknown) => String(err),
				);
			},
			/** Counts of each text in the stored row (read past the storage index) and whether it matches the journal. */
			async check(texts: string[]) {
				const rows = (await raw.unsafe(`SELECT content FROM ${table} WHERE path = ${placeholder}`, [
					sessionFile,
				])) as Array<{ content: string }>;
				const body = rows[0]?.content ?? "";
				const ids = body
					.split("\n")
					.filter(line => line.length > 0)
					.map(line => JSON.parse(line) as { type?: unknown; id?: unknown })
					.filter(record => record.type !== "title" && record.type !== "session")
					.map(record => record.id);
				return {
					copies: texts.map(text => body.split(text).length - 1),
					holdsTheJournal: JSON.stringify(ids) === JSON.stringify(manager.getEntries().map(entry => entry.id)),
					expectsWhatIsStored: manager.captureState().expectedDiskSize === Buffer.byteLength(body, "utf8"),
				};
			},
			async [Symbol.asyncDispose]() {
				client.allowReplace.resolve();
				await manager.close().catch(() => undefined);
				await close();
			},
		};
	} catch (err) {
		await close();
		throw err;
	}
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(
		`SessionManager + SqlSessionStorage: an entry recorded during its own rewrite (${adapter})`,
		() => {
			// Before the fix each case reported "Session file changed before rewrite": the entry replaced the held rewrite
			// with a synchronous full write stated against the size before it, which the storage index, already holding the
			// rewrite's size, refused.
			it("stores the entry with no conflict, and the entries after it", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.flush().catch(() => undefined);

				const { copies, holdsTheJournal, expectsWhatIsStored } = await s.check([WAITING_ENTRY, "later turn"]);
				expect({ failures: s.failures, copies, holdsTheJournal, expectsWhatIsStored }).toEqual({
					failures: [],
					copies: [1, 1],
					holdsTheJournal: true,
					expectsWhatIsStored: true,
				});
			}, 120_000);

			it("appends the entry once after the landed rewrite, with no second full write", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				const landedAt = s.client.statements.length;
				s.client.allowReplace.resolve();
				await rewrite;
				await s.manager.flush().catch(() => undefined);

				const afterLanding = s.client.statements.slice(landedAt);
				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({
					failures: s.failures,
					copies,
					holdsTheJournal,
					fullWritesAfterLanding: afterLanding.filter(query => s.fullWrite.test(query)).length,
					appendsAfterLanding: afterLanding.filter(query => s.append.test(query)).length,
				}).toEqual({
					failures: [],
					copies: [1],
					holdsTheJournal: true,
					fullWritesAfterLanding: 0,
					appendsAfterLanding: 1,
				});
			}, 120_000);

			// Before the fix the entry also moved the disk epoch, so the landed rewrite was recorded only once a read of the
			// whole transcript matched it. That read can fail on a transcript of a few hundred megabytes; the session then
			// kept the size from before the rewrite, and every later full write stated it and was refused. Now the epoch does
			// not move and nothing reads the transcript back: a change that reads it again meets the failure injected here.
			it("records the landed rewrite without reading the transcript back, so a failing read cannot keep the old size", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				let landed = false;
				let readsAfterLanding = 0;
				const readText = s.storage.readText.bind(s.storage);
				s.storage.readText = async requested => {
					if (landed && requested === s.sessionFile) {
						readsAfterLanding++;
						throw new Error("canceling statement due to statement timeout");
					}
					return readText(requested);
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				landed = true;
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.rewriteEntries().catch(() => undefined);
				await s.manager.flush().catch(() => undefined);

				const { copies, expectsWhatIsStored } = await s.check([WAITING_ENTRY, "later turn"]);
				expect({ failures: s.failures, readsAfterLanding, copies, expectsWhatIsStored }).toEqual({
					failures: [],
					readsAfterLanding: 0,
					copies: [1, 1],
					expectsWhatIsStored: true,
				});
			}, 120_000);

			// A process that exits while its rewrite publishes seals the session and closes it: the entry that waited on the
			// rewrite the seal superseded goes out with close()'s write of the whole transcript.
			it("stores the entry when the session is sealed and closed during the rewrite", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				s.manager.seal();
				s.client.allowReplace.resolve();
				await rewrite;
				const closed = await s.closeResult();

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ closed, failures: s.failures, copies, holdsTheJournal }).toEqual({
					closed: "closed",
					failures: [],
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// A title set during the rewrite changes the body's title slot and header, so the landed rewrite publishes the
			// whole transcript again instead of appending the waiting entry. When the seal supersedes that second write before
			// it reaches the store, only the first body, which lacks the entry, has landed: close() must still write it.
			it("stores the entry when the session is sealed before the rewrite's second full write lands", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const secondWriteStarted = Promise.withResolvers<void>();
				const sealed = Promise.withResolvers<void>();
				let fullWrites = 0;
				const writeTextAtomic = s.storage.writeTextAtomic.bind(s.storage);
				s.storage.writeTextAtomic = async (requested, content, options) => {
					if (requested === s.sessionFile && ++fullWrites === 2) {
						secondWriteStarted.resolve();
						await sealed.promise;
					}
					return writeTextAtomic(requested, content, options);
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				// Handled here: a rejection left unhandled until the awaits below would fail whichever test runs then.
				const renamed = s.manager.setSessionName("renamed during the rewrite", "user").catch(() => false);
				s.client.allowReplace.resolve();
				const sealedAtSecondWrite = await Promise.race([
					secondWriteStarted.promise.then(() => true),
					rewrite.then(() => false),
				]);
				s.manager.seal();
				sealed.resolve();
				await rewrite;
				await renamed;
				const closed = await s.closeResult();

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ closed, failures: s.failures, sealedAtSecondWrite, copies, holdsTheJournal }).toEqual({
					closed: "closed",
					failures: [],
					sealedAtSecondWrite: true,
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// The append that carries the waiting entries can fail before it reaches the store, as preparing an entry does
			// for a blob it cannot write. The failure is reported, and the rewrite publishes the whole transcript again
			// instead of leaving the entries out of a file it marks current.
			it("saves the entry with the rewrite's next full write when its append fails", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const failure = "the append of the waiting entries failed";
				let failNextAppend = false;
				const openWriter = s.storage.openWriter.bind(s.storage);
				s.storage.openWriter = (writerPath, options) => {
					const writer = openWriter(writerPath, options);
					const appendSync = writer.appendSync?.bind(writer);
					if (appendSync) {
						writer.appendSync = line => {
							if (!failNextAppend) return appendSync(line);
							failNextAppend = false;
							throw new Error(failure);
						};
					}
					return writer;
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				failNextAppend = true;
				s.client.allowReplace.resolve();
				await rewrite;

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ failures: s.failures, copies, holdsTheJournal }).toEqual({
					failures: [failure],
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// The same second full write holds the title's own entry. The title's append, queued behind the rewrite, must not
			// write that entry again: a duplicate ID in the stored transcript.
			it("stores a title set during the rewrite once when the rewrite writes the whole transcript again", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				const renamed = s.manager
					.setSessionName("renamed during the rewrite", "user")
					.then(String, (err: unknown) => String(err));
				const landedAt = s.client.statements.length;
				s.client.allowReplace.resolve();
				await rewrite;
				const named = await renamed;
				await s.manager.flush().catch(() => undefined);

				const titleChange = s.manager.getEntries().find(entry => entry.type === "title_change");
				if (!titleChange) throw new Error("Expected the title's entry in the journal");
				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY, `"id":"${titleChange.id}"`]);
				expect({
					named,
					failures: s.failures,
					fullWritesAfterLanding: s.client.statements.slice(landedAt).filter(query => s.fullWrite.test(query))
						.length,
					copies,
					holdsTheJournal,
				}).toEqual({
					named: "true",
					failures: [],
					fullWritesAfterLanding: 1,
					copies: [1, 1],
					holdsTheJournal: true,
				});
			}, 120_000);
		},
	);
}

/** Produce task transcript paths, including a nested child's draft and kill marker. */
async function seedStoredChildTree(parent: SessionManager, storage: SqlSessionStorage) {
	const childFile = path.join(parent.getArtifactsDir()!, "Child.jsonl");
	const child = await SessionManager.open(childFile, undefined, storage, {
		initialCwd: parent.getCwd(),
		parentSession: parent.getSessionFile(),
		forkTrigger: "task",
		suppressBreadcrumb: true,
	});
	let nestedFile: string;
	let childId: string;
	try {
		childId = child.getSessionId();
		child.appendMessage(assistant("child's stored reply"));
		await child.flush();
		nestedFile = path.join(child.getArtifactsDir()!, "Child.Helper.jsonl");
		const nested = await SessionManager.open(nestedFile, undefined, storage, {
			initialCwd: parent.getCwd(),
			parentSession: childFile,
			forkTrigger: "task",
			suppressBreadcrumb: true,
		});
		try {
			nested.appendMessage(assistant("nested child's stored reply"));
			await nested.saveDraft("nested unsent draft");
			await nested.flush();
		} finally {
			await nested.close();
		}
		await storage.writeTextAtomic(getAgentTombstonePath(nestedFile), "");
		// A kill marker also survives when its transcript is no longer present.
		await storage.writeTextAtomic(getAgentTombstonePath(path.join(parent.getArtifactsDir()!, "Gone.jsonl")), "");
	} finally {
		await child.close();
	}
	return { childFile, nestedFile, childId };
}

async function expectIndexedRows(
	storage: SqlSessionStorage,
	rows: readonly { path: string; content: string }[],
	absent: readonly string[] = [],
): Promise<void> {
	for (const row of rows) {
		expect(storage.existsSync(row.path)).toBe(true);
		expect(storage.existsConfirmedSync(row.path)).toBe(true);
		expect(storage.statSync(row.path).size).toBe(Buffer.byteLength(row.content, "utf8"));
		expect(await storage.readText(row.path)).toBe(row.content);
	}
	for (const file of absent) expect(storage.existsSync(file)).toBe(false);
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(`SessionManager + SqlSessionStorage: backend moves (${adapter})`, () => {
		for (const changedBucket of [true, false]) {
			it(`refuses an externally replaced source during a ${changedBucket ? "changed-bucket" : "same-bucket/cwd-only"} move without changing rows or confirming a retained entry`, async () => {
				await using s = await openHeldSession(adapter, url ?? "", "draft stays with the replaced source");
				const sessionId = s.manager.getSessionId();
				const sessionDir = s.manager.getSessionDir();
				const header = structuredClone(s.manager.getHeader());
				const entryIds = s.manager.getEntries().map(entry => entry.id);
				const targetDir = changedBucket ? `${sessionDir}-replaced-source` : sessionDir;
				const newFile = path.join(targetDir, path.basename(s.sessionFile));
				const original = (await s.rows()).find(row => row.path === s.sessionFile)!.content;
				// Keep the byte size unchanged so the size CAS cannot substitute for the identity guard.
				const foreignId = `${sessionId[0] === "0" ? "1" : "0"}${sessionId.slice(1)}`;
				const replacement = original.replace(`"id":"${sessionId}"`, `"id":"${foreignId}"`);
				const peer = await SqlSessionStorage.create({
					client: s.client,
					adapter,
					table: s.storage.table,
					createTable: false,
				});
				s.client.holdQueryPrefix = "SELECT path, mtime_ms";
				s.client.holdNextReplace = true;
				const moving = s.manager.moveTo("/replaced-source-cwd", targetDir);
				void moving.catch(() => {});
				const barrier = new StartupMessageBarrier(s.manager, async () => {});
				try {
					await Promise.race([s.client.replaceStarted.promise, moving]);
					// The writer has drained, but the move's refreshed index has not loaded yet.
					await peer.writeText(s.sessionFile, replacement);
					const before = await s.rows();
					expect(before).toContainEqual({ path: s.sessionFile, content: replacement });
					const { id, write } = s.manager.appendCustomMessageEntryWithWrite(
						"startup",
						"retained while the source is replaced",
						false,
					);
					const entry = s.manager.getEntries().find(candidate => candidate.id === id);
					const receipt = barrier.retain(id, write);
					const pending = write.state;
					let confirmed = false;
					void receipt.written.then(
						() => {
							confirmed = true;
						},
						() => {},
					);
					expect(receipt.state.status).toBe("pending");
					s.client.allowReplace.resolve();
					await expect(moving).rejects.toBeInstanceOf(SessionMoveRefusedError);
					expect(write.state).toBe(pending);
					expect(write.isRetained).toBe(true);
					expect(receipt.state.status).toBe("pending");
					expect(confirmed).toBe(false);
					expect(barrier.isOpen).toBe(false);
					expect(s.manager.getSessionId()).toBe(sessionId);
					expect(s.manager.getSessionFile()).toBe(s.sessionFile);
					expect(s.manager.getSessionDir()).toBe(sessionDir);
					expect(s.manager.getCwd()).toBe(path.resolve("/cwd"));
					expect(s.manager.getHeader()).toEqual(header);
					expect(s.manager.getEntries().map(candidate => candidate.id)).toEqual([...entryIds, id]);
					expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
					expect(await s.rows()).toEqual(before);
					await expectIndexedRows(s.storage, before, changedBucket ? [newFile] : []);
				} finally {
					barrier.cancel("test cleanup");
					s.client.allowReplace.resolve();
					await moving.catch(() => {});
				}
			}, 120_000);
		}

		it("moves a draft and nested child tree, confirms the retained startup entry only after SQL, and rolls them back", async () => {
			await using s = await openHeldSession(adapter, url ?? "", "unsent root draft");
			const tree = await seedStoredChildTree(s.manager, s.storage);
			const sessionId = s.manager.getSessionId();
			const oldArtifacts = s.manager.getArtifactsDir()!;
			const targetDir = `${s.manager.getSessionDir()}-moved`;
			const newFile = path.join(targetDir, path.basename(s.sessionFile));
			const newArtifacts = newFile.slice(0, -".jsonl".length);
			const relocated = (file: string) =>
				file === s.sessionFile ? newFile : path.join(newArtifacts, path.relative(oldArtifacts, file));
			const before = await s.rows();
			s.client.holdQueryPrefix = `UPDATE ${s.storage.table} SET path`;
			s.client.holdNextReplace = true;
			const moving = s.manager.moveTo("/moved-cwd", targetDir);
			void moving.catch(() => {});
			const barrier = new StartupMessageBarrier(s.manager, async () => {});
			try {
				await Promise.race([s.client.replaceStarted.promise, moving]);
				const { id, write } = s.manager.appendCustomMessageEntryWithWrite(
					"startup",
					"retained during SQL move",
					false,
				);
				const entry = s.manager.getEntries().find(candidate => candidate.id === id);
				const receipt = barrier.retain(id, write);
				const snapshot = s.manager.captureState();
				expect(write.isRetained).toBe(true);
				expect(receipt.state.status).toBe("pending");
				expect(barrier.isOpen).toBe(false);
				expect(s.storage.existsSync(newFile)).toBe(true);
				expect(s.storage.existsConfirmedSync(newFile)).toBe(false);
				expect(() => s.storage.openWriter(tree.childFile)).toThrow("moving");
				s.client.allowReplace.resolve();
				await moving;
				expect(await receipt.written).toEqual({ entryId: id, sessionId, sessionFile: newFile });
				expect(s.manager.getSessionId()).toBe(sessionId);
				expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
				const reopened = await SessionManager.open(newFile, undefined, s.storage);
				try {
					expect(reopened.getSessionId()).toBe(sessionId);
					expect(reopened.getRecordedCwd()).toBe(path.resolve("/moved-cwd"));
					expect(reopened.getEntries().filter(candidate => candidate.id === id)).toHaveLength(1);
				} finally {
					await reopened.close();
				}

				const after = await s.rows();
				expect(after.map(row => row.path).sort()).toEqual(before.map(row => relocated(row.path)).sort());
				await expectIndexedRows(
					s.storage,
					after,
					before.map(row => row.path),
				);
				for (const row of before.filter(row => row.path !== s.sessionFile)) {
					expect(after.find(candidate => candidate.path === relocated(row.path))?.content).toBe(row.content);
				}
				const children = await collectSubSessions(newFile, { storage: s.storage });
				expect(Object.keys(children).sort()).toEqual(["Child", "Child/Child.Helper"]);
				expect(children.Child.header?.id).toBe(tree.childId);
				expect(children["Child/Child.Helper"].aborted).toBe(true);
				expect(await s.manager.consumeDraft()).toBe("unsent root draft");
				await s.manager.saveDraft("unsent root draft");

				await s.manager.rollbackMove(snapshot);
				expect(s.manager.getSessionFile()).toBe(s.sessionFile);
				expect(s.manager.getSessionId()).toBe(sessionId);
				expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
				const restored = await s.rows();
				expect(restored.map(row => row.path).sort()).toEqual(before.map(row => row.path).sort());
				await expectIndexedRows(
					s.storage,
					restored,
					after.map(row => row.path),
				);
				expect(await s.manager.consumeDraft()).toBe("unsent root draft");
				const nested = await SessionManager.open(tree.nestedFile, undefined, s.storage);
				try {
					expect(await nested.consumeDraft()).toBe("nested unsent draft");
					expect(nested.getEntries().some(candidate => candidate.type === "message")).toBe(true);
				} finally {
					await nested.close();
				}
				const restoredChildren = await collectSubSessions(s.sessionFile, { storage: s.storage });
				expect(restoredChildren["Child/Child.Helper"].aborted).toBe(true);
				expect((await s.storage.readText(s.sessionFile)).split(`"id":"${id}"`).length - 1).toBe(1);
			} finally {
				barrier.cancel("test cleanup");
				s.client.allowReplace.resolve();
				await moving.catch(() => {});
			}
		}, 120_000);

		for (const failure of ["journal rename", "child publication"] as const) {
			it(`restores backing rows and the index after a real SQL ${failure} failure without confirming a pending entry`, async () => {
				await using s = await openHeldSession(adapter, url ?? "", "draft survives failed move");
				const tree = await seedStoredChildTree(s.manager, s.storage);
				const targetDir = `${s.manager.getSessionDir()}-rejected`;
				const newFile = path.join(targetDir, path.basename(s.sessionFile));
				const newArtifacts = newFile.slice(0, -".jsonl".length);
				if (failure === "journal rename") {
					const blocker = path.join(s.manager.getSessionDir(), "existing-row");
					await s.storage.writeText(blocker, "unrelated row");
					await s.rejectCoexistence(blocker, newFile);
				} else {
					await s.rejectCoexistence(tree.childFile, path.join(newArtifacts, "Child.jsonl"));
				}
				const before = await s.rows();
				s.client.holdQueryPrefix = `UPDATE ${s.storage.table} SET path`;
				s.client.holdNextReplace = true;
				const moving = s.manager.moveTo("/rejected-cwd", targetDir);
				void moving.catch(() => {});
				const barrier = new StartupMessageBarrier(s.manager, async () => {});
				try {
					await Promise.race([s.client.replaceStarted.promise, moving]);
					const { id, write } = s.manager.appendCustomMessageEntryWithWrite(
						"startup",
						"still retained after failure",
						false,
					);
					const entry = s.manager.getEntries().find(candidate => candidate.id === id);
					const receipt = barrier.retain(id, write);
					let confirmed = false;
					void receipt.written.then(
						() => {
							confirmed = true;
						},
						() => {},
					);
					expect(receipt.state.status).toBe("pending");
					expect(barrier.isOpen).toBe(false);
					s.client.allowReplace.resolve();
					await expect(moving).rejects.toThrow();
					expect(confirmed).toBe(false);
					expect(barrier.isOpen).toBe(false);
					expect(write.state.status).toBe("failed");
					expect(write.isRetained).toBe(true);
					expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
					barrier.cancel("inspect failed move before retrying");
					expect(s.manager.getSessionFile()).toBe(s.sessionFile);
					expect(s.manager.getCwd()).toBe(path.resolve("/cwd"));
					expect(await s.rows()).toEqual(before);
					await expectIndexedRows(s.storage, before, [newFile, path.join(newArtifacts, "draft.txt")]);
					const children = await collectSubSessions(s.sessionFile, { storage: s.storage });
					expect(children["Child/Child.Helper"].aborted).toBe(true);
					expect(await s.manager.consumeDraft()).toBe("draft survives failed move");
					await s.manager.recoverPersistenceFromCurrentState();
					expect((await s.storage.readText(s.sessionFile)).split(`"id":"${id}"`).length - 1).toBe(1);
					expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
				} finally {
					barrier.cancel("test cleanup");
					s.client.allowReplace.resolve();
					await moving.catch(() => {});
				}
			}, 120_000);
		}

		it("does not replace a sidecar another SQL client publishes after the move's index snapshot", async () => {
			await using s = await openHeldSession(adapter, url ?? "", "source draft");
			const targetDir = `${s.manager.getSessionDir()}-occupied`;
			const newFile = path.join(targetDir, path.basename(s.sessionFile));
			const newDraft = path.join(newFile.slice(0, -".jsonl".length), "draft.txt");
			const before = await s.rows();
			s.client.holdQueryPrefix = `INSERT INTO ${s.storage.table} (path, content, mtime_ms, title`;
			s.client.holdPath = newDraft;
			s.client.holdNextReplace = true;
			const moving = s.manager.moveTo("/occupied-cwd", targetDir);
			void moving.catch(() => {});
			try {
				await Promise.race([s.client.replaceStarted.promise, moving]);
				// The publish is held before SQL executes it; a second storage has its own index.
				const peer = await SqlSessionStorage.create({
					client: s.client,
					adapter,
					table: s.storage.table,
					createTable: false,
				});
				await peer.writeText(newDraft, "destination draft from another writer");
				s.client.allowReplace.resolve();
				await expect(moving).rejects.toBeInstanceOf(SessionWriteConflictError);
				const after = await s.rows();
				expect(after).toHaveLength(before.length + 1);
				for (const row of before) expect(after).toContainEqual(row);
				expect(after).toContainEqual({ path: newDraft, content: "destination draft from another writer" });
				await expectIndexedRows(s.storage, after, [newFile]);
				expect(s.manager.getSessionFile()).toBe(s.sessionFile);
				expect(await s.manager.consumeDraft()).toBe("source draft");
				expect(await peer.readText(newDraft)).toBe("destination draft from another writer");
			} finally {
				s.client.allowReplace.resolve();
				await moving.catch(() => {});
			}
		}, 120_000);

		for (const side of ["source", "destination"] as const) {
			it(`refuses an open ${side} child writer without moving rows, closing it, or settling a retained entry`, async () => {
				await using s = await openHeldSession(adapter, url ?? "", "draft stays with original tree");
				const tree = await seedStoredChildTree(s.manager, s.storage);
				const targetDir = `${s.manager.getSessionDir()}-live`;
				const newFile = path.join(targetDir, path.basename(s.sessionFile));
				const writerFile =
					side === "source" ? tree.nestedFile : path.join(newFile.slice(0, -".jsonl".length), "AlreadyHere.jsonl");
				if (side === "destination") {
					const destination = await SessionManager.open(writerFile, undefined, s.storage, { initialCwd: "/cwd" });
					await destination.close();
				}
				const writer = s.storage.openWriter(writerFile);
				const before = await s.rows();
				s.client.holdQueryPrefix = "SELECT path, mtime_ms";
				s.client.holdNextReplace = true;
				const moving = s.manager.moveTo("/live-cwd", targetDir);
				void moving.catch(() => {});
				const barrier = new StartupMessageBarrier(s.manager, async () => {});
				try {
					await Promise.race([s.client.replaceStarted.promise, moving]);
					const { id, write } = s.manager.appendCustomMessageEntryWithWrite(
						"startup",
						"pending through refusal",
						false,
					);
					const entry = s.manager.getEntries().find(candidate => candidate.id === id);
					const receipt = barrier.retain(id, write);
					const pending = write.state;
					s.client.allowReplace.resolve();
					await expect(moving).rejects.toThrow("writer is still open");
					expect(write.state).toBe(pending);
					expect(write.isRetained).toBe(true);
					expect(barrier.isOpen).toBe(false);
					expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
					expect(s.manager.getSessionFile()).toBe(s.sessionFile);
					expect(await s.rows()).toEqual(before);
					await expectIndexedRows(s.storage, before, [newFile]);
					expect(writer.isOpen()).toBe(true);
					await writer.append(
						`${JSON.stringify({
							type: "message",
							id: "after-refusal",
							parentId: null,
							timestamp: new Date(0).toISOString(),
							message: { role: "user", content: "child still writes", timestamp: 2 },
						})}\n`,
					);
					await writer.close();
					const resumed = await SessionManager.open(writerFile, undefined, s.storage);
					try {
						expect(resumed.getEntries().find(candidate => candidate.id === "after-refusal")).toMatchObject({
							type: "message",
							message: { role: "user", content: "child still writes" },
						});
					} finally {
						await resumed.close();
					}
					const children = await collectSubSessions(s.sessionFile, { storage: s.storage });
					expect(children["Child/Child.Helper"].aborted).toBe(true);
					expect(await s.manager.consumeDraft()).toBe("draft stays with original tree");
					await s.manager.recoverPersistenceFromCurrentState(write);
					expect(await receipt.written).toEqual({
						entryId: id,
						sessionId: s.manager.getSessionId(),
						sessionFile: s.sessionFile,
					});
				} finally {
					barrier.cancel("test cleanup");
					s.client.allowReplace.resolve();
					await moving.catch(() => {});
					await writer.close();
				}
			}, 120_000);
		}

		it("keeps a shared destination reserved until every overlapping SQL rename settles", async () => {
			await using s = await openHeldSession(adapter, url ?? "");
			const firstSource = path.join(s.manager.getSessionDir(), "first.txt");
			const secondSource = path.join(s.manager.getSessionDir(), "second.txt");
			const destination = path.join(s.manager.getSessionDir(), "shared.txt");
			await s.storage.writeText(firstSource, "first content");
			await s.storage.writeText(secondSource, "second content");
			s.client.holdQueryPrefix = `UPDATE ${s.storage.table} SET path`;
			s.client.holdPath = secondSource;
			s.client.holdNextReplace = true;
			// Both reserve the destination before the first backend transaction finishes.
			const first = s.storage.rename(firstSource, destination);
			const second = s.storage.rename(secondSource, destination);
			void first.catch(() => {});
			void second.catch(() => {});
			try {
				await first;
				await Promise.race([s.client.replaceStarted.promise, second]);
				expect(() => {
					const writer = s.storage.openWriter(destination);
					void writer.close();
				}).toThrow("moving");
				s.client.allowReplace.resolve();
				await second;
				expect(await s.storage.readText(destination)).toBe("second content");
				await expectIndexedRows(s.storage, await s.rows(), [firstSource, secondSource]);
				const writer = s.storage.openWriter(destination);
				await writer.append(" after both moves");
				await writer.close();
				expect(await s.storage.readText(destination)).toBe("second content after both moves");
			} finally {
				s.client.allowReplace.resolve();
				await Promise.allSettled([first, second]);
			}
		}, 120_000);

		it("refuses identical destination drafts and markers without deleting them when a later child failure is armed", async () => {
			await using s = await openHeldSession(adapter, url ?? "", "identical draft");
			const tree = await seedStoredChildTree(s.manager, s.storage);
			const targetDir = `${s.manager.getSessionDir()}-identical`;
			const newFile = path.join(targetDir, path.basename(s.sessionFile));
			const newArtifacts = newFile.slice(0, -".jsonl".length);
			const newDraft = path.join(newArtifacts, "draft.txt");
			const newMarker = path.join(newArtifacts, ".draft-only-session");
			const newNested = path.join(newArtifacts, path.relative(s.manager.getArtifactsDir()!, tree.nestedFile));
			// This real constraint fails only after the root directory's sidecars
			// would have been copied. Identical-content readback must not reach it.
			await s.rejectCoexistence(tree.nestedFile, newNested);
			const before = await s.rows();
			s.client.holdQueryPrefix = `INSERT INTO ${s.storage.table} (path, content, mtime_ms, title`;
			s.client.holdNextReplace = true;
			const moving = s.manager.moveTo("/identical-cwd", targetDir);
			void moving.catch(() => {});
			try {
				await Promise.race([s.client.replaceStarted.promise, moving]);
				const peer = await SqlSessionStorage.create({
					client: s.client,
					adapter,
					table: s.storage.table,
					createTable: false,
				});
				// Both predate this move's first actual sidecar INSERT, but not its index snapshot.
				await peer.writeText(newDraft, "identical draft");
				await peer.writeText(newMarker, "");
				s.client.allowReplace.resolve();
				await expect(moving).rejects.toBeInstanceOf(SessionWriteConflictError);
				const after = await s.rows();
				expect(after).toHaveLength(before.length + 2);
				for (const row of before) expect(after).toContainEqual(row);
				expect(after).toContainEqual({ path: newDraft, content: "identical draft" });
				expect(after).toContainEqual({ path: newMarker, content: "" });
				await expectIndexedRows(s.storage, after, [newFile, newNested]);
				expect(s.manager.getSessionFile()).toBe(s.sessionFile);
				expect(await s.manager.consumeDraft()).toBe("identical draft");
				expect(await peer.readText(newDraft)).toBe("identical draft");
				expect(await peer.readText(newMarker)).toBe("");
			} finally {
				s.client.allowReplace.resolve();
				await moving.catch(() => {});
			}
		}, 120_000);

		for (const verificationFails of [false, true]) {
			it(
				verificationFails
					? "fails closed after a committed SQL rename loses its acknowledgement and cannot be verified"
					: "verifies a committed SQL rename after acknowledgement loss without recreating the source",
				async () => {
					await using s = await openHeldSession(adapter, url ?? "", "draft before acknowledgement loss");
					await seedStoredChildTree(s.manager, s.storage);
					const sessionId = s.manager.getSessionId();
					const targetDir = `${s.manager.getSessionDir()}-lost-ack`;
					const newFile = path.join(targetDir, path.basename(s.sessionFile));
					const before = await s.rows();
					s.client.holdQueryPrefix = `UPDATE ${s.storage.table} SET path`;
					s.client.holdNextReplace = true;
					const moving = s.manager.moveTo("/lost-ack-cwd", targetDir);
					void moving.catch(() => {});
					const barrier = new StartupMessageBarrier(s.manager, async () => {});
					try {
						await Promise.race([s.client.replaceStarted.promise, moving]);
						const { id, write } = s.manager.appendCustomMessageEntryWithWrite(
							"startup",
							"entry retained while acknowledgement is lost",
							false,
						);
						const entry = s.manager.getEntries().find(candidate => candidate.id === id);
						const receipt = barrier.retain(id, write);
						const queuedRecovery = s.manager.recoverPersistenceFromCurrentState(write);
						void queuedRecovery.catch(() => {});
						let confirmed = false;
						void receipt.written.then(
							() => {
								confirmed = true;
							},
							() => {},
						);
						expect(receipt.state.status).toBe("pending");
						expect(barrier.isOpen).toBe(false);
						s.client.loseNextTransactionAcknowledgement = true;
						s.client.failIndexReadAfterLostAcknowledgement = verificationFails;
						s.client.allowReplace.resolve();
						if (verificationFails) {
							await expect(moving).rejects.toBeInstanceOf(SessionPersistenceIndeterminateError);
							expect(confirmed).toBe(false);
							expect(barrier.isOpen).toBe(false);
							expect(write.isRetained).toBe(true);
							expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
							barrier.cancel("inspect fail-closed state");
							await expect(queuedRecovery).rejects.toThrow("indeterminate");
							await expect(s.manager.recoverPersistenceFromCurrentState(write)).rejects.toThrow("indeterminate");
							await expect(s.manager.ensureOnDisk()).rejects.toThrow("indeterminate");
							expect(() => s.manager.appendMessage(assistant("must not recreate source"))).toThrow(
								"indeterminate",
							);
							await expect(s.manager.close()).rejects.toThrow("indeterminate");
							const after = await s.rows();
							expect(after).toHaveLength(before.length);
							expect(after.some(row => row.path === s.sessionFile)).toBe(false);
							expect(after.find(row => row.path === newFile)?.content).toBe(
								before.find(row => row.path === s.sessionFile)?.content,
							);
							for (const row of before.filter(row => row.path !== s.sessionFile)) {
								expect(after).toContainEqual(row);
							}
							await expectIndexedRows(s.storage, after, [s.sessionFile]);
						} else {
							await moving;
							expect(await receipt.written).toEqual({ entryId: id, sessionId, sessionFile: newFile });
							expect(s.manager.getSessionFile()).toBe(newFile);
							expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
							await queuedRecovery;
							await s.manager.flush();
							const after = await s.rows();
							expect(after).toHaveLength(before.length);
							expect(after.find(row => row.path === newFile)?.content.split(`"id":"${id}"`).length).toBe(2);
							for (const row of before) expect(s.storage.existsSync(row.path)).toBe(false);
							await expectIndexedRows(
								s.storage,
								after,
								before.map(row => row.path),
							);
							expect(await s.manager.consumeDraft()).toBe("draft before acknowledgement loss");
						}
					} finally {
						barrier.cancel("test cleanup");
						s.client.allowReplace.resolve();
						await moving.catch(() => {});
					}
				},
				120_000,
			);
		}

		it("fails closed without deleting an unacknowledged sidecar creation or its source", async () => {
			await using s = await openHeldSession(adapter, url ?? "", "draft with unacknowledged copy");
			await seedStoredChildTree(s.manager, s.storage);
			const targetDir = `${s.manager.getSessionDir()}-create-lost-ack`;
			const newFile = path.join(targetDir, path.basename(s.sessionFile));
			const newDraft = path.join(newFile.slice(0, -".jsonl".length), "draft.txt");
			const before = await s.rows();
			s.client.holdQueryPrefix = `INSERT INTO ${s.storage.table} (path, content, mtime_ms, title`;
			s.client.holdPath = newDraft;
			s.client.holdNextReplace = true;
			s.client.loseCreateAcknowledgementFor = newDraft;
			const moving = s.manager.moveTo("/create-lost-ack-cwd", targetDir);
			void moving.catch(() => {});
			const barrier = new StartupMessageBarrier(s.manager, async () => {});
			try {
				await Promise.race([s.client.replaceStarted.promise, moving]);
				const { id, write } = s.manager.appendCustomMessageEntryWithWrite(
					"startup",
					"must not confirm an indeterminate move",
					false,
				);
				const entry = s.manager.getEntries().find(candidate => candidate.id === id);
				const receipt = barrier.retain(id, write);
				const queuedRecovery = s.manager.recoverPersistenceFromCurrentState(write);
				void queuedRecovery.catch(() => {});
				let confirmed = false;
				void receipt.written.then(
					() => {
						confirmed = true;
					},
					() => {},
				);
				expect(receipt.state.status).toBe("pending");
				s.client.allowReplace.resolve();
				await expect(moving).rejects.toBeInstanceOf(SessionPersistenceIndeterminateError);
				expect(confirmed).toBe(false);
				expect(barrier.isOpen).toBe(false);
				expect(write.isRetained).toBe(true);
				expect(s.manager.getEntries().find(candidate => candidate.id === id)).toBe(entry);
				barrier.cancel("inspect unacknowledged creation");
				await expect(queuedRecovery).rejects.toThrow("indeterminate");
				await expect(s.manager.recoverPersistenceFromCurrentState(write)).rejects.toThrow("indeterminate");
				await expect(s.manager.ensureOnDisk()).rejects.toThrow("indeterminate");
				await expect(s.manager.close()).rejects.toThrow("indeterminate");
				// The journal rollback is verified, but sidecar ownership is not:
				// both copies stay, and the manager may not resume publication.
				const after = await s.rows();
				expect(after).toHaveLength(before.length + 1);
				for (const row of before) expect(after).toContainEqual(row);
				expect(after).toContainEqual({ path: newDraft, content: "draft with unacknowledged copy" });
				await expectIndexedRows(s.storage, after, [newFile]);
				expect(s.manager.getSessionFile()).toBe(s.sessionFile);
			} finally {
				barrier.cancel("test cleanup");
				s.client.allowReplace.resolve();
				await moving.catch(() => {});
			}
		}, 120_000);
	});
}
