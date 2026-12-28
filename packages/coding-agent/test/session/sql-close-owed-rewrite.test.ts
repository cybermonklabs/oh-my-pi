/**
 * What a close writes on SQL storage. A close owing no rewrite writes no whole body, also after a seal; one owing only
 * what its load owes (a malformed record) writes nothing either, as a session that was only read must not change. A
 * close owing a rewrite the store refused writes the session whole, and when that write fails too the close rejects
 * with its failure, and so does a later flush of the sealed session, which nothing writes again.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SqlSessionStorage,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { readStoredSession } from "../helpers/sql-session-storage";

const SESSION_TABLE = "omp_session_files";
/** A statement of a full write that an append never runs: the full write replaces the session's parts. */
const FULL_WRITE_STATEMENT = /^DELETE FROM \S+_parts WHERE path = /;

let cleanup: AsyncDisposableStack;
let testDir: TempDir;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	testDir = cleanup.adopt(TempDir.createSync("@omp-sql-close-owed-rewrite-"), dir => dir.removeSync());
	useAgentDir(cleanup, testDir.join("agent"));
	const exclusive = process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive));
	delete process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => vi.restoreAllMocks());
});

afterEach(async () => {
	await cleanup.disposeAsync();
});

function assistantMessage(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "claude-3-7-sonnet",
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

/**
 * SQL storage on an in-memory SQLite database whose next full write fails, once `failNextFullWrite()` armed it, as one
 * whose connection dropped does, or with `message`; `wholeWrites()` counts the whole writes the store was asked for.
 */
async function sqliteStorage() {
	const client = new SQL("sqlite::memory:");
	cleanup.defer(() => client.end());
	let failNext: string | undefined;
	const failing = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (failNext !== undefined && FULL_WRITE_STATEMENT.test(query)) {
				const message = failNext;
				failNext = undefined;
				throw new Error(message);
			}
			return await executor.unsafe(query, values);
		},
	});
	const storage = await SqlSessionStorage.create({
		client: {
			options: client.options,
			unsafe: failing(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(failing(transaction))),
			end: () => client.end(),
		},
	});
	let wholeWrites = 0;
	for (const method of ["writeTextSync", "writeLinesSync", "writeTextAtomic", "writeLinesAtomic"] as const) {
		const original = storage[method].bind(storage) as (...args: unknown[]) => unknown;
		spyOn(storage, method).mockImplementation(((...args: unknown[]) => {
			wholeWrites++;
			return original(...args);
		}) as never);
	}
	return {
		client,
		storage,
		failNextFullWrite: (message = "connection to the database was lost") => {
			failNext = message;
		},
		wholeWrites: () => wholeWrites,
	};
}

it.each(["open", "sealed"] as const)("makes no whole write at a close of a %s session that owes none", async state => {
	const { client, storage, wholeWrites } = await sqliteStorage();
	const manager = SessionManager.create("/project", testDir.join("sessions"), storage);
	manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	manager.appendMessage(assistantMessage("answer"));
	await manager.flush();
	manager.appendMessage({ role: "user", content: "follow-up", timestamp: Date.now() });
	await manager.flush();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("expected a session file");
	expect(manager.captureState().owedNothing).toBe(true);

	const before = wholeWrites();
	if (state === "sealed") manager.seal();
	const transcript = JSON.parse(JSON.stringify([manager.getHeader(), ...manager.getEntries()]));
	await manager.close();
	expect(wholeWrites()).toBe(before);
	const stored = (await readStoredSession(client, SESSION_TABLE, sessionFile)) ?? "";
	expect(
		stored
			.split("\n")
			.filter(line => line.length > 0)
			.slice(1)
			.map(line => JSON.parse(line) as unknown),
	).toEqual(transcript);
});

/**
 * The stored text of a session of a question and its answer, as `load` has it: `clean`; `torn`, with a malformed
 * record between them, which drops the durable record; or `sanitizing`, its answer a Copilot reply with a native
 * replay payload, which a load strips and keeps the durable record.
 */
function storedTranscript(load: "clean" | "torn" | "sanitizing"): string {
	const timestamp = "2026-11-01T00:00:00.000Z";
	const answer =
		load === "sanitizing"
			? {
					...assistantMessage("answer"),
					provider: "github-copilot",
					providerPayload: { type: "openaiResponsesHistory", items: [] },
				}
			: assistantMessage("answer");
	return [
		JSON.stringify({ type: "session", version: 3, id: "loaded", timestamp, cwd: "/project" }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "question", timestamp: 1 },
		}),
		...(load === "torn" ? ["{ a torn record"] : []),
		JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp, message: answer }),
	]
		.map(line => `${line}\n`)
		.join("");
}

const LOADED_FILE = "2026-11-01T00-00-00-000Z_loaded.jsonl";

