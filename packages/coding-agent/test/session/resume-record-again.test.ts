/**
 * A resume record built under other reducers (an older build's) is refused at admission, and the session is read
 * whole: on every resume, until the session's next compaction writes a record this build reads (appendCompaction).
 * Nothing rewrites the session for it. Two passive resumes through a real startup (createAgentSession) and a startup
 * that fails after its claim keep the file, the session id and the stored bytes; an append goes through the normal
 * writer, durably, as one line; and a to-do change, then a compaction, gives a record a reopen reads from the cut
 * with the changed state. On file, SQLite and PostgreSQL storage.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { answer, gatewayModelsYml, gatewaySessionOptions, mockGatewayFetch } from "../helpers/anthropic-gateway";
import { fileCliDatabase } from "../helpers/file-cli-database";

const KiB = 1024;
const REFUSED = "resume declarations or states changed";
const PHASES: TodoPhase[] = [{ name: "Before", tasks: [{ content: "TASK-BEFORE-EDIT", status: "pending" }] }];

type Backend = { name: "file" | "sqlite" | "postgres"; url: string | undefined };
const BACKENDS: Backend[] = [
	{ name: "file", url: "file" },
	{ name: "sqlite", url: "sqlite" },
	{ name: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
];

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "fixture",
		model: "fresh",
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

/** This file's PostgreSQL database, shared by its tests. */
const postgres = fileCliDatabase("postgres", process.env.OMP_TEST_SQL_POSTGRES_URL);

/** The storages of one backend: one to write the session through, and fresh claiming ones, as a resuming CLI's. */
async function backendStorages(backend: Backend, dir: TempDir, cleanup: AsyncDisposableStack) {
	if (backend.name === "file")
		return { writer: new FileSessionStorage(), reader: async () => new FileSessionStorage() };
	const dsn = backend.name === "postgres" ? postgres.dsn : `sqlite://${dir.join("sessions.db")}`;
	const sql = async (claims: boolean): Promise<SessionStorage> => {
		const client = new SQL(dsn);
		cleanup.defer(() => client.end());
		const storage = await SqlSessionStorage.create({ client, claims });
		cleanup.defer(() => storage.drain());
		return storage;
	};
	return { writer: await sql(false), reader: () => sql(true) };
}

/**
 * A session over 1 MiB with a to-do list before its newest compaction's cut, whose record an older build wrote
 * (another reducer digest); and the stored bytes.
 */
async function seedOlderRecord(storages: Awaited<ReturnType<typeof backendStorages>>, dir: TempDir) {
	const sessionDir = dir.join("sessions");
	const writer = SessionManager.create(dir.path(), sessionDir, storages.writer, { suppressBreadcrumb: true });
	writer.appendModelChange("fixture/fresh");
	await writer.ensureOnDisk();
	const todoEntryId = writer.appendCustomEntry("user_todo_edit", { phases: PHASES });
	const padded: string[] = [];
	for (let n = 0; n < 480; n++) {
		const text = `p${n} `.repeat(KiB).slice(0, 3 * KiB);
		padded.push(
			writer.appendMessage(n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text)),
		);
	}
	writer.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
	writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
	const file = writer.getSessionFile()!;
	const sessionId = writer.getSessionId();
	await writer.close();
	const lines = (await storages.writer.readText(file)).split("\n");
	const at = lines.findLastIndex(line => line.includes('"type":"compaction"'));
	const compaction = JSON.parse(lines[at]!) as FileEntry & { resume: { reducers: { digest: string } } };
	compaction.resume.reducers.digest = "digest-of-an-older-build";
	lines[at] = JSON.stringify(compaction);
	const stored = lines.join("\n");
	await storages.writer.writeText(file, stored);
	await storages.writer.drain?.();
	return { file, sessionDir, sessionId, todoEntryId, stored };
}

/**
 * Whether `after` kept what `before` stored: its newest compaction line byte for byte, and its lines as an ordered
 * subsequence (the title slot of a file's head aside, which a startup may set).
 */
function keptAsStored(before: string, after: string) {
	const isTitle = (line: string) => line.includes('"type":"session"') || line.startsWith("#");
	const compaction = (text: string) => text.split("\n").findLast(line => line.includes('"type":"compaction"'));
	const want = before.split("\n").filter(line => line && !isTitle(line));
	const have = after.split("\n").filter(line => line && !isTitle(line));
	let at = 0;
	for (const line of have) if (at < want.length && line === want[at]) at++;
	return { compactionLineKept: compaction(after) === compaction(before), linesKeptInOrder: at === want.length };
}

