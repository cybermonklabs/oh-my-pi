/**
 * Integration: `SessionManager` driven by `SqlSessionStorage` (SQLite
 * backend) instead of the file-backed store. Verifies the SQL substrate is
 * genuinely pluggable — append → flush → reload via `open()` works against
 * a real `Bun.SQL` connection, and `SessionManager.list()` enumerates rows
 * out of the table.
 */

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai";
import {
	SessionManager,
	SessionMoveRefusedError,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { StartupMessageBarrier } from "@oh-my-pi/pi-coding-agent/session/startup-message-barrier";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { SQL } from "bun";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";

// Storage keys are platform paths; `/sessions/...` is only drive-relative on Windows,
// so a resolved `open()` would address a different key than `create()` wrote.
const virtualDir = (dir: string): string => path.resolve(dir);

function fakeUsage(input: number, output: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

class HeldSqlClient implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	holdNextReplace = false;
	holdQueryPrefix = "UPDATE omp_session_files SET content";
	holdPath: string | undefined;
	loseNextTransactionAcknowledgement = false;
	failIndexReadAfterLostAcknowledgement = false;
	loseCreateAcknowledgementFor: string | undefined;
	#failNextIndexRead = false;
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
	it("persists appended assistant messages into SQL and reloads via open()", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/proj");

		const manager = SessionManager.create("/cwd", sessionDir, storage);
		manager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "hi" }],
			usage: fakeUsage(10, 5),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});

		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeDefined();
		const sessionFilePath = sessionFile as string;
		expect(sessionFilePath.startsWith(sessionDir)).toBe(true);

		// `appendMessage` queues the cold-path rewrite onto SessionManager's
		// internal persist chain via a fire-and-forget call. `flush()` awaits
		// that chain; `drain()` mops up the storage-level pending tail.
		await manager.flush();
		await storage.drain();
		await manager.close();

		const rows = (await client.unsafe(`SELECT content FROM omp_session_files WHERE path = ?`, [
			sessionFilePath,
		])) as Array<{ content: string }>;
		expect(rows).toHaveLength(1);
		const lines = rows[0].content.trim().split("\n");
		expect(lines.length).toBeGreaterThanOrEqual(3);
		// The fixed-width title slot is always the first physical line; the session header follows.
		const slot = JSON.parse(lines[0]);
		expect(slot.type).toBe("title");
		const header = JSON.parse(lines[1]);
		expect(header.type).toBe("session");
		const msg = JSON.parse(lines[lines.length - 1]);
		expect(msg.type).toBe("message");
		expect(msg.message.role).toBe("assistant");
		expect(msg.message.content[0].text).toBe("hi");

		const reopened = await SessionManager.open(sessionFilePath, sessionDir, storage);
		const leaf = reopened.getLeafEntry();
		expect(leaf).toBeDefined();
		expect(leaf?.type).toBe("message");
		await reopened.close();
		await client.end();
	});

	it("SessionManager.list returns SQL-backed sessions for the cwd", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/list-proj");

		const a = SessionManager.create("/cwd", sessionDir, storage);
		a.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "alpha" }],
			usage: fakeUsage(1, 1),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await a.flush();
		await storage.drain();
		await a.close();

		const b = SessionManager.create("/cwd", sessionDir, storage);
		b.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "beta" }],
			usage: fakeUsage(1, 1),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await b.flush();
		await storage.drain();
		await b.close();

		const aFile = a.getSessionFile();
		const bFile = b.getSessionFile();
		expect(aFile).toBeDefined();
		expect(bFile).toBeDefined();

		const sessions = await SessionManager.list("/cwd", sessionDir, storage);
		const sessionFiles = sessions.map(s => s.path).sort();
		expect(sessionFiles).toContain(aFile as string);
		expect(sessionFiles).toContain(bFile as string);
		await client.end();
	});

	it("rejects a stale rewrite after another SQL storage appends", async () => {
		const client = new SQL("sqlite::memory:");
		const firstStorage = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/shared");
		const first = SessionManager.create("/cwd", sessionDir, firstStorage);
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");

		const secondStorage = await SqlSessionStorage.create({ client });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable SQL peer turn", timestamp: Date.now() });
		await second.close();

		await expect(first.rewriteEntries()).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(await secondStorage.readText(sessionFile)).toContain("durable SQL peer turn");
		await client.end();
	});
	it("recovers a fenced rewrite size conflict with the real SQLite backend", async () => {
		const client = new SQL("sqlite::memory:");
		const heldClient = new HeldSqlClient(client);
		const storage = await SqlSessionStorage.create({ client: heldClient });
		const manager = SessionManager.create("/cwd", virtualDir("/sessions/rewrite-race"), storage);
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");

		manager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "seed reply" }],
			usage: fakeUsage(1, 1),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		manager.appendMessage({ role: "user", content: "before rewrite", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();
		const turn = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
		if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected user turn");
		turn.message.content = "pruned before rewrite";

		heldClient.holdNextReplace = true;
		const rewritePublished = manager.rewriteEntries();
		await heldClient.replaceStarted.promise;
		manager.appendMessage({ role: "user", content: "fenced append", timestamp: Date.now() });
		heldClient.allowReplace.resolve();
		await rewritePublished.catch(() => {});
		await manager.flush().catch(() => {});

		manager.appendMessage({ role: "user", content: "later turn", timestamp: Date.now() });
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});

		const body = await storage.readText(sessionFile);
		expect(body).toContain("fenced append");
		expect(body).toContain("later turn");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
		await manager.close();
		await client.end();
	});

	it("counts a new session as resumable only once SQL confirms its first write", async () => {
		// The index entry appears before the backend acknowledges the write; an exit-time
		// resume hint read in that window would advertise a session the exit then loses.
		const client = new SQL("sqlite::memory:");
		const heldClient = new HeldSqlClient(client);
		const storage = await SqlSessionStorage.create({ client: heldClient });
		const manager = SessionManager.create("/cwd", virtualDir("/sessions/unconfirmed"), storage);
		heldClient.holdQueryPrefix = "INSERT INTO omp_session_files";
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
		heldClient.holdQueryPrefix = "INSERT INTO omp_session_files";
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

/** Each real backend case has its own table; PostgreSQL is enabled by the build's disposable DSN. */
const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite::memory:" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL || undefined },
];

async function openHeldSession(adapter: SqlSessionStorageAdapter, url: string, draft?: string) {
	const raw = new SQL(url);
	const table = `omp_move_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
	const client = new HeldSqlClient(raw);
	const close = async (): Promise<void> => {
		client.allowReplace.resolve();
		if (adapter !== "sqlite") await raw.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
		await raw.end();
	};
	try {
		const storage = await SqlSessionStorage.create({ client, adapter, table });
		const manager = SessionManager.create("/cwd", virtualDir(`/sessions/${table}`), storage);
		if (draft !== undefined) await manager.saveDraft(draft);
		else await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile()!;
		return {
			client,
			storage,
			manager,
			sessionFile,
			async rows(): Promise<Array<{ path: string; content: string }>> {
				return (await raw.unsafe(`SELECT path, content FROM ${table} ORDER BY path`)) as Array<{
					path: string;
					content: string;
				}>;
			},
			async rejectCoexistence(first: string, second: string): Promise<void> {
				const literals = [first, second].map(file => `'${file.replaceAll("'", "''")}'`).join(", ");
				await raw.unsafe(`CREATE UNIQUE INDEX ${table}_collision ON ${table} ((1)) WHERE path IN (${literals})`);
			},
			async [Symbol.asyncDispose]() {
				client.allowReplace.resolve();
				await manager.close().catch(() => undefined);
				await close();
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/** Seed actual child/advisor journals, nested drafts and tombstones through fork-native helpers. */
async function seedStoredChildTree(parent: SessionManager, storage: SqlSessionStorage) {
	const childFile = path.join(parent.getArtifactsDir()!, "Child.jsonl");
	const child = await SessionManager.open(childFile, undefined, storage, {
		initialCwd: parent.getCwd(),
		parentSession: parent.getSessionFile(),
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
		await storage.writeTextAtomic(getAgentTombstonePath(path.join(parent.getArtifactsDir()!, "Gone.jsonl")), "");
		const advisorFile = path.join(child.getArtifactsDir()!, "__advisor.reviewer.jsonl");
		const advisor = await SessionManager.open(advisorFile, undefined, storage, {
			initialCwd: parent.getCwd(),
			suppressBreadcrumb: true,
		});
		try {
			advisor.appendMessage(assistant("stored advisor reply"));
			await advisor.saveDraft("advisor draft");
		} finally {
			await advisor.close();
		}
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
				const foreignId = `${sessionId[0] === "0" ? "1" : "0"}${sessionId.slice(1)}`;
				const replacement = original.replace(`"id":"${sessionId}"`, `"id":"${foreignId}"`);
				expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
				expect(replacement).not.toBe(original);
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
					await peer.writeText(s.sessionFile, replacement);
					const before = await s.rows();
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
				const child = await SessionManager.open(relocated(tree.childFile), undefined, s.storage);
				try {
					expect(child.getSessionId()).toBe(tree.childId);
				} finally {
					await child.close();
				}
				expect(await s.storage.readText(getAgentTombstonePath(relocated(tree.nestedFile)))).toBe("");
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
				expect(await s.storage.readText(getAgentTombstonePath(tree.nestedFile))).toBe("");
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
					expect(await s.storage.readText(getAgentTombstonePath(tree.nestedFile))).toBe("");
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

		for (const identical of [false, true]) {
			it(
				identical
					? "refuses identical destination drafts and markers without deleting them when a later child failure is armed"
					: "does not replace a sidecar another SQL client publishes after the move's index snapshot",
				async () => {
					await using s = await openHeldSession(adapter, url ?? "", "source draft");
					const tree = await seedStoredChildTree(s.manager, s.storage);
					const targetDir = `${s.manager.getSessionDir()}-occupied`;
					const newFile = path.join(targetDir, path.basename(s.sessionFile));
					const newArtifacts = newFile.slice(0, -".jsonl".length);
					const newDraft = path.join(newArtifacts, "draft.txt");
					const newMarker = path.join(newArtifacts, ".draft-only-session");
					const newNested = path.join(newArtifacts, path.relative(s.manager.getArtifactsDir()!, tree.nestedFile));
					if (identical) await s.rejectCoexistence(tree.nestedFile, newNested);
					const before = await s.rows();
					s.client.holdQueryPrefix = `INSERT INTO ${s.storage.table} (path, content, mtime_ms, title`;
					s.client.holdPath = identical ? undefined : newDraft;
					s.client.holdNextReplace = true;
					const moving = s.manager.moveTo("/occupied-cwd", targetDir);
					void moving.catch(() => {});
					try {
						await Promise.race([s.client.replaceStarted.promise, moving]);
						const peer = await SqlSessionStorage.create({
							client: s.client,
							adapter,
							table: s.storage.table,
							createTable: false,
						});
						const destinationDraft = identical ? "source draft" : "destination draft from another writer";
						await peer.writeText(newDraft, destinationDraft);
						if (identical) await peer.writeText(newMarker, "");
						s.client.allowReplace.resolve();
						await expect(moving).rejects.toBeInstanceOf(SessionWriteConflictError);
						const after = await s.rows();
						expect(after).toHaveLength(before.length + (identical ? 2 : 1));
						for (const row of before) expect(after).toContainEqual(row);
						expect(after).toContainEqual({ path: newDraft, content: destinationDraft });
						if (identical) expect(after).toContainEqual({ path: newMarker, content: "" });
						await expectIndexedRows(s.storage, after, [newFile, newNested]);
						expect(s.manager.getSessionFile()).toBe(s.sessionFile);
						expect(await s.manager.consumeDraft()).toBe("source draft");
						expect(await peer.readText(newDraft)).toBe(destinationDraft);
						if (identical) expect(await peer.readText(newMarker)).toBe("");
					} finally {
						s.client.allowReplace.resolve();
						await moving.catch(() => {});
					}
				},
				120_000,
			);
		}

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
					expect(await s.storage.readText(getAgentTombstonePath(tree.nestedFile))).toBe("");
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
							await expect(s.manager.setSessionName("must not rename source", "user")).rejects.toThrow(
								"indeterminate",
							);
							await expect(s.manager.rewriteEntries()).rejects.toThrow("indeterminate");
							await expect(s.manager.appendEntriesAtomically(() => {})).rejects.toThrow("indeterminate");
							await expect(s.manager.close()).rejects.toThrow("indeterminate");
							const after = await s.rows();
							expect(after).toHaveLength(before.length);
							expect(after.some(row => row.path === s.sessionFile)).toBe(false);
							expect(after.find(row => row.path === newFile)?.content).toBe(
								before.find(row => row.path === s.sessionFile)?.content,
							);
							for (const row of before.filter(row => row.path !== s.sessionFile))
								expect(after).toContainEqual(row);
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

		it("keeps relocation failure on the old logical journal while a replacement session confirms its own entry", async () => {
			await using s = await openHeldSession(adapter, url ?? "");
			const oldSnapshot = s.manager.captureState();
			const targetDir = `${s.manager.getSessionDir()}-terminal`;
			const newFile = path.join(targetDir, path.basename(s.sessionFile));
			const before = await s.rows();
			s.client.loseNextTransactionAcknowledgement = true;
			s.client.failIndexReadAfterLostAcknowledgement = true;
			await expect(s.manager.moveTo("/terminal-cwd", targetDir)).rejects.toBeInstanceOf(
				SessionPersistenceIndeterminateError,
			);
			await expect(s.manager.close()).rejects.toThrow("indeterminate");
			await s.manager.newSession();
			const successorFile = s.manager.getSessionFile()!;
			const successorId = s.manager.getSessionId();
			const { write } = s.manager.appendCustomMessageEntryWithWrite("startup", "replacement note", false);
			await s.manager.flush();
			expect(write.state).toMatchObject({ status: "written", sessionId: successorId, sessionFile: successorFile });
			expect(write.isRetained).toBe(true);
			expect(await s.storage.readText(successorFile)).toContain("replacement note");
			const successorSnapshot = s.manager.captureState();
			s.manager.restoreState(oldSnapshot);
			expect(write.isRetained).toBe(false);
			await expect(s.manager.ensureOnDisk()).rejects.toThrow("indeterminate");
			await expect(s.manager.recoverPersistenceFromCurrentState()).rejects.toThrow("indeterminate");
			await expect(s.manager.close()).rejects.toThrow("indeterminate");
			expect((await s.rows()).find(row => row.path === newFile)?.content).toBe(before[0].content);
			expect((await s.rows()).some(row => row.path === s.sessionFile)).toBe(false);
			s.manager.restoreState(successorSnapshot);
			await s.manager.close();
		}, 120_000);
	});
}
