/**
 * A session whose journal another writer keeps changing leaves it for a sibling (`contested`) and owes the journal it
 * left one reconcile read, which starts once the sibling's first body has landed. The read offers the journal's copy
 * of every entry both hold whose line differs from the one this session would write, and the reconcile skips the
 * entries this session changed in place and published to the sibling (`#forkProtectedIds`): the ids of the in-place
 * changes held at the fork, and of the changes each landed sibling body carried.
 *
 * An entry the session changes in place while the reconcile read runs (an elide pass over a note) is in neither set:
 * the sibling's first body was serialized before the change. The read then finds the entry's line in the journal left
 * different from the session's and offers the journal's older copy. The session's copy is the newer one
 * (`#localEntryChanges`): the reconcile keeps it, the sibling stores it, and the elided body does not come back from
 * the journal left. Another writer's rewrite of a different entry in the same window is still taken in. Each case
 * runs on file storage, and on SQL storage that claims sessions (SQLite always, PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database).
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000003c3";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
/** The note's body as the journal holds it, and what the session's own elide pass puts in its place. */
const NOTE = "SYNTHETIC_SECRET_NOTE_B6X2";
const ELIDED_NOTE = "SYNTHETIC_ELIDED_NOTE_J8F3";
/** A tool call's argument the other writer rewrites in the assistant reply, and the value it writes. */
const OLD_ARGUMENT = "SYNTHETIC_OLD_ARGUMENT_H5T1";
const NEW_ARGUMENT = "SYNTHETIC_NEW_ARGUMENT_Z9C4";

function line(record: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...record })}\n`;
}

/**
 * The session's journal: a header, a user turn, an assistant reply whose tool call carries {@link OLD_ARGUMENT}, the
 * tool's result, and a custom note the model is sent, whose body is {@link NOTE}.
 */
function journal(): string {
	return (
		line({ type: "session", version: 3, id: ID, cwd: "/project" }) +
		line({
			type: "message",
			id: "u1",
			parentId: null,
			message: { role: "user", content: "run the probe", timestamp: 1 },
		}) +
		line({
			type: "message",
			id: "a1",
			parentId: "u1",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { note: OLD_ARGUMENT } }],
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
				stopReason: "toolUse",
				timestamp: 2,
			},
		}) +
		line({
			type: "message",
			id: "r1",
			parentId: "a1",
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "probe",
				content: [{ type: "text", text: "probed" }],
				isError: false,
				timestamp: 3,
			},
		}) +
		line({
			type: "custom_message",
			id: "n1",
			parentId: "r1",
			customType: "probe_note",
			content: NOTE,
			display: true,
			attribution: "agent",
		})
	);
}

/** A root turn another writer appends, as an older build's turns are: each keeps this session's recovery failing. */
function racingTurn(index: number): string {
	return line({
		type: "message",
		id: `race${index}`,
		parentId: null,
		message: { role: "user", content: `racing turn ${index}`, timestamp: 1 },
	});
}

/** An agent session on `manager`, resumed with the messages the session holds, whose model answers each request. */
function liveSession(manager: SessionManager): AgentSession {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled anthropic model");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["ok"], stopReason: "stop" }) });
	return new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
			streamFn: mock.stream,
			convertToLlm,
		}),
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
			"todo.enabled": false,
		}),
		modelRegistry: new ModelRegistry(authStorage),
	});
}

/**
 * Run `before(n)` as the `n`th read of `file` through `storage.readChunks` starts, and `after(n)` once it has read
 * every chunk, before it returns: what each does, the read it runs in sees.
 */
function aroundReads(
	storage: SessionStorage,
	file: string,
	hooks: { before: (read: number) => Promise<void>; after: (read: number) => Promise<void> },
): void {
	const readChunks = storage.readChunks?.bind(storage);
	if (!readChunks) throw new Error("the storage has no chunked read");
	let reads = 0;
	storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
		if (filePath !== file) {
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
			return;
		}
		const read = ++reads;
		await hooks.before(read);
		yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		await hooks.after(read);
	};
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`an in-place edit made while the fork's reconcile read runs, on ${adapter} storage`, () => {
		it("keeps the session's own edit over the journal's older copy, and the sibling stores it", async () => {
			using dir = TempDir.createSync("@omp-fork-local-edit-");
			await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
			const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
			const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
			const file = db
				? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
				: dir.join("session.jsonl");
			await storage.writeText(file, journal());
			await storage.drain();
			const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
			const session = liveSession(manager);
			// The session and the manager close before the database the fixture disposes at the end of the case.
			try {
				if (db) await manager.claimOpenedSession();
				else manager.claimForWriting();
				const errors: string[] = [];
				manager.onPersistenceError(error => errors.push(String(error)));
				const told: string[] = [];
				manager.onForeignEntryPatches(entryIds => told.push(...entryIds));
				const read = async (at: string) => (db ? (await db.row(at))?.content : fs.readFileSync(at, "utf8")) ?? "";
				const append = async (record: string) => {
					const writer = other.openWriter(file);
					await writer.append(record);
					await writer.close();
					await other.drain();
				};

				// Racing turns move the session to a sibling. As the reconcile read of the journal it left starts, the
				// sibling's first body has landed: the other writer rewrites the assistant reply in the journal left,
				// and the session elides the note in place, a change no landed body carries.
				let editedAt: number | undefined;
				await append(racingTurn(0));
				aroundReads(storage, file, {
					before: async n => {
						if (editedAt !== undefined || manager.getSessionFile() === file) return;
						editedAt = n;
						await other.writeText(file, (await read(file)).replace(OLD_ARGUMENT, NEW_ARGUMENT));
						await other.drain();
						manager.updateEntryBody("n1", entry => {
							if (entry.type === "custom_message") entry.content = ELIDED_NOTE;
						});
					},
					after: async n => {
						if (manager.getSessionFile() === file) await append(racingTurn(n));
					},
				});
				if (db) await session.prompt("first");
				else await manager.rewriteEntries();
				// The edit is persisted as a caller of updateEntryBody persists one.
				await manager.rewriteEntries();
				await manager.flush();

				const note = manager.getEntry("n1");
				const sibling = manager.getSessionFile() ?? "";
				const stored = await read(sibling);
				const source = await read(file);
				// A fresh opener of the journal the session now writes.
				await other.refresh?.({ paths: [sibling] });
				const opener = await SessionManager.open(sibling, path.dirname(sibling), other, {
					suppressBreadcrumb: true,
				});
				const reopened = opener.getEntry("n1");
				await opener.close();

				expect({
					moved: sibling !== file,
					editedInReconcileRead: editedAt !== undefined,
					errors,
					note: note?.type === "custom_message" ? note.content : null,
					told: [told.includes("a1"), told.includes("n1")],
					stored: [stored.includes(ELIDED_NOTE), stored.includes(NOTE), stored.includes(NEW_ARGUMENT)],
					source: [source.includes(NOTE), source.includes(ELIDED_NOTE), source.includes(NEW_ARGUMENT)],
					reopened: reopened?.type === "custom_message" ? reopened.content : null,
				}).toEqual({
					moved: true,
					editedInReconcileRead: true,
					errors: [],
					note: ELIDED_NOTE,
					told: [true, false],
					stored: [true, false, true],
					source: [true, false, true],
					reopened: ELIDED_NOTE,
				});
			} finally {
				await session.dispose();
				await manager.close();
				await other.drain();
			}
		}, 60_000);
	});
}