/** What a startup's model setup needs: a gateway model answered by a mock, in `dir`. */
async function startupOptions(dir: TempDir, cleanup: AsyncDisposableStack) {
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const fetch = mockGatewayFetch(answer);
	cleanup.defer(() => fetch.restore());
	const authStorage = createInMemoryAuthStorage();
	cleanup.defer(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("the gateway model is missing");
	return {
		...gatewaySessionOptions({ path: () => dir.path() }),
		authStorage,
		modelRegistry,
		model,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		toolNames: [],
		contextFiles: [],
		skills: [],
	};
}

/** `storage` behind a proxy that counts its whole-file writes (atomic and synchronous). */
function countingWholeWrites(storage: SessionStorage) {
	let whole = 0;
	const proxy = new Proxy(storage, {
		get(target, property) {
			const value = Reflect.get(target, property, target) as unknown;
			if (typeof value !== "function") return value;
			if (
				property === "writeLinesAtomic" ||
				property === "writeTextAtomic" ||
				property === "writeLinesSync" ||
				property === "writeTextSync"
			) {
				return (...args: unknown[]) => {
					whole++;
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return value.bind(target);
		},
	});
	return { storage: proxy as SessionStorage, whole: () => whole };
}

describe("an old resume record", () => {
	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`on ${backend.name} storage: two passive resumes through a real startup keep file, id and bytes`,
			async () => {
				using dir = TempDir.createSync("@omp-old-record-passive-");
				await using cleanup = new AsyncDisposableStack();
				const storages = await backendStorages(backend, dir, cleanup);
				const seeded = await seedOlderRecord(storages, dir);
				const options = await startupOptions(dir, cleanup);
				for (const round of [1, 2]) {
					const refusals = SessionManager.historyFallbacks[REFUSED] ?? 0;
					const counted = countingWholeWrites(await storages.reader());
					const manager = await SessionManager.open(seeded.file, seeded.sessionDir, counted.storage, {
						suppressBreadcrumb: true,
					});
					const { session } = await createAgentSession({ ...options, sessionManager: manager });
					try {
						await manager.flush();
						// Compared after the startup and before the dispose, which may append its session exit.
						const stored = await (await storages.reader()).readText(seeded.file);
						const kept = keptAsStored(seeded.stored, stored);
						const shown = JSON.stringify({
							round,
							loaded: manager.isHistoryLoaded(),
							refusals: (SessionManager.historyFallbacks[REFUSED] ?? 0) - refusals,
							file: manager.getSessionFile(),
							sessionId: manager.getSessionId(),
							wholeWrites: counted.whole(),
							...kept,
						});
						// The control: the record was refused and the session read whole. Unit S 5.1: on SQL storage the open
						// already read the entries before the cut, at the revision it adopted, so the session is whole before
						// the startup's admission and nothing reads or refuses the record.
						expect(manager.isHistoryLoaded(), shown).toBe(true);
						expect((SessionManager.historyFallbacks[REFUSED] ?? 0) - refusals, shown).toBe(
							backend.name === "file" ? 1 : 0,
						);
						expect(manager.getSessionFile(), shown).toBe(seeded.file);
						expect(manager.getSessionId(), shown).toBe(seeded.sessionId);
						// The compaction line is as stored, and every stored line is still there, in order: a startup may
						// add lines (its title slot, a model change), never rewrite the session.
						expect(kept, shown).toEqual({ compactionLineKept: true, linesKeptInOrder: true });
						// Nothing writes the body whole: a 58 MB session's whole write cost 1.58 s on file storage.
						expect(counted.whole(), shown).toBe(0);
					} finally {
						await session.dispose();
					}
				}
			},
			180_000,
		);

		it.skipIf(!backend.url)(
			`on ${backend.name} storage: a startup that fails after its claim keeps file, id and bytes`,
			async () => {
				using dir = TempDir.createSync("@omp-old-record-failed-");
				await using cleanup = new AsyncDisposableStack();
				const storages = await backendStorages(backend, dir, cleanup);
				const seeded = await seedOlderRecord(storages, dir);
				const options = await startupOptions(dir, cleanup);
				// The manager of the failed startup stays open, as a long-lived host's caller still holds it.
				const failed = await SessionManager.open(seeded.file, seeded.sessionDir, await storages.reader(), {
					suppressBreadcrumb: true,
				});
				cleanup.defer(() => failed.close());
				await expect(
					createAgentSession({
						...options,
						sessionManager: failed,
						systemPrompt: () => {
							throw new Error("the startup fails after its claim");
						},
					}),
				).rejects.toThrow("the startup fails after its claim");
				await failed.flush();
				const afterFailure = await (await storages.reader()).readText(seeded.file);
				// The next resume in this process, while the failed manager is still open.
				const next = await SessionManager.open(seeded.file, seeded.sessionDir, await storages.reader(), {
					suppressBreadcrumb: true,
				});
				cleanup.defer(() => next.close());
				await next.admitHistory();
				const release = next.claimForWriting();
				const appended = next.appendMessage({ role: "user", content: "the next resume", timestamp: Date.now() });
				await next.flush();
				release();
				const stored = await (await storages.reader()).readText(seeded.file);
				const shown = JSON.stringify({
					unchangedAfterFailure: afterFailure === seeded.stored,
					file: next.getSessionFile(),
					sessionId: next.getSessionId(),
					appended: stored.includes(`"id":"${appended}"`),
				});
				expect(afterFailure === seeded.stored, shown).toBe(true);
				expect(next.getSessionFile(), shown).toBe(seeded.file);
				expect(next.getSessionId(), shown).toBe(seeded.sessionId);
				expect(stored.startsWith(seeded.stored), shown).toBe(true);
				expect(stored.includes(`"id":"${appended}"`), shown).toBe(true);
			},
			180_000,
		);

		it.skipIf(!backend.url)(
			`on ${backend.name} storage: an append goes through the normal writer, durably, as one line`,
			async () => {
				using dir = TempDir.createSync("@omp-old-record-append-");
				await using cleanup = new AsyncDisposableStack();
				const storages = await backendStorages(backend, dir, cleanup);
				const seeded = await seedOlderRecord(storages, dir);
				const counted = countingWholeWrites(await storages.reader());
				const manager = await SessionManager.open(seeded.file, seeded.sessionDir, counted.storage, {
					suppressBreadcrumb: true,
				});
				cleanup.defer(() => manager.close());
				await manager.admitHistory();
				expect(manager.isHistoryLoaded(), "the control: the record was refused").toBe(true);
				const release = manager.claimForWriting();
				cleanup.defer(release);
				const appended = manager.appendMessage({
					role: "user",
					content: "a durable append",
					timestamp: Date.now(),
				});
				// Durable before any flush or close: acknowledged by the store, read through a fresh store.
				await (counted.storage as { confirmWrites?: (path: string) => Promise<void> }).confirmWrites?.(seeded.file);
				let stored = await (await storages.reader()).readText(seeded.file);
				for (let tries = 0; !stored.includes(`"id":"${appended}"`) && tries < 50; tries++) {
					await Bun.sleep(20);
					stored = await (await storages.reader()).readText(seeded.file);
				}
				const tail = stored.slice(seeded.stored.length);
				const shown = JSON.stringify({
					whole: counted.whole(),
					tailLines: tail.split("\n").filter(Boolean).length,
				});
				expect(counted.whole(), shown).toBe(0);
				expect(stored.startsWith(seeded.stored), shown).toBe(true);
				expect(tail.split("\n").filter(Boolean).length, shown).toBe(1);
				expect(tail.includes(`"id":"${appended}"`), shown).toBe(true);
			},
			180_000,
		);

		it.skipIf(!backend.url)(
			`on ${backend.name} storage: a to-do change before a new compaction gives a record read from the cut`,
			async () => {
				using dir = TempDir.createSync("@omp-old-record-compact-");
				await using cleanup = new AsyncDisposableStack();
				const storages = await backendStorages(backend, dir, cleanup);
				const seeded = await seedOlderRecord(storages, dir);
				const edited: TodoPhase[] = [
					{ name: "After", tasks: [{ content: "TASK-AFTER-EDIT", status: "in_progress" }] },
				];
				const manager = await SessionManager.open(seeded.file, seeded.sessionDir, await storages.reader(), {
					suppressBreadcrumb: true,
				});
				await manager.admitHistory();
				// The precondition: the old record is refused and the session read whole.
				expect(manager.isHistoryLoaded()).toBe(true);
				const release = manager.claimForWriting();
				try {
					// A change of the to-do list before the new cut, through the normal writer (an entry of a session
					// read from a record keeps its fields read-only, so the change is a new snapshot, as the to-do tool
					// records one).
					const changed = manager.appendCustomEntry("user_todo_edit", { phases: edited });
					await manager.flush();
					// The change is stored, read through a fresh store, before the compaction folds it.
					const storedBefore = await (await storages.reader()).readText(seeded.file);
					expect(storedBefore).toContain(`"id":"${changed}"`);
					expect(storedBefore).toContain("TASK-AFTER-EDIT");
					const kept = manager.appendMessage({
						role: "user",
						content: "kept by the new cut",
						timestamp: Date.now(),
					});
					manager.appendMessage(reply("after"));
					manager.appendCompaction("summary again", undefined, kept, 1000);
					await manager.flush();
				} finally {
					release();
					await manager.close();
				}
				const refusals = SessionManager.historyFallbacks[REFUSED] ?? 0;
				const next = await SessionManager.open(seeded.file, seeded.sessionDir, await storages.reader(), {
					suppressBreadcrumb: true,
				});
				cleanup.defer(() => next.close());
				await next.admitHistory();
				expect((SessionManager.historyFallbacks[REFUSED] ?? 0) - refusals).toBe(0);
				expect(edited).not.toEqual(PHASES);
				// The new record is admitted: the reopen holds only the cut, and the to-do list comes from the record.
				// Unit S 5.1: on SQL storage the reopen also holds the entries before the cut, read at the revision it
				// adopted, and the to-do list comes from the entries; it is the same list.
				expect(next.isHistoryLoaded()).toBe(backend.name !== "file");
				expect(next.readReducer(todoReducer, undefined).phases).toEqual(edited);
				expect(next.isHistoryLoaded()).toBe(backend.name !== "file");
			},
			180_000,
		);
	}
});