it("writes nothing at the close of a session that owes only what its load owes", async () => {
	const { client, storage, wholeWrites } = await sqliteStorage();
	const sessionFile = path.join(testDir.join("sessions"), LOADED_FILE);
	const content = storedTranscript("torn");
	await storage.writeText(sessionFile, content);
	const manager = await SessionManager.open(sessionFile, path.dirname(sessionFile), storage, {
		suppressBreadcrumb: true,
	});
	// The load owes the rewrite that drops the malformed record.
	expect(manager.captureState().owedNothing).toBe(false);

	const before = wholeWrites();
	await manager.close();
	expect(wholeWrites()).toBe(before);
	expect(await readStoredSession(client, SESSION_TABLE, sessionFile)).toBe(content);
});

// What decides is where the debt came from, not what it looks like: a change of the manager's after the load owes
// the rewrite the close writes, also when it owes one revision past the file as a load's debt does (a clean load), and
// also on top of a load's own debt (a sanitizing load, which keeps the durable record, so no entry is owed either).
it.each(["clean", "sanitizing"] as const)("writes at close the rewrite a change after a %s load owes", async load => {
	const { client, storage, failNextFullWrite, wholeWrites } = await sqliteStorage();
	const sessionFile = path.join(testDir.join("sessions"), LOADED_FILE);
	await storage.writeText(sessionFile, storedTranscript(load));
	const manager = await SessionManager.open(sessionFile, path.dirname(sessionFile), storage, {
		suppressBreadcrumb: true,
	});
	expect(manager.captureState().owedNothing).toBe(load === "clean");
	manager.updateEntryBody("m2", entry => {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.content = [{ type: "text", text: "answer, pruned" }];
		}
	});
	// The store refuses the rewrite of the in-place edit, which stays owed.
	failNextFullWrite();
	expect(
		await manager.rewriteEntries().then(
			() => undefined,
			(error: unknown) => error,
		),
	).toBeInstanceOf(Error);
	expect(manager.captureState().owedNothing).toBe(false);

	const before = wholeWrites();
	await manager.close();
	expect(wholeWrites()).toBe(before + 1);
	const stored = (await readStoredSession(client, SESSION_TABLE, sessionFile)) ?? "";
	expect(stored).toContain('"text":"answer, pruned"');
	expect(stored).not.toContain("openaiResponsesHistory");
});

it("rejects a close whose owed whole write fails, with that failure", async () => {
	const { client, storage, failNextFullWrite } = await sqliteStorage();
	const manager = SessionManager.create("/project", testDir.join("sessions"), storage);
	manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	const answerId = manager.appendMessage(assistantMessage("answer"));
	await manager.flush();
	manager.updateEntryBody(answerId, entry => {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.content = [{ type: "text", text: "answer, pruned" }];
		}
	});
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("expected a session file");
	// The store refuses the rewrite of the in-place edit, which stays owed.
	failNextFullWrite();
	expect(
		await manager.rewriteEntries().then(
			() => undefined,
			(error: unknown) => error,
		),
	).toBeInstanceOf(Error);
	expect(manager.captureState().owedNothing).toBe(false);

	// The close's own write of the edit fails otherwise than the refused rewrite did: close rejects with its failure.
	failNextFullWrite("database or disk is full");
	const closed = await manager.close().then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(closed).toBeInstanceOf(SessionPersistenceIndeterminateError);
	expect((closed as SessionPersistenceIndeterminateError).recoveryErrors.map(error => error.message)).toContain(
		"database or disk is full",
	);
	expect(await readStoredSession(client, SESSION_TABLE, sessionFile)).not.toContain('"text":"answer, pruned"');
});

it("rejects a flush of a sealed session once its close failed to write the edit it owed, and not before that close", async () => {
	const { client, storage, failNextFullWrite } = await sqliteStorage();
	const manager = SessionManager.create("/project", testDir.join("sessions"), storage);
	manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	const answerId = manager.appendMessage(assistantMessage("answer"));
	await manager.flush();
	manager.updateEntryBody(answerId, entry => {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.content = [{ type: "text", text: "answer, pruned" }];
		}
	});
	const outcome = (call: Promise<unknown>) =>
		call.then(
			() => "resolved",
			() => "rejected",
		);
	const sync = () => {
		try {
			manager.flushSync();
			return "returned";
		} catch {
			return "threw";
		}
	};
	failNextFullWrite();
	const refused = await outcome(manager.rewriteEntries());
	manager.seal();
	// The close still writes the edit, so the sealed session's flush reports nothing yet.
	const sealed = { flush: await outcome(manager.flush()), sync: sync() };
	failNextFullWrite();
	const closed = await outcome(manager.close());
	const ended = { flush: await outcome(manager.flush()), sync: sync() };
	const stored = await readStoredSession(client, SESSION_TABLE, manager.getSessionFile() ?? "");
	expect({ refused, sealed, closed, ended, edited: stored?.includes("answer, pruned") }).toEqual({
		refused: "rejected",
		sealed: { flush: "resolved", sync: "returned" },
		closed: "rejected",
		ended: { flush: "rejected", sync: "threw" },
		edited: false,
	});
});
