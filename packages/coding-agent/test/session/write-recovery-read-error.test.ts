/**
 * A write the store refused because another writer changed the session's journal (an older omp, an external tool)
 * is recovered by reading the journal back, taking in the other writer's records and publishing again. Here the
 * other writer pruned a tool result this session holds. A read of the journal that fails (an I/O error, a dropped
 * database connection) says nothing about whose journal it is, so the recovery reads it again, within the bound it
 * has for a read another writer cut off; when every read fails, the session stays on its journal: the refused write
 * is reported, nothing is published or moved, and the next write recovers. It never moves to a sibling journal built
 * from its own entries, where the pruned tool result would come back in the next request: the request a live agent
 * session sends at its model (captured at the mock model's stream), or one built from the session. Each case runs on file
 * storage, or on SQL storage that claims sessions (SQLite always, PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database).
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionReadConflictError,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { applyToolResultPrunes } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000000e1";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
/** The tool result's body, which the other writer prunes. */
const REVOKED = "SYNTHETIC_REVOKED_TOOL_BODY_Q4ZP";
/** What the other writer's prune puts in its place. */
const NOTICE = "[Tool result pruned by another writer]";
/** A line cut off mid-record: the next append replaces the whole file synchronously. */
const TORN_LINE = '{"type":"message"\n';
const READ_ERROR = "EIO: i/o error, read";
/** Reads one recovery makes before it gives up on a journal it cannot read (`MAX_WRITE_CONFLICT_RECOVERIES`). */
const MAX_READS_PER_RECOVERY = 3;
/** The session another process puts over the journal. */
const OTHER_ID = "01a1f100-0000-7000-8000-0000000000e2";
/** What another process writes over a record this session holds. */
const EDITED = "REVISED BY ANOTHER WRITER";
/** The sessions of the cases whose journal another process replaces or rewrites, each its own. */
const SAME_SIZE_ID = "01a1f100-0000-7000-8000-0000000000e3";
const CONTESTED_ID = "01a1f100-0000-7000-8000-0000000000e4";
const SYNC_WINDOW_ID = "01a1f100-0000-7000-8000-0000000000e5";
const SAME_SIZE_ATOMIC_ID = "01a1f100-0000-7000-8000-0000000000e6";
const CLONE_ID = "01a1f100-0000-7000-8000-0000000000e7";
const MOVED_ID = "01a1f100-0000-7000-8000-0000000000e8";
const REDACTION_ID = "01a1f100-0000-7000-8000-0000000000e9";
const PRUNE_ORDER_ID = "01a1f100-0000-7000-8000-0000000000ea";
const RESTLESS_ID = "01a1f100-0000-7000-8000-0000000000eb";
const RECONCILE_REDACT_ID = "01a1f100-0000-7000-8000-0000000000f5";
const RECONCILE_REDACT_SYNC_ID = "01a1f100-0000-7000-8000-0000000000f6";
const RECONCILE_EIO_ID = "01a1f100-0000-7000-8000-0000000000f7";
const RECONCILE_REPAIR_ID = "01a1f100-0000-7000-8000-0000000000f8";
const RECONCILE_CLONE_ID = "01a1f100-0000-7000-8000-0000000000f9";
const FORK_RESET_ID = "01a1f100-0000-7000-8000-0000000000fa";
const ID_REUSE_ID = "01a1f100-0000-7000-8000-0000000000fb";
const RESET_MID_READ_ID = "01a1f100-0000-7000-8000-0000000000fc";
const FORK_REKEY_ID = "01a1f100-0000-7000-8000-0000000000fd";
const OPEN_OTHER_ID = "01a1f100-0000-7000-8000-0000000000fe";
const ID_REUSE_LOAD_ID = "01a1f100-0000-7000-8000-0000000000ff";
const REPAIR_RESET_ID = "01a1f101-0000-7000-8000-000000000001";
const MARK_A_ID = "01a1f101-0000-7000-8000-000000000002";
const MARK_B_ID = "01a1f101-0000-7000-8000-000000000003";
/** What this session changes in place in one journal and never publishes, before it loads another. */
const MARKED_LOCALLY = "[changed before the load]";
const IN_MEMORY_ID = "01a1f100-0000-7000-8000-0000000000ec";
const MOVE_CHECK_ID = "01a1f100-0000-7000-8000-0000000000ed";
const MOVE_CHECK_SYNC_ID = "01a1f100-0000-7000-8000-0000000000ee";
const LATE_REDACTION_ID = "01a1f100-0000-7000-8000-0000000000ef";
const TWO_EDITS_ID = "01a1f100-0000-7000-8000-0000000000f1";
const RECREATED_ID = "01a1f100-0000-7000-8000-0000000000f2";
const CLONE_SEQ_ID = "01a1f100-0000-7000-8000-0000000000f3";
const GONE_ID = "01a1f100-0000-7000-8000-0000000000f4";
/** What this session patches the tool result to before it hands the journal to a clone. */
const PATCHED_BODY = "[patched before the handover]";
/** Two rewrites of the first user turn ("run the probe"), each as long as it. */
const SAME_LENGTH_A = "run the AAAAA";
const SAME_LENGTH_B = "run the BBBBB";
/** What this session redacts in place without publishing it. */
const REDACTED = "[redacted by this session]";
/** What another process writes over the tool result before it prunes it. */
const REWRITTEN_BODY = "SYNTHETIC_REWRITTEN_TOOL_BODY_M2QX";
/** Another process's rewrite of the first user turn, as long as the text it replaces. */
const EDITED_SAME_LENGTH = "run the EDIT!";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Session `id`: a user turn, a tool call, and the tool's result, whose body is {@link REVOKED}. */
function transcript(id: string, cwd: string): string {
	return `${[
		{ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: TIMESTAMP,
			message: { role: "user", content: "run the probe", timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: TIMESTAMP,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: {} }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage,
				stopReason: "toolUse",
				timestamp: 2,
			},
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			timestamp: TIMESTAMP,
			message: {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "probe",
				content: [{ type: "text", text: REVOKED }],
				isError: false,
				timestamp: 3,
			},
		},
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/** The other writer's record that prunes the tool result, parented at `parentId`. */
function pruneLine(parentId: string): string {
	return `${JSON.stringify({
		type: "custom",
		customType: "tool_result_prune",
		id: "prune1",
		parentId,
		timestamp: TIMESTAMP,
		data: { results: [{ entryId: "r1", notice: NOTICE, prunedAt: 9 }] },
	})}\n`;
}

/** A turn another writer appends, a root of the tree as an older build's turns are. */
function racingTurn(index: number): string {
	return `${JSON.stringify({ type: "message", id: `race${index}`, parentId: null, timestamp: TIMESTAMP, message: { role: "user", content: `racing turn ${index}`, timestamp: 1 } })}\n`;
}

function userTurn(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

/** The messages the next request built from the session sends, as the provider gets them. */
function nextRequest(manager: SessionManager): string {
	return JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
}

/**
 * An agent session on `manager`, resumed with the messages the session holds, whose model answers each request
 * with a short reply; `lastRequest()` is the newest request's messages as the model's stream got them.
 */
function liveSession(manager: SessionManager): { session: AgentSession; lastRequest: () => string } {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled anthropic model");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["ok"], stopReason: "stop" }) });
	const session = new AgentSession({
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
	cleanups.push(() => session.dispose());
	return { session, lastRequest: () => JSON.stringify(mock.calls.at(-1)?.context.messages ?? []) };
}

/** A reader's view of a stored journal: the session it names, the tool result's body after its prunes, and its turns. */
function journal(content: string): { sessionId: string | undefined; toolBody: string; turns: string[] } {
	const entries = parseSessionContent(content).entries;
	applyToolResultPrunes(entries);
	const result = entries.find((entry): entry is SessionEntry => entry.type === "message" && entry.id === "r1");
	const turns = entries.flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const content = entry.message.content;
		if (typeof content === "string") return [content];
		return [content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("")];
	});
	return {
		sessionId: entries.find(entry => entry.type === "session")?.id,
		toolBody: result?.type === "message" ? JSON.stringify(result.message) : "",
		turns,
	};
}

/**
 * Fail reads of `file` through `storage.readChunks`, the chunk stream an asynchronous recovery reads: `failure(n)`
 * gives the error the `n`th read from now on throws, or none. A read another writer cut off
 * ({@link SessionReadConflictError}) fails after its first bytes, as SQL storage's chunked read does; another error
 * fails before any, as a read whose open or first query fails does, unless `midRead`.
 */
function failReads(
	storage: SessionStorage,
	file: string,
	failure: (read: number) => Error | undefined,
	options: { midRead?: boolean; afterRead?: (read: number) => Promise<void> } = {},
): { reads: () => number } {
	const readChunks = storage.readChunks?.bind(storage);
	if (!readChunks) throw new Error("the storage has no chunked read");
	let reads = 0;
	storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
		if (filePath !== file) {
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
			return;
		}
		const read = ++reads;
		const error = failure(read);
		if (error && !(error instanceof SessionReadConflictError) && !options.midRead) throw error;
		for await (const chunk of Reflect.apply(readChunks, storage, [filePath, ...rest])) {
			yield chunk;
			if (error && chunk instanceof Uint8Array) throw error;
		}
		await options.afterRead?.(read);
	};
	return { reads: () => reads };
}

function ioError(): Error {
	return Object.assign(new Error(READ_ERROR), { code: "EIO" });
}

/**
 * What a case sets up and must undo after it, also when it fails: its spies, its agent sessions, and its managers,
 * whose claim on the session's id would otherwise make the next case's session another process's.
 */
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** `manager`, closed after the case if the case does not close it. */
function closedAfter(manager: SessionManager): SessionManager {
	cleanups.push(() => manager.close().catch(() => undefined));
	return manager;
}

/**
 * Fail opens of `file` for reading, the synchronous recovery's read of the file's windows: `failure(n)` tells
 * whether the `n`th such open from now on fails; `afterRead(n)` runs once the `n`th such read closes the file. The
 * session's claim reads the file's header the same way, so the session is claimed before this is armed.
 */
function failSyncReads(
	file: string,
	failure: (open: number) => boolean,
	afterRead?: (open: number) => void,
): { opens: () => number } {
	const openSync = fs.openSync;
	const closeSync = fs.closeSync;
	const reading = new Map<number, number>();
	let opens = 0;
	const opened = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
		if (String(target) !== file || rest[0] !== "r") return Reflect.apply(openSync, fs, [target, ...rest]);
		const open = ++opens;
		if (failure(open)) throw ioError();
		const fd: number = Reflect.apply(openSync, fs, [target, ...rest]);
		reading.set(fd, open);
		return fd;
	}) as typeof fs.openSync);
	const closed = spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
		Reflect.apply(closeSync, fs, [fd]);
		const open = reading.get(fd);
		if (open === undefined) return;
		reading.delete(fd);
		afterRead?.(open);
	}) as typeof fs.closeSync);
	cleanups.push(() => {
		opened.mockRestore();
		closed.mockRestore();
	});
	return { opens: () => opens };
}

/** The other writer's process script: a build without the ownership lease (see `write-recovery-foreign-writer.ts`). */
const FOREIGN_WRITER = path.join(import.meta.dir, "write-recovery-foreign-writer.ts");

/** Run the other writer, in its own process, and give back the journal's size after it. */
async function foreignWrite(work: Record<string, unknown>): Promise<number> {
	const child = Bun.spawn([process.execPath, FOREIGN_WRITER, JSON.stringify(work)], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`the other writer failed (${code}): ${err}`);
	return (JSON.parse(out) as { bytes: number }).bytes;
}

/** {@link foreignWrite} for a hook a synchronous rewrite calls, which cannot wait: the other writer runs to its end. */
function foreignWriteSync(work: Record<string, unknown>): void {
	const child = Bun.spawnSync([process.execPath, FOREIGN_WRITER, JSON.stringify(work)]);
	if (child.exitCode !== 0) throw new Error(`the other writer failed (${child.exitCode}): ${child.stderr.toString()}`);
}

/** The session `id`'s own journal as another writer rewrote it: its user turn holds `body`, padded to `bytes` bytes. */
function rewrittenOfSize(id: string, cwd: string, body: string, bytes: number): string {
	return transcriptOfSize(id, cwd, body, bytes);
}

/** A transcript of session `id` holding one user turn, padded with `pad` characters to exactly `bytes` bytes. */
function transcriptOfSize(id: string, cwd: string, body: string, bytes: number): string {
	const line = (content: string) =>
		`${JSON.stringify({ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd })}\n${JSON.stringify({ type: "message", id: "x1", parentId: null, timestamp: TIMESTAMP, message: { role: "user", content, timestamp: 1 } })}\n`;
	const padding = bytes - Buffer.byteLength(line(body), "utf8");
	if (padding < 0) throw new Error(`a transcript of ${bytes} bytes is shorter than its own records`);
	return line(body + "p".repeat(padding));
}

/** Each record of a journal's text as its id and, for a message, its text. */
function records(content: string): Array<[string, unknown]> {
	return content
		.split("\n")
		.filter(line => line.trim().length > 0)
		.flatMap(line => {
			// A line another writer broke off is no record; the journal holds one until the next whole rewrite.
			try {
				return [JSON.parse(line) as { id?: string; type?: string; message?: { content?: unknown } }];
			} catch {
				return [];
			}
		})
		.filter(record => record.type === "message")
		.map(record => [String(record.id), record.message?.content]);
}

interface Observed {
	notices: SessionPersistenceNotice[];
	errors: string[];
}

function observe(manager: SessionManager): Observed {
	const observed: Observed = { notices: [], errors: [] };
	manager.onPersistenceNotice(notice => observed.notices.push(notice));
	manager.onPersistenceError(error => observed.errors.push(String(error)));
	return observed;
}

/** What a settled promise did: `"resolved"`, or the name of the error it rejected with and its message. */
async function outcomeOf(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

const REFUSED = expect.stringMatching(/^SessionWriteConflictError: /);

describe("recovery of a refused write whose read of the journal fails, on file storage", () => {
	/** A session file this session opened; the other writer then pruned its tool result. */
	async function prunedSession(
		dir: TempDir,
		options: { tornTail?: boolean; id?: string; claim?: boolean } = {},
	): Promise<{
		file: string;
		storage: FileSessionStorage;
		ours: SessionManager;
		expected: number;
		written: string;
	}> {
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(options.id ?? ID, dir.path()) + (options.tornTail ? TORN_LINE : ""));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		// A case that hands the journal to a clone takes no writer slot here: the clone is its writer.
		if (options.claim !== false) ours.claimForWriting();
		// The size this session expects its journal to hold: what it read when it opened it.
		const expected = fs.statSync(file).size;
		// The other writer appends after the journal's last line, as a writer without the lease does.
		fs.appendFileSync(file, pruneLine("r1"));
		return { file, storage, ours, expected, written: fs.readFileSync(file, "utf8") };
	}

	it("reads the journal again after a read error in an atomic rewrite's recovery: the next request carries the prune", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, storage, ours } = await prunedSession(dir);
		const observed = observe(ours);
		const { session, lastRequest } = liveSession(ours);
		const { reads } = failReads(storage, file, read => (read === 1 ? ioError() : undefined), { midRead: true });

		const rewrite = await outcomeOf(ours.rewriteEntries());
		await session.prompt("next");
		await ours.flush();

		const request = lastRequest();
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			rewrite,
			reads: reads(),
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			...observed,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			stored: { ...stored, toolBody: stored.toolBody.includes(REVOKED) },
		}).toEqual({
			rewrite: "resolved",
			reads: 2,
			sessionId: ID,
			sessionFile: file,
			notices: [],
			errors: [],
			revokedInRequest: false,
			noticeInRequest: true,
			stored: { sessionId: ID, toolBody: false, turns: ["run the probe", "next"] },
		});
		await session.dispose();
		await ours.close();
	});

	it("reads the journal again after a read error in a synchronous rewrite's recovery: the next request carries the prune", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, ours } = await prunedSession(dir, { tornTail: true });
		const observed = observe(ours);
		const { session, lastRequest } = liveSession(ours);
		// The first prompt's turn is the refused write; the request it makes may go out before its recovery.
		failSyncReads(file, open => open === 1);
		await session.prompt("first");
		await ours.flush();
		await session.prompt("second");
		await ours.flush();

		const request = lastRequest();
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			...observed,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			stored: { ...stored, toolBody: stored.toolBody.includes(REVOKED) },
		}).toEqual({
			sessionId: ID,
			sessionFile: file,
			notices: [],
			errors: [],
			revokedInRequest: false,
			noticeInRequest: true,
			stored: { sessionId: ID, toolBody: false, turns: ["run the probe", "first", "second"] },
		});
		await session.dispose();
		await ours.close();
	});

	it("keeps the session on its journal when every read of an atomic rewrite's recovery fails, and the next write recovers", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, storage, ours, written } = await prunedSession(dir);
		const observed = observe(ours);
		// Three reads fail, the bound of one recovery; a fourth would succeed.
		const { reads } = failReads(storage, file, read => (read <= 3 ? ioError() : undefined));

		const rewrite = await outcomeOf(ours.rewriteEntries());
		const held = {
			rewrite,
			reads: reads(),
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			notices: [...observed.notices],
			unchanged: fs.readFileSync(file, "utf8") === written,
		};
		ours.appendMessage(userTurn("mine after the failure"));
		const flushed = await outcomeOf(ours.flush());

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			held,
			flushed,
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			notices: observed.notices,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			stored: { ...stored, toolBody: stored.toolBody.includes(REVOKED) },
		}).toEqual({
			held: { rewrite: REFUSED, reads: 3, sessionId: ID, sessionFile: file, notices: [], unchanged: true },
			flushed: "resolved",
			sessionId: ID,
			sessionFile: file,
			notices: [],
			revokedInRequest: false,
			noticeInRequest: true,
			stored: { sessionId: ID, toolBody: false, turns: ["run the probe", "mine after the failure"] },
		});
		await ours.close();
	});

	it("keeps the session on its journal when every read of a synchronous rewrite's recovery fails, and the next write recovers", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, ours, written } = await prunedSession(dir, { tornTail: true });
		const observed = observe(ours);
		// Three reads fail, the bound of one recovery; a fourth would succeed.
		const { opens } = failSyncReads(file, open => open <= 3);

		ours.appendMessage(userTurn("mine during the failure"));
		const refused = await outcomeOf(ours.flush());
		const held = {
			refused,
			opens: opens(),
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			notices: [...observed.notices],
			errors: [...observed.errors],
			unchanged: fs.readFileSync(file, "utf8") === written,
		};
		ours.appendMessage(userTurn("mine after the failure"));
		const flushed = await outcomeOf(ours.flush());

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			held,
			flushed,
			sessionId: ours.getSessionId(),
			sessionFile: ours.getSessionFile(),
			notices: observed.notices,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			stored: { ...stored, toolBody: stored.toolBody.includes(REVOKED) },
		}).toEqual({
			held: {
				refused: REFUSED,
				opens: 3,
				sessionId: ID,
				sessionFile: file,
				notices: [],
				errors: [REFUSED],
				unchanged: true,
			},
			flushed: "resolved",
			sessionId: ID,
			sessionFile: file,
			notices: [],
			revokedInRequest: false,
			noticeInRequest: true,
			stored: {
				sessionId: ID,
				toolBody: false,
				turns: ["run the probe", "mine during the failure", "mine after the failure"],
			},
		});
		await ours.close();
	});

	it("takes in the journal before it moves off as contested: the next request carries the prune the other writer appended last", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		const observed = observe(ours);
		const { session, lastRequest } = liveSession(ours);
		fs.appendFileSync(file, racingTurn(0));
		// The other writer appends again after each of the first three reads, so each publish, stated against the size
		// that read found, is refused, and the fourth recovery is past the bound. Its last append prunes the tool result.
		let left = "";
		const { reads } = failReads(storage, file, () => undefined, {
			afterRead: async read => {
				if (read > 3) return;
				fs.appendFileSync(file, read < 3 ? racingTurn(read) : pruneLine("r1"));
				left = fs.readFileSync(file, "utf8");
			},
		});

		const rewrite = await outcomeOf(ours.rewriteEntries());
		await session.prompt("next");
		await ours.flush();

		const sibling = ours.getSessionFile() ?? "";
		const request = lastRequest();
		const moved = journal(fs.readFileSync(sibling, "utf8"));
		expect({
			rewrite,
			reads: reads(),
			...observed,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			moved: { ...moved, toolBody: moved.toolBody.includes(REVOKED) },
			untouched: fs.readFileSync(file, "utf8") === left,
		}).toEqual({
			rewrite: "resolved",
			reads: 5,
			notices: [{ reason: "contested", from: file, to: sibling }],
			errors: [],
			revokedInRequest: false,
			noticeInRequest: true,
			moved: {
				sessionId: ours.getSessionId(),
				toolBody: false,
				turns: ["run the probe", "racing turn 0", "racing turn 1", "racing turn 2", "next"],
			},
			untouched: true,
		});
		await session.dispose();
		await ours.close();
	});

	it.each([
		{ write: "a synchronous rewrite", atomic: false },
		{ write: "an atomic rewrite", atomic: true },
	])(
		"reads the journal before $write when a recovery could not read it: another session of the same size survives",
		async ({ atomic }) => {
			using dir = TempDir.createSync("@omp-recovery-read-error-");
			// Its own session: a case that moves off keeps this process's writer slot for the id it left until it closes.
			const { file, storage, ours, expected } = await prunedSession(dir, {
				id: atomic ? SAME_SIZE_ATOMIC_ID : SAME_SIZE_ID,
			});
			const observed = observe(ours);
			const failing = { reads: true };
			const { reads } = failReads(storage, file, () => (failing.reads ? ioError() : undefined));

			const refused = await outcomeOf(ours.rewriteEntries());
			const held = { refused, bounded: reads() >= MAX_READS_PER_RECOVERY, sessionFile: ours.getSessionFile() };
			// Another process puts another session, of exactly the size this one still expects, in its journal: the
			// store's size check alone would pass this session's next write over it.
			failing.reads = false;
			const replacement = transcriptOfSize(OTHER_ID, dir.path(), "another session's turn", expected);
			await foreignWrite({ op: "replace", file, text: replacement });

			ours.appendMessage(userTurn("mine after the replacement"));
			const flushed = await outcomeOf(atomic ? ours.rewriteEntries() : ours.flush());
			await ours.flush();

			const sibling = ours.getSessionFile() ?? "";
			expect({
				held,
				flushed,
				movedOff: sibling !== file,
				notices: observed.notices.map(notice => notice.reason),
				replacementKept: fs.readFileSync(file, "utf8") === replacement,
				siblingTurns: journal(fs.readFileSync(sibling, "utf8")).turns,
			}).toEqual({
				held: { refused: REFUSED, bounded: true, sessionFile: file },
				flushed: "resolved",
				movedOff: true,
				notices: ["replaced"],
				replacementKept: true,
				siblingTurns: ["run the probe", "mine after the replacement"],
			});
			await ours.close();
		},
	);

	it.each([
		{ window: "before the last read of the take-in", edit: true, at: 3, sameLength: false },
		{ window: "after the last read of the take-in, before the move", edit: false, at: 4, sameLength: false },
		{
			window: "after the last read of the take-in, of a record it rewrote to the same length",
			edit: false,
			at: 4,
			sameLength: true,
		},
	])(
		"keeps every record of the journal in the sibling it moves to as contested, with another writer's change $window",
		async ({ edit, at, sameLength }) => {
			using dir = TempDir.createSync("@omp-recovery-read-error-");
			const file = path.join(dir.path(), "session.jsonl");
			fs.writeFileSync(file, transcript(CONTESTED_ID, dir.path()));
			const storage = new FileSessionStorage();
			const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
			ours.claimForWriting();
			const observed = observe(ours);
			await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
			// Another process appends after each of the first three reads, so each publish is refused and the fourth
			// recovery is past the bound; its own change lands in the window the case names.
			failReads(storage, file, () => undefined, {
				afterRead: async read => {
					// Reads 1 to 3 belong to the three recoveries whose publish the other writer's change refuses.
					if (read < 3 || (read === 3 && !edit))
						await foreignWrite({ op: "append", file, line: racingTurn(read).trimEnd() });
					else if (read === 3) await foreignWrite({ op: "edit", file, entryId: "u1", content: EDITED });
					else if (read === at)
						await (sameLength
							? foreignWrite({ op: "edit", file, entryId: "u1", content: EDITED_SAME_LENGTH })
							: foreignWrite({ op: "append", file, line: racingTurn(9).trimEnd() }));
				},
			});

			await ours.rewriteEntries();
			ours.appendMessage(userTurn("mine after the race"));
			await ours.flush();

			const sibling = ours.getSessionFile() ?? "";
			const left = records(fs.readFileSync(file, "utf8"));
			const moved = records(fs.readFileSync(sibling, "utf8")).filter(([id]) => id !== "mine");
			expect({
				notices: observed.notices.map(notice => notice.reason),
				movedOff: sibling !== file,
				left,
				kept: moved.filter(([id]) => left.some(record => record[0] === id)),
			}).toEqual({
				notices: ["contested"],
				movedOff: true,
				left,
				kept: left,
			});
			await ours.close();
		},
	);

	it("hands an unread journal to a clone, which reads it before it writes: another session of the same size survives", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, storage, ours, expected } = await prunedSession(dir, { id: CLONE_ID });
		const observed = observe(ours);
		const failing = { reads: true };
		failReads(storage, file, () => (failing.reads ? ioError() : undefined));

		const refused = await outcomeOf(ours.rewriteEntries());
		// Another process rewrites this session's own journal, to exactly the size this manager still expects.
		failing.reads = false;
		const replacement = rewrittenOfSize(CLONE_ID, dir.path(), REWRITTEN_BODY, expected);
		await foreignWrite({ op: "replace", file, text: replacement });

		// The manager hands the journal to a clone, as a session transition does; the clone rewrites it whole next.
		const clone = closedAfter(ours.cloneCurrentSession());
		const cloneNotices = observe(clone);
		clone.appendMessage(userTurn("the clone's turn"));
		const flushed = await outcomeOf(clone.rewriteEntries());
		await clone.flush();

		// The clone reads the journal it was handed before it writes it, so the rewrite is in what it publishes.
		const stored = journal(fs.readFileSync(clone.getSessionFile() ?? "", "utf8"));
		expect({
			refused,
			flushed,
			sessionFile: clone.getSessionFile(),
			notices: [...observed.notices, ...cloneNotices.notices].map(notice => notice.reason),
			rewriteKept: stored.turns.some(turn => turn.startsWith(REWRITTEN_BODY)),
			cloneTurn: stored.turns.includes("the clone's turn"),
		}).toEqual({
			refused: REFUSED,
			flushed: "resolved",
			sessionFile: file,
			notices: [],
			rewriteKept: true,
			cloneTurn: true,
		});
		await clone.close();
		await ours.close();
	});

	it("reads the journal a /move carries to its new path: another writer's rewrite of a record survives the move", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, storage, ours, expected } = await prunedSession(dir, { id: MOVED_ID });
		observe(ours);
		const failing = { reads: true };
		failReads(storage, file, () => (failing.reads ? ioError() : undefined));

		const refused = await outcomeOf(ours.rewriteEntries());
		// Another process rewrites this session's journal, to exactly the size this manager still expects.
		failing.reads = false;
		await foreignWrite({
			op: "replace",
			file,
			text: rewrittenOfSize(MOVED_ID, dir.path(), REWRITTEN_BODY, expected),
		});

		const moved = path.join(dir.path(), "moved");
		fs.mkdirSync(moved, { recursive: true });
		await ours.moveTo(moved, path.join(moved, "sessions"));
		await ours.flush();

		const after = ours.getSessionFile() ?? "";
		const stored = journal(fs.readFileSync(after, "utf8"));
		expect({
			refused,
			movedTo: after !== file,
			rewriteKept: stored.turns.some(turn => turn.startsWith(REWRITTEN_BODY)),
		}).toEqual({ refused: REFUSED, movedTo: true, rewriteKept: true });
		await ours.close();
	});

	it("keeps a redaction this session has not published when a recovery takes in another writer's records", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(REDACTION_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		const observed = observe(ours);
		// This session redacts the tool result and has not published it; another process appends an unrelated turn.
		await ours.patchEntries([{ entryId: "r1", message: { content: [{ type: "text", text: REDACTED }] } }]);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });

		await ours.rewriteEntries();
		await ours.flush();

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			sessionFile: ours.getSessionFile(),
			notices: observed.notices.map(notice => notice.reason),
			revokedInRequest: request.includes(REVOKED),
			redactedInRequest: request.includes(REDACTED),
			storedRevoked: stored.toolBody.includes(REVOKED),
			storedRedacted: stored.toolBody.includes(REDACTED),
			turns: stored.turns,
		}).toEqual({
			sessionFile: file,
			notices: [],
			revokedInRequest: false,
			redactedInRequest: true,
			storedRevoked: false,
			storedRedacted: true,
			turns: ["run the probe", "racing turn 0"],
		});
		await ours.close();
	});

	it("keeps a body this session changed in memory and has not published when a recovery takes in another writer's records", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(IN_MEMORY_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		const observed = observe(ours);
		// This session blanks the tool result in memory, as a prune pass does, and has not published it; another
		// process appends an unrelated turn, which the next write recovers from.
		ours.updateEntryBody("r1", entry => {
			if (entry.type === "message" && entry.message.role === "toolResult")
				entry.message.content = [{ type: "text", text: REDACTED }];
		});
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });

		await ours.rewriteEntries();
		await ours.flush();

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			sessionFile: ours.getSessionFile(),
			notices: observed.notices.map(notice => notice.reason),
			revokedInRequest: request.includes(REVOKED),
			redactedInRequest: request.includes(REDACTED),
			storedRevoked: stored.toolBody.includes(REVOKED),
			storedRedacted: stored.toolBody.includes(REDACTED),
			turns: stored.turns,
		}).toEqual({
			sessionFile: file,
			notices: [],
			revokedInRequest: false,
			redactedInRequest: true,
			storedRevoked: false,
			storedRedacted: true,
			turns: ["run the probe", "racing turn 0"],
		});
		await ours.close();
	});

	it("keeps a prune another writer committed after the body it rewrote: the prune wins over the body taken in", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(PRUNE_ORDER_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		const observed = observe(ours);
		// Another process rewrites the tool result's body and then prunes it: the prune is the newer record.
		await foreignWrite({ op: "edit", file, entryId: "r1", content: REWRITTEN_BODY });
		await foreignWrite({ op: "append", file, line: pruneLine("r1").trimEnd() });

		await ours.rewriteEntries();
		await ours.flush();

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			sessionFile: ours.getSessionFile(),
			notices: observed.notices.map(notice => notice.reason),
			rewrittenInRequest: request.includes(REWRITTEN_BODY),
			noticeInRequest: request.includes(NOTICE),
			storedRewritten: stored.toolBody.includes(REWRITTEN_BODY),
		}).toEqual({
			sessionFile: file,
			notices: [],
			rewrittenInRequest: false,
			noticeInRequest: true,
			storedRewritten: false,
		});
		await ours.close();
	});

	it.each([
		{ path: "an atomic rewrite", atomic: true },
		{ path: "a synchronous rewrite", atomic: false },
	])(
		"keeps a redaction this session published only to the sibling when the reconcile reads the source, after $path",
		async ({ atomic }) => {
			using dir = TempDir.createSync("@omp-recovery-read-error-");
			const file = path.join(dir.path(), "session.jsonl");
			fs.writeFileSync(
				file,
				transcript(atomic ? RECONCILE_REDACT_ID : RECONCILE_REDACT_SYNC_ID, dir.path()) + (atomic ? "" : TORN_LINE),
			);
			const storage = new FileSessionStorage();
			const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
			ours.claimForWriting();
			observe(ours);
			// This session redacts the tool result in place and has not published it; the source journal never gets it.
			ours.updateEntryBody("r1", entry => {
				if (entry.type === "message" && entry.message.role === "toolResult")
					entry.message.content = [{ type: "text", text: REDACTED }];
			});
			await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
			// The other writer commits a turn after each read while the bytes keep changing, forcing refused publishes
			// up to the move; the reconcile reads the source once the sibling's first body has landed.
			let racing = 0;
			const writing = { on: true };
			if (atomic) {
				failReads(storage, file, () => undefined, {
					afterRead: async () => {
						if (writing.on && racing < 3)
							await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
					},
				});
				await outcomeOf(ours.rewriteEntries());
			} else {
				failSyncReads(
					file,
					() => false,
					() => {
						if (writing.on && racing < 3)
							foreignWriteSync({ op: "append", file, line: racingTurn(++racing).trimEnd() });
					},
				);
				ours.appendMessage(userTurn("mine after the race"));
				await outcomeOf(ours.flush());
			}
			writing.on = false;
			await ours.flush();

			const sibling = ours.getSessionFile() ?? "";
			const request = nextRequest(ours);
			const stored = journal(fs.readFileSync(sibling, "utf8"));
			expect({
				movedOff: sibling !== file,
				revokedInRequest: request.includes(REVOKED),
				redactedInRequest: request.includes(REDACTED),
				storedRevoked: stored.toolBody.includes(REVOKED),
				storedRedacted: stored.toolBody.includes(REDACTED),
				raceKept: [...Array(racing).keys()].every(index => stored.turns.includes(`racing turn ${index}`)),
			}).toEqual({
				movedOff: true,
				revokedInRequest: false,
				redactedInRequest: true,
				storedRevoked: false,
				storedRedacted: true,
				raceKept: true,
			});
			await ours.close();
		},
	);

	it("hands the fork's skip set to a clone, which keeps the redaction the source never got", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(RECONCILE_CLONE_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		// This session redacts the tool result in place; the sibling's first body carries the redaction, which clears
		// its local-change mark, and the journal this session leaves keeps the revoked body.
		ours.updateEntryBody("r1", entry => {
			if (entry.type === "message" && entry.message.role === "toolResult")
				entry.message.content = [{ type: "text", text: REDACTED }];
		});
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// Both reads of the source this session makes fail, so the reconcile is still owed, with the redaction
		// already published to the sibling, when the clone takes the session over. The clone's own read succeeds.
		let racing = 0;
		let moved = false;
		let sourceFailures = 0;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && moved && sourceFailures < 2) {
				sourceFailures++;
				throw Object.assign(new Error(READ_ERROR), { code: "EIO" });
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason === "contested") moved = true;
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		const owed = { moved, sourceFailures };
		const clone = closedAfter(ours.cloneCurrentSession());
		await outcomeOf(clone.rewriteEntries());
		await clone.flush();

		const request = nextRequest(clone);
		const stored = journal(fs.readFileSync(clone.getSessionFile() ?? "", "utf8"));
		expect({
			owed,
			revokedInRequest: request.includes(REVOKED),
			redactedInRequest: request.includes(REDACTED),
			storedRevoked: stored.toolBody.includes(REVOKED),
			storedRedacted: stored.toolBody.includes(REDACTED),
		}).toEqual({
			owed: { moved: true, sourceFailures: 2 },
			revokedInRequest: false,
			redactedInRequest: true,
			storedRevoked: false,
			storedRedacted: true,
		});
		await clone.close();
		await ours.close();
	});

	it.each([
		{ path: "a new session the manager started", fresh: true },
		{ path: "the session that owes it", fresh: false },
	])("runs the fork's reconcile only for $path", async ({ fresh }) => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(FORK_RESET_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// Both reads of the source fail, so the fork's reconcile is still owed when the case decides whether the
		// manager starts a new session before the next write.
		let racing = 0;
		let moved = false;
		let sourceFailures = 0;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && moved && sourceFailures < 2) {
				sourceFailures++;
				throw Object.assign(new Error(READ_ERROR), { code: "EIO" });
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason === "contested") moved = true;
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		const sibling = ours.getSessionFile() ?? "";
		const forkedId = ours.getSessionId();
		if (fresh) await ours.newSession();
		ours.appendMessage(userTurn(fresh ? "the new session's own turn" : "mine after the failed reads"));
		await ours.flush();

		const target = ours.getSessionFile() ?? "";
		const stored = journal(fs.readFileSync(target, "utf8"));
		expect({
			owed: { moved, sourceFailures },
			movedOff: sibling !== file,
			freshSession: ours.getSessionId() !== forkedId,
			writesItsOwnFile: fresh ? target !== sibling : target === sibling,
			// The journal the fork left holds the previous session's records. They belong to the session that owes
			// the reconcile, and to no session the manager starts after it.
			oldSecret: stored.toolBody.includes(REVOKED),
			oldTurn: stored.turns.includes("run the probe"),
			ownTurn: stored.turns.includes(fresh ? "the new session's own turn" : "mine after the failed reads"),
		}).toEqual({
			owed: { moved: true, sourceFailures: 2 },
			movedOff: true,
			freshSession: fresh,
			writesItsOwnFile: true,
			oldSecret: !fresh,
			oldTurn: !fresh,
			ownTurn: true,
		});
		await ours.close();
	});

	it("clears the fork's debt with the entries that owed it, so a new session reusing the id runs no reconcile", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(ID_REUSE_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		let racing = 0;
		let moved = false;
		let sourceFailures = 0;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && moved && sourceFailures < 2) {
				sourceFailures++;
				throw Object.assign(new Error(READ_ERROR), { code: "EIO" });
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason === "contested") moved = true;
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		// A new session that takes the id the forked session had: its entries are not the entries that owed the
		// reconcile, so it must run none of it, whatever id it carries.
		const forkedId = ours.getSessionId();
		await ours.newSession({ sessionId: forkedId });
		ours.appendMessage(userTurn("the reused id's own turn"));
		await ours.flush();

		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			owed: { moved, sourceFailures },
			reusedId: ours.getSessionId() === forkedId,
			oldSecret: stored.toolBody.includes(REVOKED),
			oldTurn: stored.turns.includes("run the probe"),
			ownTurn: stored.turns.includes("the reused id's own turn"),
		}).toEqual({
			owed: { moved: true, sourceFailures: 2 },
			reusedId: true,
			oldSecret: false,
			oldTurn: false,
			ownTurn: true,
		});
		await ours.close();
	});

	it("checks the fork's debt again after its read, so entries replaced during it take nothing", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(RESET_MID_READ_ID, dir.path()));
		const other = path.join(dir.path(), "other.jsonl");
		fs.writeFileSync(other, transcript(OTHER_ID, dir.path()).replace(REVOKED, "another transcript's body"));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		// A state of another transcript, which this manager is given while the reconcile's read of the source runs:
		// the records that read finds belong to the transcript that owed the debt, not to this one.
		const theirs = closedAfter(await SessionManager.open(other, dir.path(), storage, { suppressBreadcrumb: true }));
		const theirState = theirs.captureState();
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		let racing = 0;
		let moved = false;
		let replaced = false;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			const source = filePath === file && moved;
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
			if (source && !replaced) {
				replaced = true;
				ours.restoreState(theirState);
			}
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason === "contested") moved = true;
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		await outcomeOf(ours.flush());

		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			movedOff: moved,
			replacedDuringTheRead: replaced,
			restoredSession: ours.getSessionId() === OTHER_ID,
			oldSecret: stored.toolBody.includes(REVOKED),
			// The source's racing turns are its own: no record of it reaches the transcript that replaced this one.
			sourceTurn: stored.turns.some(turn => turn.startsWith("racing turn")),
		}).toEqual({
			movedOff: true,
			replacedDuringTheRead: true,
			restoredSession: true,
			oldSecret: false,
			sourceTurn: false,
		});
		await ours.close();
	});

	it("carries the fork's debt to the id a /fork gives the same entries, which still takes the prune in", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(FORK_REKEY_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// The other writer prunes the tool result right before the move, so only the reconcile can carry it; both
		// reads of the source fail, so the debt is still owed when /fork gives these entries a new id.
		let racing = 0;
		let moved = false;
		let sourceFailures = 0;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && moved && sourceFailures < 2) {
				sourceFailures++;
				throw Object.assign(new Error(READ_ERROR), { code: "EIO" });
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason !== "contested" || moved) return;
			moved = true;
			foreignWriteSync({ op: "append", file, line: pruneLine("r1").trimEnd() });
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		const sibling = ours.getSessionFile() ?? "";
		const forkedId = ours.getSessionId();
		const forked = await ours.fork();
		ours.appendMessage(userTurn("mine after the fork"));
		await ours.flush();

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			owed: { moved, sourceFailures },
			newId: ours.getSessionId() !== forkedId,
			sameEntries: forked?.oldSessionFile === sibling,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			storedRevoked: stored.toolBody.includes(REVOKED),
		}).toEqual({
			owed: { moved: true, sourceFailures: 2 },
			newId: true,
			sameEntries: true,
			revokedInRequest: false,
			noticeInRequest: true,
			storedRevoked: false,
		});
		await ours.close();
	});

	it("runs no reconcile for a session the manager opened into, which owed none of it", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(OPEN_OTHER_ID, dir.path()));
		const other = path.join(dir.path(), "other.jsonl");
		fs.writeFileSync(other, transcript(OTHER_ID, dir.path()).replace(REVOKED, "another transcript's body"));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// The debt is still owed when the manager opens another session: those entries never owed it, so nothing
		// of the journal the fork left may reach their journal.
		let racing = 0;
		let moved = false;
		let sourceFailures = 0;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && moved && sourceFailures < 2) {
				sourceFailures++;
				throw Object.assign(new Error(READ_ERROR), { code: "EIO" });
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason === "contested") moved = true;
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		await ours.setSessionFile(other);
		ours.appendMessage(userTurn("the opened session's own turn"));
		await outcomeOf(ours.flush());

		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			owed: { moved, sourceFailures },
			openedOther: ours.getSessionId() === OTHER_ID,
			sourceSecret: stored.toolBody.includes(REVOKED),
			sourceTurn: stored.turns.some(turn => turn.startsWith("racing turn")),
			ownTurn: stored.turns.includes("the opened session's own turn"),
		}).toEqual({
			owed: { moved: true, sourceFailures: 2 },
			openedOther: true,
			sourceSecret: false,
			sourceTurn: false,
			ownTurn: true,
		});
		await ours.close();
	});

	it.each([
		{ path: "an independent transcript that reuses the owing session's id", independent: true },
		{ path: "the owing session itself, loaded again", independent: false },
	])("decides the fork's debt by the journal it owes, not by the id: $path", async ({ independent }) => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(ID_REUSE_LOAD_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// The other writer prunes the tool result right before the move, so only the reconcile can carry it; both
		// reads of the source then fail, leaving the debt owed across the load.
		let racing = 0;
		let moved = false;
		let sourceFailures = 0;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && moved && sourceFailures < 2) {
				sourceFailures++;
				throw Object.assign(new Error(READ_ERROR), { code: "EIO" });
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason !== "contested" || moved) return;
			moved = true;
			// Committed after this session's last read of the journal: only the reconcile can carry it forward.
			foreignWriteSync({ op: "append", file, line: racingTurn(99).trimEnd() });
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		const sibling = ours.getSessionFile() ?? "";
		const owingId = ours.getSessionId();
		// Either the sibling is removed and another transcript takes its id at a path of its own, or the sibling
		// itself is loaded again. The first owes nothing of the journal this session left; the second owes it all.
		let loaded = sibling;
		if (independent) {
			fs.rmSync(sibling);
			loaded = path.join(dir.path(), "reused.jsonl");
			fs.writeFileSync(
				loaded,
				`${JSON.stringify({ type: "session", version: 3, id: owingId, timestamp: TIMESTAMP, cwd: dir.path() })}\n${JSON.stringify(
					{
						type: "message",
						id: "n1",
						parentId: null,
						timestamp: TIMESTAMP,
						message: { role: "user", content: "an unrelated transcript's turn", timestamp: 1 },
					},
				)}\n`,
			);
		}
		await ours.setSessionFile(loaded);
		ours.appendMessage(userTurn("after the load"));
		await outcomeOf(ours.flush());

		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			owed: { moved, sourceFailures },
			sameId: ours.getSessionId() === owingId,
			// Only the transcript that owed the reconcile takes the journal's records. An independent one that
			// happens to carry its id takes nothing: not the tool result, not a turn, not the record the other
			// writer committed after the last read, which only the reconcile carries.
			sourceSecret: stored.toolBody.includes(REVOKED),
			sourceTurn: stored.turns.includes("run the probe"),
			lateRecord: stored.turns.includes("racing turn 99"),
			ownTurn: stored.turns.includes("after the load"),
		}).toEqual({
			owed: { moved: true, sourceFailures: 2 },
			sameId: true,
			sourceSecret: !independent,
			sourceTurn: !independent,
			lateRecord: !independent,
			ownTurn: true,
		});
		await ours.close();
	});

	it("takes nothing from a read a repair started when a new session lands before it applies", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(REPAIR_RESET_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// The authoritative repair reads the journal this session left; a new session completes during that read,
		// which replaces its own disk queue, so the read resumes against a transcript that owed none of it.
		let racing = 0;
		let moved = false;
		let resetting: Promise<unknown> | undefined;
		const readChunks = storage.readChunks.bind(storage);
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			const source = filePath === file && moved;
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
			if (source && !resetting) {
				resetting = ours.newSession();
				for (let tick = 0; tick < 50; tick++) await new Promise(resolve => setTimeout(resolve, 0));
			}
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason === "contested") moved = true;
		});
		// The first sibling publish fails its acknowledgement once but lands, which drives the repair.
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		let failedAck = false;
		storage.writeTextAtomic = async (target: string, lines: string, options?: unknown) => {
			await Reflect.apply(writeTextAtomic, storage, [target, lines, options]);
			if (moved && target === ours.getSessionFile() && !failedAck) {
				failedAck = true;
				throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
			}
		};
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		await outcomeOf(ours.flush().catch(() => undefined));
		await resetting;
		ours.appendMessage(userTurn("the fresh session's own turn"));
		await outcomeOf(ours.flush());

		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			movedOff: moved,
			repaired: failedAck,
			reset: resetting !== undefined,
			sourceSecret: stored.toolBody.includes(REVOKED),
			sourceTurn: stored.turns.includes("run the probe"),
			ownTurn: stored.turns.includes("the fresh session's own turn"),
		}).toEqual({
			movedOff: true,
			repaired: true,
			reset: true,
			sourceSecret: false,
			sourceTurn: false,
			ownTurn: true,
		});
		await ours.close();
	});

	it.each([
		{ path: "the id the other writer rewrote", markedId: "r1" as const },
		{ path: "an id it did not touch", markedId: "u1" as const },
	])("drops a local-change mark of the transcript a load replaces, marked on $path", async ({ markedId }) => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const first = path.join(dir.path(), "first.jsonl");
		const second = path.join(dir.path(), "second.jsonl");
		fs.writeFileSync(first, transcript(MARK_A_ID, dir.path()).replace(REVOKED, "the first journal's own body"));
		fs.writeFileSync(second, transcript(MARK_B_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(first, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		// A change in place in the first journal that no body carries: it marks `markedId` as this session's own.
		// A sibling, a /fork and a branch copy all keep the source's entry ids, so the second journal holds the
		// same ids, and a mark left behind would answer for ITS entries.
		ours.updateEntryBody(markedId, entry => {
			if (entry.type !== "message") return;
			if (entry.message.role === "toolResult") entry.message.content = [{ type: "text", text: MARKED_LOCALLY }];
			else if (entry.message.role === "user") entry.message.content = MARKED_LOCALLY;
		});

		// The picker, --resume and switch_session path: the second journal's entries and id replace the first's.
		await ours.setSessionFile(second);
		ours.claimForWriting();
		// The other writer redacts the second journal's tool result in place, leaving no record behind: only the
		// body carries the redaction, so only the take-in of a rewritten entry can carry it forward.
		await foreignWrite({ op: "edit", file: second, entryId: "r1", content: [{ type: "text", text: REDACTED }] });

		await outcomeOf(ours.rewriteEntries());
		await outcomeOf(ours.flush());

		const stored = fs.readFileSync(second, "utf8");
		const request = nextRequest(ours);
		expect({
			switched: ours.getSessionId() === MARK_B_ID && ours.getSessionFile() === second,
			storedRedaction: stored.includes(REDACTED),
			storedSecret: stored.includes(REVOKED),
			secretInRequest: request.includes(REVOKED),
			markedBodyKept: stored.includes(MARKED_LOCALLY),
		}).toEqual({
			switched: true,
			storedRedaction: true,
			storedSecret: false,
			secretInRequest: false,
			markedBodyKept: false,
		});
		await ours.close();
	});

	it("republishes the reconciled body through an authoritative repair, so a prune taken in during repair lands", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(RECONCILE_REPAIR_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// The other writer prunes the tool result right before the move, then renames the journal it left away, so
		// nothing but the reconcile that already read it can carry the prune forward.
		let moved = false;
		ours.onPersistenceNotice(notice => {
			if (notice.reason !== "contested" || moved) return;
			moved = true;
			foreignWriteSync({ op: "append", file, line: pruneLine("r1").trimEnd() });
		});
		// The first sibling publish fails its acknowledgement once but lands, which drives the authoritative repair.
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		let failedAck = false;
		storage.writeTextAtomic = async (target: string, lines: string, options?: unknown) => {
			await Reflect.apply(writeTextAtomic, storage, [target, lines, options]);
			if (target === ours.getSessionFile() && !failedAck) {
				failedAck = true;
				throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
			}
		};
		let racing = 0;
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		await outcomeOf(ours.rewriteEntries());
		await ours.flush().catch(() => undefined);
		ours.appendMessage(userTurn("mine once the race ended"));
		await ours.flush();

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			storedRevoked: stored.toolBody.includes(REVOKED),
		}).toEqual({ revokedInRequest: false, noticeInRequest: true, storedRevoked: false });
		await ours.close();
	});

	it("publishes once more to read a source its reconcile could not, then keeps the debt owed for the next write", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(RECONCILE_EIO_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		const observed = observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// The other writer forces the refused publishes and, as its final commit, prunes the tool result right before
		// the move; the reconcile's reads of the source are then made to fail twice, which is one more than the
		// rewrite retries of its own.
		let racing = 0;
		let moved = false;
		let sourceFailures = 0;
		const sourcePath = file;
		const readChunks = storage.readChunks.bind(storage);
		let sourceReads = 0;
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === sourcePath && moved) {
				sourceReads++;
				if (sourceFailures < 2) {
					sourceFailures++;
					throw Object.assign(new Error(READ_ERROR), { code: "EIO" });
				}
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};
		ours.onPersistenceNotice(notice => {
			if (notice.reason !== "contested" || moved) return;
			moved = true;
			foreignWriteSync({ op: "append", file, line: pruneLine("r1").trimEnd() });
		});
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!moved && racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		const rewrite = await outcomeOf(ours.rewriteEntries());
		const afterFailedReconcile = {
			rewrite,
			errors: observed.errors.length > 0,
			// The failed read published the sibling again and read the source once more, and stopped there: a source
			// that cannot be read is not rewritten and read in a loop.
			sourceReads,
			revokedInRequest: nextRequest(ours).includes(REVOKED),
		};
		// An ordinary append then flush: the owed reconcile is retried, reads the source, and the prune lands.
		ours.appendMessage(userTurn("mine after the failure"));
		await ours.flush();

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({
			afterFailedReconcile,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			storedRevoked: stored.toolBody.includes(REVOKED),
		}).toEqual({
			afterFailedReconcile: { rewrite: "resolved", errors: true, sourceReads: 2, revokedInRequest: true },
			revokedInRequest: false,
			noticeInRequest: true,
			storedRevoked: false,
		});
		await ours.close();
	});

	it("leaves a journal another writer never stops changing, and the sibling holds every record it held at the fork", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(RESTLESS_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		const observed = observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// A writer that commits after every read, the reconcile's read included: the session still makes progress,
		// and what that writer committed before the sibling's first body is in the sibling.
		let racing = 0;
		const writing = { on: true };
		failReads(storage, file, () => undefined, {
			afterRead: async () => {
				if (!writing.on) return;
				if (racing === 3) await foreignWrite({ op: "append", file, line: pruneLine("r1").trimEnd() });
				else await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
			},
		});

		const rewrite = await outcomeOf(ours.rewriteEntries());
		writing.on = false;
		await ours.flush();

		const sibling = ours.getSessionFile() ?? "";
		const request = nextRequest(ours);
		const moved = new Set(records(fs.readFileSync(sibling, "utf8")).map(([id]) => id));
		expect({
			rewrite,
			movedOff: sibling !== file,
			notices: observed.notices.map(notice => notice.reason),
			raceKept: [...Array(racing).keys()].every(index => moved.has(`race${index}`)),
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
		}).toEqual({
			rewrite: "resolved",
			movedOff: true,
			notices: ["contested"],
			raceKept: true,
			revokedInRequest: false,
			noticeInRequest: true,
		});
		await ours.close();
	});

	it("keeps a redaction made while an earlier rewrite's publish was landing: its acknowledgement clears only what it carried", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(LATE_REDACTION_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		const observed = observe(ours);
		// The first rewrite's body reaches the file; before its promise returns, this session redacts the result.
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		const writeLinesAtomic = storage.writeLinesAtomic?.bind(storage);
		let redacted = false;
		const redactOnce = () => {
			if (redacted) return;
			redacted = true;
			ours.updateEntryBody("r1", entry => {
				if (entry.type === "message" && entry.message.role === "toolResult")
					entry.message.content = [{ type: "text", text: REDACTED }];
			});
		};
		storage.writeTextAtomic = async (...args: Parameters<typeof storage.writeTextAtomic>) => {
			await writeTextAtomic(...args);
			redactOnce();
		};
		if (writeLinesAtomic)
			storage.writeLinesAtomic = async (...args: Parameters<NonNullable<typeof storage.writeLinesAtomic>>) => {
				await writeLinesAtomic(...args);
				redactOnce();
			};
		await ours.rewriteEntries();
		storage.writeTextAtomic = writeTextAtomic;
		if (writeLinesAtomic) storage.writeLinesAtomic = writeLinesAtomic;
		// Another process appends an unrelated turn; the next rewrite recovers from it.
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		await ours.rewriteEntries();
		await ours.flush();

		const request = nextRequest(ours);
		const stored = journal(fs.readFileSync(file, "utf8"));
		expect({
			redacted,
			sessionFile: ours.getSessionFile(),
			notices: observed.notices.map(notice => notice.reason),
			revokedInRequest: request.includes(REVOKED),
			redactedInRequest: request.includes(REDACTED),
			storedRevoked: stored.toolBody.includes(REVOKED),
			storedRedacted: stored.toolBody.includes(REDACTED),
		}).toEqual({
			redacted: true,
			sessionFile: file,
			notices: [],
			revokedInRequest: false,
			redactedInRequest: true,
			storedRevoked: false,
			storedRedacted: true,
		});
		await ours.close();
	});

	it.each([
		{ path: "an atomic rewrite", atomic: true },
		{ path: "a synchronous rewrite", atomic: false },
	])(
		"takes in a prune another writer committed after the move and before the sibling's first body, after $path",
		async ({ atomic }) => {
			using dir = TempDir.createSync("@omp-recovery-read-error-");
			const file = path.join(dir.path(), "session.jsonl");
			fs.writeFileSync(
				file,
				transcript(atomic ? MOVE_CHECK_ID : MOVE_CHECK_SYNC_ID, dir.path()) + (atomic ? "" : TORN_LINE),
			);
			const storage = new FileSessionStorage();
			const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
			ours.claimForWriting();
			observe(ours);
			// The other writer prunes the tool result in the window no read of this session can see: after the last
			// read the move took its records from, and before the sibling's first body lands.
			let pruned = false;
			ours.onPersistenceNotice(notice => {
				if (notice.reason !== "contested" || pruned) return;
				pruned = true;
				foreignWriteSync({ op: "append", file, line: pruneLine("r1").trimEnd() });
			});
			await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
			// Three appends force the refused publishes, so the next recovery is the one that leaves the journal.
			let racing = 0;
			if (atomic) {
				failReads(storage, file, () => undefined, {
					afterRead: async () => {
						if (racing < 3) await foreignWrite({ op: "append", file, line: racingTurn(++racing).trimEnd() });
					},
				});
				await outcomeOf(ours.rewriteEntries());
			} else {
				failSyncReads(
					file,
					() => false,
					() => {
						if (racing < 3) foreignWriteSync({ op: "append", file, line: racingTurn(++racing).trimEnd() });
					},
				);
				ours.appendMessage(userTurn("mine after the race"));
				await outcomeOf(ours.flush());
			}
			ours.appendMessage(userTurn("mine once the race ended"));
			await ours.flush();

			const sibling = ours.getSessionFile() ?? "";
			const request = nextRequest(ours);
			const stored = journal(fs.readFileSync(sibling, "utf8"));
			expect({
				pruneCommitted: pruned,
				pruneInTheJournalItLeft: fs.readFileSync(file, "utf8").includes('"prune1"'),
				movedOff: sibling !== file,
				revokedInRequest: request.includes(REVOKED),
				revokedStored: stored.toolBody.includes(REVOKED),
				noticeInRequest: request.includes(NOTICE),
			}).toEqual({
				pruneCommitted: true,
				pruneInTheJournalItLeft: true,
				movedOff: true,
				revokedInRequest: false,
				revokedStored: false,
				noticeInRequest: true,
			});
			await ours.close();
		},
	);

	it("reads the journal again after two same-length rewrites, one after each read, instead of moving with the first", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(TWO_EDITS_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// Three refused publishes; then a same-length rewrite of the first turn after each of the next two reads.
		failReads(storage, file, () => undefined, {
			afterRead: async read => {
				if (read < 3) await foreignWrite({ op: "append", file, line: racingTurn(read).trimEnd() });
				else if (read === 3 || read === 4)
					await foreignWrite({
						op: "edit",
						file,
						entryId: "u1",
						content: read === 3 ? SAME_LENGTH_A : SAME_LENGTH_B,
					});
			},
		});

		await outcomeOf(ours.rewriteEntries());
		ours.appendMessage(userTurn("mine after the race"));
		await ours.flush();

		// The session picks up the latest body, not the first same-length edit, and never the stale pre-edit one.
		const stored = journal(fs.readFileSync(ours.getSessionFile() ?? "", "utf8"));
		expect({ firstTurn: stored.turns[0], sawA: stored.turns.includes(SAME_LENGTH_A) }).toEqual({
			firstTurn: SAME_LENGTH_B,
			sawA: false,
		});
		await ours.close();
	});

	it("does not take a journal the other writer deleted and recreated for one it may write without reading", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, storage, ours, expected } = await prunedSession(dir, { id: RECREATED_ID });
		const observed = observe(ours);
		// The other writer deletes the journal before the recovery reads it, and recreates it, of the same size,
		// before the write that recreates a missing journal runs.
		const readChunks = storage.readChunks.bind(storage);
		let deleted = false;
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && !deleted) {
				deleted = true;
				fs.rmSync(file);
				queueMicrotask(() =>
					fs.writeFileSync(file, transcriptOfSize(OTHER_ID, dir.path(), "another session's turn", expected)),
				);
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};

		const outcome = await outcomeOf(ours.rewriteEntries());
		await ours.flush().catch(() => undefined);

		const replacement = fs.readFileSync(file, "utf8");
		expect({
			outcome: outcome === "resolved" ? "resolved" : "refused",
			replacementKept: replacement.includes(OTHER_ID),
			ourTurnOverIt: replacement.includes(ID) && !replacement.includes(OTHER_ID),
			notices: observed.notices.map(notice => notice.reason).filter(reason => reason !== "replaced"),
		}).toEqual({ outcome: expect.any(String), replacementKept: true, ourTurnOverIt: false, notices: [] });
		await ours.close();
	});

	it("gives a clone change numbers that continue the ones it inherits, so its own redaction outlives the handover", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(CLONE_SEQ_ID, dir.path()));
		const storage = new FileSessionStorage();
		const ours = closedAfter(await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }));
		ours.claimForWriting();
		// This session changes the tool result in place and publishes nothing; a clone inherits that pending change.
		ours.updateEntryBody("r1", entry => {
			if (entry.type === "message" && entry.message.role === "toolResult")
				entry.message.content = [{ type: "text", text: PATCHED_BODY }];
		});
		const clone = closedAfter(ours.cloneCurrentSession());
		const observed = observe(clone);
		// The clone redacts the tool result while the body that carries the change it inherited is landing: its own
		// change must not take that change's number, or the acknowledgement of that body clears its mark.
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		const writeLinesAtomic = storage.writeLinesAtomic?.bind(storage);
		let redacted = false;
		const redactOnce = () => {
			if (redacted) return;
			redacted = true;
			clone.updateEntryBody("r1", entry => {
				if (entry.type === "message" && entry.message.role === "toolResult")
					entry.message.content = [{ type: "text", text: REDACTED }];
			});
		};
		storage.writeTextAtomic = async (...args: Parameters<typeof storage.writeTextAtomic>) => {
			await writeTextAtomic(...args);
			redactOnce();
		};
		if (writeLinesAtomic)
			storage.writeLinesAtomic = async (...args: Parameters<NonNullable<typeof storage.writeLinesAtomic>>) => {
				await writeLinesAtomic(...args);
				redactOnce();
			};
		await clone.rewriteEntries();
		storage.writeTextAtomic = writeTextAtomic;
		if (writeLinesAtomic) storage.writeLinesAtomic = writeLinesAtomic;
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		await clone.rewriteEntries();
		await clone.flush();

		const request = nextRequest(clone);
		const stored = journal(fs.readFileSync(clone.getSessionFile() ?? "", "utf8"));
		expect({
			redacted,
			notices: observed.notices.map(notice => notice.reason),
			revokedInRequest: request.includes(REVOKED),
			redactedInRequest: request.includes(REDACTED),
			patchedInRequest: request.includes(PATCHED_BODY),
			storedRevoked: stored.toolBody.includes(REVOKED),
			storedRedacted: stored.toolBody.includes(REDACTED),
		}).toEqual({
			redacted: true,
			notices: [],
			patchedInRequest: false,
			revokedInRequest: false,
			redactedInRequest: true,
			storedRevoked: false,
			storedRedacted: true,
		});
		await clone.close();
		await ours.close();
	});

	it("rereads a journal it could not read and publishes a sibling for the session that replaced it", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const { file, storage, ours, expected } = await prunedSession(dir, { id: GONE_ID });
		const observed = observe(ours);
		// The other writer deletes the journal before the recovery reads it, and puts another session of the size
		// this one expects in its place before the write that recreates a missing journal runs.
		const readChunks = storage.readChunks.bind(storage);
		const replacement = transcriptOfSize(OTHER_ID, dir.path(), "another session's turn", expected);
		let deleted = false;
		storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
			if (filePath === file && !deleted) {
				deleted = true;
				fs.rmSync(file);
				queueMicrotask(() => fs.writeFileSync(file, replacement));
			}
			yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
		};

		const first = await outcomeOf(ours.rewriteEntries());
		// The next rewrite reads the journal again and finds the other session there: it writes nothing at that path.
		const writeTextAtomic = storage.writeTextAtomic.bind(storage);
		const writeLinesAtomic = storage.writeLinesAtomic?.bind(storage);
		let writesAtTheOldPath = 0;
		storage.writeTextAtomic = async (target: string, ...rest: unknown[]) => {
			if (target === file) writesAtTheOldPath++;
			return Reflect.apply(writeTextAtomic, storage, [target, ...rest]);
		};
		if (writeLinesAtomic)
			storage.writeLinesAtomic = async (target: string, ...rest: unknown[]) => {
				if (target === file) writesAtTheOldPath++;
				return Reflect.apply(writeLinesAtomic, storage, [target, ...rest]);
			};
		const second = await outcomeOf(ours.rewriteEntries());
		await ours.flush().catch(() => undefined);

		const sibling = ours.getSessionFile() ?? "";
		expect({
			first: first === "resolved" ? "resolved" : "refused",
			second: second === "resolved" ? "resolved" : "refused",
			writesAtTheOldPath,
			movedOff: sibling !== file,
			notices: observed.notices.map(notice => notice.reason),
			replacementKept: fs.readFileSync(file, "utf8") === replacement,
			siblingTurns: journal(fs.readFileSync(sibling, "utf8")).turns,
		}).toEqual({
			first: expect.any(String),
			second: "resolved",
			writesAtTheOldPath: 0,
			movedOff: true,
			notices: ["replaced"],
			replacementKept: true,
			siblingTurns: ["run the probe"],
		});
		await ours.close();
	});

	it("keeps the record another writer appended between a synchronous rewrite's last read and its move to a sibling", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(SYNC_WINDOW_ID, dir.path()) + TORN_LINE);
		const ours = closedAfter(
			await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true }),
		);
		ours.claimForWriting();
		const observed = observe(ours);
		await foreignWrite({ op: "append", file, line: racingTurn(0).trimEnd() });
		// Another process appends after each of the first three reads, so each retried rewrite is refused and the
		// fourth recovery is past the bound; its own append lands after that recovery's read reached the file's end.
		const { opens } = failSyncReads(
			file,
			() => false,
			read => {
				if (read > 4) return;
				foreignWriteSync({ op: "append", file, line: racingTurn(read < 4 ? read : 9).trimEnd() });
			},
		);

		ours.appendMessage(userTurn("mine after the race"));
		await ours.flush();

		const sibling = ours.getSessionFile() ?? "";
		const left = records(fs.readFileSync(file, "utf8"));
		const moved = records(fs.readFileSync(sibling, "utf8"));
		expect({
			opens: opens() >= 4,
			notices: observed.notices.map(notice => notice.reason),
			movedOff: sibling !== file,
			left,
			kept: moved.filter(([id]) => left.some(record => record[0] === id)),
		}).toEqual({ opens: true, notices: ["contested"], movedOff: true, left, kept: left });
		await ours.close();
	});

	it("takes in the journal before a synchronous rewrite moves off as contested, keeping the prune the other writer appended last", async () => {
		using dir = TempDir.createSync("@omp-recovery-read-error-");
		const file = path.join(dir.path(), "session.jsonl");
		fs.writeFileSync(file, transcript(ID, dir.path()) + TORN_LINE);
		const ours = closedAfter(
			await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true }),
		);
		ours.claimForWriting();
		const observed = observe(ours);
		fs.appendFileSync(file, racingTurn(0));
		// The other writer appends again after each of the first three reads, so each retried rewrite is refused and
		// the fourth recovery is past the bound. Its last append prunes the tool result.
		let left = "";
		const { opens } = failSyncReads(
			file,
			() => false,
			read => {
				if (read > 3) return;
				fs.appendFileSync(file, read < 3 ? racingTurn(read) : pruneLine("r1"));
				left = fs.readFileSync(file, "utf8");
			},
		);

		ours.appendMessage(userTurn("mine after the race"));
		await ours.flush();

		const sibling = ours.getSessionFile() ?? "";
		const request = nextRequest(ours);
		const moved = journal(fs.readFileSync(sibling, "utf8"));
		expect({
			opens: opens(),
			...observed,
			revokedInRequest: request.includes(REVOKED),
			noticeInRequest: request.includes(NOTICE),
			moved: { ...moved, toolBody: moved.toolBody.includes(REVOKED) },
			untouched: fs.readFileSync(file, "utf8") === left,
		}).toEqual({
			opens: 5,
			notices: [{ reason: "contested", from: file, to: sibling }],
			errors: [],
			revokedInRequest: false,
			noticeInRequest: true,
			moved: {
				sessionId: ours.getSessionId(),
				toolBody: false,
				turns: ["run the probe", "racing turn 0", "racing turn 1", "racing turn 2", "mine after the race"],
			},
			untouched: true,
		});
		await ours.close();
	});
});

const CONNECTION_RESET = "connection reset by peer";

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(
		`recovery of a refused write whose read of the journal fails, on SQL storage (${adapter})`,
		() => {
			/** A session this session resumed and wrote a turn to; then an older build, which claims nothing, pruned it. */
			async function prunedSession(db: LeaseDb) {
				const storage = await db.open({ lease: STILL });
				const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(file, transcript(ID, "/project"));
				await storage.drain();
				const ours = closedAfter(
					await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true }),
				);
				const observed = observe(ours);
				await ours.claimOpenedSession();
				ours.appendMessage(userTurn("mine before the prune"));
				await ours.flush();
				await appendAsOlderBuild(db, file, pruneLine(ours.getEntries().at(-1)?.id ?? "r1"));
				const written = (await db.row(file))?.content ?? "";
				return { storage, file, ours, observed, written };
			}

			/** As an older build does: append `line` to the session at `file` through a store that claims nothing. */
			async function appendAsOlderBuild(db: LeaseDb, file: string, line: string): Promise<void> {
				const older = await db.open({ claims: false });
				const writer = older.openWriter(file);
				await writer.append(line);
				await writer.close();
				await older.drain();
			}

			it("reads the journal again after a read error in a queued append's recovery: the next request carries the prune", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, file, ours, observed } = await prunedSession(db);
				const { session, lastRequest } = liveSession(ours);
				// The first prompt's turn is the refused write; the request it makes may go out before its recovery.
				const { reads } = failReads(storage, file, read => (read === 1 ? new Error(CONNECTION_RESET) : undefined), {
					midRead: true,
				});
				await session.prompt("first");
				const flushed = await outcomeOf(ours.flush());
				await session.prompt("second");
				await ours.flush();

				const request = lastRequest();
				const stored = journal((await db.row(file))?.content ?? "");
				expect({
					flushed,
					reads: reads(),
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					...observed,
					revokedInRequest: request.includes(REVOKED),
					noticeInRequest: request.includes(NOTICE),
					stored: { ...stored, toolBody: stored.toolBody.includes(REVOKED) },
				}).toEqual({
					flushed: "resolved",
					reads: 2,
					sessionId: ID,
					sessionFile: file,
					notices: [],
					errors: [],
					revokedInRequest: false,
					noticeInRequest: true,
					stored: {
						sessionId: ID,
						toolBody: false,
						turns: ["run the probe", "mine before the prune", "first", "second"],
					},
				});
				await session.dispose();
				await ours.close();
			});

			it("keeps the session on its journal through four refused writes whose recoveries cannot read it, and the next write recovers", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, file, ours, observed, written } = await prunedSession(db);
				// Every read fails while the four writes run; the fifth write's reads succeed.
				const failing = { reads: true };
				const { reads } = failReads(storage, file, () => (failing.reads ? new Error(CONNECTION_RESET) : undefined));

				const held: Array<Record<string, unknown>> = [];
				for (let write = 1; write <= 4; write++) {
					ours.appendMessage(userTurn(`mine during the failure ${write}`));
					held.push({
						refused: await outcomeOf(ours.flush()),
						sessionId: ours.getSessionId(),
						sessionFile: ours.getSessionFile(),
						notices: observed.notices.length,
					});
				}
				// Each write's recovery read within its bound and none landed: the journal is as the older build left it.
				const failed = {
					bounded: reads() >= MAX_READS_PER_RECOVERY,
					unchanged: (await db.row(file))?.content === written,
				};
				failing.reads = false;
				ours.appendMessage(userTurn("mine after the failure"));
				const flushed = await outcomeOf(ours.flush());

				const request = nextRequest(ours);
				const stored = journal((await db.row(file))?.content ?? "");
				const keptWrite = { refused: REFUSED, sessionId: ID, sessionFile: file, notices: 0 };
				expect({
					held,
					failed,
					flushed,
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					...observed,
					revokedInRequest: request.includes(REVOKED),
					noticeInRequest: request.includes(NOTICE),
					stored: { ...stored, toolBody: stored.toolBody.includes(REVOKED) },
				}).toEqual({
					held: [keptWrite, keptWrite, keptWrite, keptWrite],
					failed: { bounded: true, unchanged: true },
					flushed: "resolved",
					sessionId: ID,
					sessionFile: file,
					notices: [],
					errors: [REFUSED],
					revokedInRequest: false,
					noticeInRequest: true,
					stored: {
						sessionId: ID,
						toolBody: false,
						turns: [
							"run the probe",
							"mine before the prune",
							"mine during the failure 1",
							"mine during the failure 2",
							"mine during the failure 3",
							"mine during the failure 4",
							"mine after the failure",
						],
					},
				});
				await ours.close();
			});

			it("reads the journal itself when a recovery's reload of the store's index fails, and keeps writing in place", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, file, ours, observed, written } = await prunedSession(db);
				// The store's index takes in the older build's append first, so each write states a size it refuses at once:
				// one recovery per write. Its reload of the file's entry then fails for the first three recoveries. A
				// recovery that cannot reload the index reads nothing it can trust, so it leaves the journal unread, and
				// the write that follows reads the journal itself and publishes against what that read found.
				await storage.refresh({ paths: [file] });
				const refresh = storage.refresh.bind(storage);
				let reloads = 0;
				storage.refresh = async (...args: Parameters<typeof storage.refresh>) => {
					if (args[0]?.paths?.includes(file) && ++reloads <= 3) throw new Error(CONNECTION_RESET);
					return refresh(...args);
				};

				const held: Array<Record<string, unknown>> = [];
				for (let write = 1; write <= 3; write++) {
					ours.appendMessage(userTurn(`mine during the failure ${write}`));
					held.push({
						flushed: await outcomeOf(ours.flush()),
						reloads,
						sessionId: ours.getSessionId(),
						sessionFile: ours.getSessionFile(),
						notices: observed.notices.length,
					});
				}
				const failed = { reloads, grew: ((await db.row(file))?.content ?? "").length > written.length };
				ours.appendMessage(userTurn("mine after the failure"));
				const flushed = await outcomeOf(ours.flush());

				const request = nextRequest(ours);
				const stored = journal((await db.row(file))?.content ?? "");
				// The first write reports the reload that failed; the writes after it read the journal themselves, so
				// the store's index is never reloaded again for it.
				const keptWrite = (flushed: string) => ({
					flushed,
					reloads: 1,
					sessionId: ID,
					sessionFile: file,
					notices: 0,
				});
				expect({
					held,
					failed,
					flushed,
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					notices: observed.notices,
					revokedInRequest: request.includes(REVOKED),
					stored: { ...stored, toolBody: stored.toolBody.includes(REVOKED) },
				}).toEqual({
					held: [keptWrite(`Error: ${CONNECTION_RESET}`), keptWrite("resolved"), keptWrite("resolved")],
					failed: { reloads: 1, grew: true },
					flushed: "resolved",
					sessionId: ID,
					sessionFile: file,
					notices: [],
					revokedInRequest: false,
					stored: {
						sessionId: ID,
						toolBody: false,
						turns: [
							"run the probe",
							"mine before the prune",
							"mine during the failure 1",
							"mine during the failure 2",
							"mine during the failure 3",
							"mine after the failure",
						],
					},
				});
				await ours.close();
			});

			it("takes in the journal before it moves off as contested: the next request carries the prune the older build appended last", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(file, transcript(ID, "/project"));
				await storage.drain();
				const ours = closedAfter(
					await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true }),
				);
				const observed = observe(ours);
				await ours.claimOpenedSession();
				// Unit S (5.1, C3): a load pins the revision it read, and the store refuses the first write after it when
				// another writer committed in between; the session then leaves the journal as `replaced`, merging nothing.
				// This row tests E9's recovery, which S keeps for every later refusal, so the session writes once first, as
				// `prunedSession` does: that write lands and releases the pin. Every assertion below is E9's; `moved.turns`
				// gains that turn. For a race before the first write, the arm "an append" of the row "leaves the journal as
				// replaced ..." below asserts S's outcome of each of them: `flushed` in its `flushes` (resolved), `reads`
				// (0, not 6), `notices` (one `replaced`, not `contested`), `errors` (none), `revokedInRequest` and
				// `noticeInRequest` in its `request` (nothing is taken in: the request keeps the tool body and holds no
				// notice), `moved` (the sibling holds the session's own turns and no racing turn) and `untouched` in its
				// `left` (the journal holds the older build's turns as it wrote them).
				ours.appendMessage(userTurn("mine before the race"));
				await ours.flush();
				const { session, lastRequest } = liveSession(ours);
				await appendAsOlderBuild(db, file, racingTurn(0));
				// The first prompt's turn is refused at confirmation. Its recovery reads once, then its publish and that
				// publish's own recoveries read three more times; the older build appends again after each of those four
				// reads, so every publish is refused and the next recovery is past the bound. Its last append prunes the
				// tool result.
				let left = "";
				const { reads } = failReads(storage, file, () => undefined, {
					afterRead: async read => {
						if (read > 4) return;
						await appendAsOlderBuild(db, file, read < 4 ? racingTurn(read) : pruneLine("r1"));
						left = (await db.row(file))?.content ?? "";
					},
				});
				await session.prompt("first");
				const flushed = await outcomeOf(ours.flush());
				await session.prompt("second");
				await ours.flush();

				const sibling = ours.getSessionFile() ?? "";
				const request = lastRequest();
				const moved = journal((await db.row(sibling))?.content ?? "");
				expect({
					flushed,
					reads: reads(),
					...observed,
					revokedInRequest: request.includes(REVOKED),
					noticeInRequest: request.includes(NOTICE),
					moved: { ...moved, toolBody: moved.toolBody.includes(REVOKED) },
					untouched: (await db.row(file))?.content === left,
				}).toEqual({
					flushed: "resolved",
					reads: 6,
					notices: [{ reason: "contested", from: file, to: sibling }],
					errors: [],
					revokedInRequest: false,
					noticeInRequest: true,
					moved: {
						sessionId: ours.getSessionId(),
						toolBody: false,
						turns: [
							"run the probe",
							"mine before the race",
							"racing turn 0",
							"racing turn 1",
							"racing turn 2",
							"racing turn 3",
							"first",
							"second",
						],
					},
					untouched: true,
				});
				await session.dispose();
				await ours.close();
			});

			it("reconciles the journal it left after the sibling's first body, keeping a redaction the source never got", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(file, transcript(ID, "/project"));
				await storage.drain();
				const ours = closedAfter(
					await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true }),
				);
				observe(ours);
				await ours.claimOpenedSession();
				// Unit S (5.1, C3): a load pins the revision it read, and the store refuses the first write after it when
				// another writer committed in between; the session then leaves the journal as `replaced`, merging nothing.
				// This row tests E9's recovery, which S keeps for every later refusal, so the session writes once first, as
				// `prunedSession` does: that write lands and releases the pin. Every assertion below is E9's, unchanged.
				// For a race before the first write, the arm "an append after an in-place redaction" of the row "leaves the
				// journal as replaced ..." below asserts S's outcome of each of them: `movedOff` (a sibling),
				// `pruneCommitted` (one `replaced` notice, no `contested` one), `raceKept` (no racing turn in the sibling),
				// `revokedInRequest` and `redactedInRequest` in its `request` (the redaction, not the revoked body), and
				// `storedRevoked` and `storedRedacted` in its `moved` (the sibling holds the redaction; its `left`: the
				// journal keeps the revoked body).
				ours.appendMessage(userTurn("mine before the race"));
				await ours.flush();
				// This session redacts the tool result in place and publishes it to no journal yet; the store defers
				// its publishes, so the fork's body lands in the store's index before the backend holds it.
				ours.updateEntryBody("r1", entry => {
					if (entry.type === "message" && entry.message.role === "toolResult")
						entry.message.content = [{ type: "text", text: REDACTED }];
				});
				await appendAsOlderBuild(db, file, racingTurn(0));
				// The older build appends after each read up to the move. It never touches the tool result, so the
				// journal this session left holds the pre-redaction (revoked) body; the reconcile must not take it.
				let moved = false;
				ours.onPersistenceNotice(notice => {
					if (notice.reason === "contested") moved = true;
				});
				failReads(storage, file, () => undefined, {
					afterRead: async read => {
						if (moved || read > 4) return;
						await appendAsOlderBuild(db, file, racingTurn(read));
					},
				});

				ours.appendMessage(userTurn("mine after the race"));
				await outcomeOf(ours.flush());
				ours.appendMessage(userTurn("mine once the race ended"));
				await ours.flush();

				const sibling = ours.getSessionFile() ?? "";
				const request = nextRequest(ours);
				const stored = journal((await db.row(sibling))?.content ?? "");
				expect({
					movedOff: sibling !== file,
					pruneCommitted: moved,
					revokedInRequest: request.includes(REVOKED),
					redactedInRequest: request.includes(REDACTED),
					storedRevoked: stored.toolBody.includes(REVOKED),
					storedRedacted: stored.toolBody.includes(REDACTED),
					raceKept: ["racing turn 0", "racing turn 1"].every(turn => stored.turns.includes(turn)),
				}).toEqual({
					movedOff: true,
					pruneCommitted: true,
					revokedInRequest: false,
					redactedInRequest: true,
					storedRevoked: false,
					storedRedacted: true,
					raceKept: true,
				});
				await ours.close();
			});

			it("stays on its journal through refused writes that each recovered and published, however many there are", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(file, transcript(ID, "/project"));
				await storage.drain();
				const ours = closedAfter(
					await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true }),
				);
				const observed = observe(ours);
				await ours.claimOpenedSession();
				// Unit S (5.1, C3): a load pins the revision it read, and the store refuses the first write after it when
				// another writer committed in between; the session then leaves the journal as `replaced`, merging nothing.
				// This row tests E9's recovery, which S keeps for every later refusal, so the session writes once first, as
				// `prunedSession` does: that write lands and releases the pin. Every assertion below is E9's; `turns` gains
				// that turn. For a race before the first write, the arm "an append" of the row "leaves the journal as
				// replaced ..." below, which is this row's stimulus without that write, asserts S's outcome of each of
				// them: `flushes` (each resolved), `sessionId` and `sessionFile` (a new session in a sibling), `notices`
				// (one `replaced`), `errors` (none) and `turns` (its `left`: the journal holds the older build's turns
				// only; its `moved`: the sibling holds the session's own).
				ours.appendMessage(userTurn("mine before the race"));
				await ours.flush();

				// Four times over the session's life the older build appends a turn, and the session's next write is refused
				// and recovered: each recovery's publish lands, so no run of refused publishes builds up.
				const flushes: string[] = [];
				for (let episode = 1; episode <= 4; episode++) {
					await appendAsOlderBuild(db, file, racingTurn(episode));
					ours.appendMessage(userTurn(`mine ${episode}`));
					flushes.push(await outcomeOf(ours.flush()));
				}

				const stored = journal((await db.row(file))?.content ?? "");
				expect({
					flushes,
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					...observed,
					turns: stored.turns,
				}).toEqual({
					flushes: ["resolved", "resolved", "resolved", "resolved"],
					sessionId: ID,
					sessionFile: file,
					notices: [],
					errors: [],
					turns: [
						"run the probe",
						"mine before the race",
						"racing turn 1",
						"mine 1",
						"racing turn 2",
						"mine 2",
						"racing turn 3",
						"mine 3",
						"racing turn 4",
						"mine 4",
					],
				});
				await ours.close();
			});

			for (const firstWrite of [
				"an append",
				"an append after an in-place redaction",
				"a rewrite",
				"an append after a switch",
			] as const) {
				it(`leaves the journal as replaced when its first write after the open, ${firstWrite}, is refused, taking in and reading nothing of it`, async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const storage = await db.open({ lease: STILL });
					const dir = path.join(db.dir.path(), "sessions", "-project-");
					const fileA = path.join(dir, `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
					const fileB = path.join(dir, `2026-12-25T00-00-00-000Z_${OTHER_ID}.jsonl`);
					await storage.writeText(fileA, transcript(ID, "/project"));
					await storage.writeText(fileB, transcript(OTHER_ID, "/project"));
					await storage.drain();
					const ours = closedAfter(await SessionManager.open(fileA, dir, storage, { suppressBreadcrumb: true }));
					const observed = observe(ours);
					await ours.claimOpenedSession();
					// Unit S (5.1, C3): a load pins the revision it read, whether the open or a switch made it. The older
					// build appends before this session's first write, so the store refuses that write against the pin, and
					// the session leaves the journal as `replaced` at once: E9's recovery, which reads the journal and takes
					// its turns in, does not run, and the journal keeps what the older build wrote. The session's later
					// writes land in the sibling, so the older build's later appends refuse none of them. The arms hold S's
					// outcome of the E9 assertions that five rows above make for a race before the first write; each of
					// those rows now writes once first and names its assertions here: "an append" for "takes in the journal
					// before it moves off as contested ...", "stays on its journal ..." and session A of "counts no
					// recovery ..."; "an append after an in-place redaction" for "reconciles the journal it left ..."; "a
					// rewrite" for session A of "counts refused recoveries ..."; "an append after a switch" for session B
					// of the last two. In that arm no claim is taken at the switch, so the session leaves at its first
					// write's claim, whose check finds the pinned read gone (5.1), before the store could refuse the write.
					const switched = firstWrite === "an append after a switch";
					if (switched) await ours.setSessionFile(fileB);
					const file = switched ? fileB : fileA;
					const redacted = firstWrite === "an append after an in-place redaction";
					if (redacted)
						ours.updateEntryBody("r1", entry => {
							if (entry.type === "message" && entry.message.role === "toolResult")
								entry.message.content = [{ type: "text", text: REDACTED }];
						});
					const { reads } = failReads(storage, file, () => undefined);
					const flushes: string[] = [];
					for (let episode = 1; episode <= 4; episode++) {
						await appendAsOlderBuild(db, file, racingTurn(episode));
						if (episode === 1 && firstWrite === "a rewrite") flushes.push(await outcomeOf(ours.rewriteEntries()));
						ours.appendMessage(userTurn(`mine ${episode}`));
						flushes.push(await outcomeOf(ours.flush()));
					}

					const sibling = ours.getSessionFile() ?? "";
					const request = nextRequest(ours);
					const left = journal((await db.row(file))?.content ?? "");
					const moved = journal((await db.row(sibling))?.content ?? "");
					const body = (text: string) => ({ revoked: text.includes(REVOKED), redacted: text.includes(REDACTED) });
					expect({
						flushes,
						reads: reads(),
						...observed,
						newSession: ours.getSessionId() !== ID && ours.getSessionId() !== OTHER_ID,
						request: { ...body(request), notice: request.includes(NOTICE) },
						left: { ...left, toolBody: body(left.toolBody) },
						moved: { ...moved, toolBody: body(moved.toolBody) },
					}).toEqual({
						flushes: Array(firstWrite === "a rewrite" ? 5 : 4).fill("resolved"),
						reads: 0,
						notices: [{ reason: "replaced", from: file, to: sibling }],
						errors: [],
						newSession: true,
						request: { revoked: !redacted, redacted, notice: false },
						left: {
							sessionId: switched ? OTHER_ID : ID,
							toolBody: { revoked: true, redacted: false },
							turns: ["run the probe", "racing turn 1", "racing turn 2", "racing turn 3", "racing turn 4"],
						},
						moved: {
							sessionId: ours.getSessionId(),
							toolBody: { revoked: !redacted, redacted },
							turns: ["run the probe", "mine 1", "mine 2", "mine 3", "mine 4"],
						},
					});
					expect(sibling).not.toBe(file);
					await ours.close();
				});
			}

			it("marks the journal unread when the store cannot say what it holds, so the next write reads it", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, file, ours, observed } = await prunedSession(db);
				// The store's reload of this journal's index entry fails: the recovery read nothing it could trust.
				const refresh = storage.refresh.bind(storage);
				const failing = { reload: true };
				storage.refresh = async (...args: Parameters<typeof storage.refresh>) => {
					if (failing.reload && args[0]?.paths?.includes(file)) throw new Error(CONNECTION_RESET);
					return refresh(...args);
				};
				const { reads } = failReads(storage, file, () => undefined);

				ours.appendMessage(userTurn("mine during the failure"));
				const refused = await outcomeOf(ours.flush());
				const held = { refused, reads: reads(), sessionFile: ours.getSessionFile() };

				// The next write reads the journal before it states a size again, and takes the prune in.
				failing.reload = false;
				ours.appendMessage(userTurn("mine after the failure"));
				const flushed = await outcomeOf(ours.flush());

				const request = nextRequest(ours);
				const stored = journal((await db.row(file))?.content ?? "");
				expect({
					held,
					flushed,
					readsAfter: reads() > 0,
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					notices: observed.notices.map(notice => notice.reason),
					revokedInRequest: request.includes(REVOKED),
					noticeInRequest: request.includes(NOTICE),
					turns: stored.turns,
				}).toEqual({
					held: { refused: `Error: ${CONNECTION_RESET}`, reads: 0, sessionFile: file },
					flushed: "resolved",
					readsAfter: true,
					sessionId: ID,
					sessionFile: file,
					notices: [],
					revokedInRequest: false,
					noticeInRequest: true,
					turns: ["run the probe", "mine before the prune", "mine during the failure", "mine after the failure"],
				});
				await ours.close();
			});

			it("counts no recovery of a journal against the session that replaces it at the same path", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const file = path.join(dir, `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				await storage.writeText(file, transcript(ID, "/project"));
				await storage.drain();
				const writer = { url: db.dsn, table: db.table, adapter };
				const ours = closedAfter(await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true }));
				const observed = observe(ours);
				await ours.claimOpenedSession();
				// Unit S (5.1, C3): a load pins the revision it read, and the store refuses the first write after it when
				// another writer committed in between; the session then leaves the journal as `replaced`, merging nothing.
				// This row tests E9's recovery, which S keeps for every later refusal, so the session writes once first, as
				// `prunedSession` does: that write lands and releases the pin. Every assertion below is E9's; `turns` gains
				// B's first turn. For a race before A's first write, A leaves at that write and no recovery is counted: the
				// arm "an append" of the row "leaves the journal as replaced ..." below asserts S's outcome of `left`
				// (resolved, a sibling, one `replaced` notice). B is opened by `setSessionFile`, whose load pins B's read
				// too: the arm "an append after a switch" asserts S's outcome of `flushed`, `sessionId`, `sessionFile`,
				// `notices` and `turns` for a race before B's first write.
				ours.appendMessage(userTurn("mine before the race"));
				await ours.flush();

				// Three writes of session A, each refused by the older build's append and recovered — the recovery
				// reads the journal whole — whose own publish then fails: three recoveries counted against A.
				const writeLinesAtomic = storage.writeLinesAtomic?.bind(storage);
				const writeTextAtomic = storage.writeTextAtomic.bind(storage);
				const failing = { publish: true };
				storage.writeTextAtomic = async (target: string, ...rest: unknown[]) => {
					if (failing.publish && target === file) throw new Error("the store could not write");
					return Reflect.apply(writeTextAtomic, storage, [target, ...rest]);
				};
				if (writeLinesAtomic)
					storage.writeLinesAtomic = async (target: string, ...rest: unknown[]) => {
						if (failing.publish && target === file) throw new Error("the store could not write");
						return Reflect.apply(writeLinesAtomic, storage, [target, ...rest]);
					};
				const episodes: string[] = [];
				for (let episode = 1; episode <= 3; episode++) {
					await foreignWrite({ ...writer, op: "append", file, line: racingTurn(episode).trimEnd() });
					ours.appendMessage(userTurn(`mine in A ${episode}`));
					episodes.push(await outcomeOf(ours.flush()));
				}
				failing.publish = false;
				const left = {
					episodes: episodes.length,
					sessionFile: ours.getSessionFile(),
					notices: observed.notices.length,
				};

				// Another process puts session B at that same path, and this manager opens B there.
				await foreignWrite({ ...writer, op: "replace", file, text: transcript(OTHER_ID, "/project") });
				await storage.refresh({ paths: [file] });
				await ours.setSessionFile(file);
				await ours.claimOpenedSession();
				// Unit S: the load of B pins B's read as well; B's first write lands and releases that pin, so the refused
				// write below is E9's recovery, as for A. That landed write does not reset the count of A's recoveries:
				// the count stays A's because it is kept per session, which is what this row asserts.
				ours.appendMessage(userTurn("mine in B before the race"));
				await ours.flush();
				await foreignWrite({ ...writer, op: "append", file, line: racingTurn(99).trimEnd() });
				ours.appendMessage(userTurn("mine in B"));
				const flushed = await outcomeOf(ours.flush());

				const stored = journal((await db.row(file))?.content ?? "");
				expect({
					left,
					flushed,
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					notices: observed.notices.map(notice => notice.reason),
					turns: stored.turns,
				}).toEqual({
					left: { episodes: 3, sessionFile: file, notices: 0 },
					flushed: "resolved",
					sessionId: OTHER_ID,
					sessionFile: file,
					notices: [],
					turns: ["run the probe", "mine in B before the race", "racing turn 99", "mine in B"],
				});
				await ours.close();
			});

			it("counts refused recoveries against the journal they belong to: a session the manager switched to recovers in place", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const storage = await db.open({ lease: STILL });
				const dir = path.join(db.dir.path(), "sessions", "-project-");
				const fileA = path.join(dir, `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
				const fileB = path.join(dir, `2026-12-25T00-00-00-000Z_${OTHER_ID}.jsonl`);
				await storage.writeText(fileA, transcript(ID, "/project"));
				await storage.writeText(fileB, transcript(OTHER_ID, "/project"));
				await storage.drain();
				const writer = { url: db.dsn, table: db.table, adapter };
				const ours = closedAfter(await SessionManager.open(fileA, dir, storage, { suppressBreadcrumb: true }));
				const observed = observe(ours);
				await ours.claimOpenedSession();
				// Unit S (5.1, C3): a load pins the revision it read, and the store refuses the first write after it when
				// another writer committed in between; the session then leaves the journal as `replaced`, merging nothing.
				// This row tests E9's recovery, which S keeps for every later refusal, so the session writes once first, as
				// `prunedSession` does: that write lands and releases the pin. Every assertion below is E9's; `turns` gains
				// B's first turn. For a race before A's first write, A leaves at that write: the arm "a rewrite" of the row
				// "leaves the journal as replaced ..." below asserts S's outcome of `left` (the rewrite resolves, in a
				// sibling, with one `replaced` notice, where E9 makes three refused recoveries). The arm "an append after a
				// switch" asserts S's outcome of `switched` (its `left.sessionId`), `flushed`, `sessionId`, `sessionFile`,
				// `notices` and `turns` for a race before B's first write.
				ours.appendMessage(userTurn("mine before the race"));
				await ours.flush();

				// Three rewrites of session A, each refused and recovered, whose recovery's own publish another process
				// refuses while that recovery reads, and whose reads after that fail: three recoveries of A that published
				// nothing, as the case above has one.
				let racing = 0;
				let read = 0;
				let journalRead = fileA;
				failReads(
					storage,
					fileA,
					() => (journalRead === fileA && read >= 1 ? new Error(CONNECTION_RESET) : undefined),
					{
						afterRead: async () => {
							if (journalRead !== fileA || ++read > 1) return;
							await foreignWrite({ ...writer, op: "append", file: fileA, line: racingTurn(++racing).trimEnd() });
						},
					},
				);
				const episodes: string[] = [];
				for (let episode = 1; episode <= 3; episode++) {
					read = 0;
					await foreignWrite({ ...writer, op: "append", file: fileA, line: racingTurn(++racing).trimEnd() });
					episodes.push(await outcomeOf(ours.rewriteEntries()));
				}
				journalRead = "";
				const left = { episodes, sessionFile: ours.getSessionFile(), notices: observed.notices.length };

				// The manager switches to session B, which another process then appends to once.
				await ours.setSessionFile(fileB);
				const switched = ours.getSessionId();
				// Unit S: the load of B pins B's read as well. No claim is taken at the switch: B's first write takes it,
				// the claim's check finds the read still held, and the write lands and releases the pin, so the refused
				// write below is E9's recovery.
				ours.appendMessage(userTurn("mine in B before the race"));
				await ours.flush();
				await foreignWrite({ ...writer, op: "append", file: fileB, line: racingTurn(99).trimEnd() });
				ours.appendMessage(userTurn("mine in B"));
				const flushed = await outcomeOf(ours.flush());

				const stored = journal((await db.row(fileB))?.content ?? "");
				expect({
					left,
					switched,
					flushed,
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					notices: observed.notices.map(notice => notice.reason),
					turns: stored.turns,
				}).toEqual({
					left: { episodes: [REFUSED, REFUSED, REFUSED], sessionFile: fileA, notices: 0 },
					switched: OTHER_ID,
					flushed: "resolved",
					sessionId: OTHER_ID,
					sessionFile: fileB,
					notices: [],
					turns: ["run the probe", "mine in B before the race", "racing turn 99", "mine in B"],
				});
				await ours.close();
			});

			it("reports a recovery's refused publish whose own recovery cannot read the journal, instead of taking it over silently", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, file, ours, observed } = await prunedSession(db);
				// The first read completes; the older build then appends again, so the recovery's publish, stated against
				// the size that read found, is refused, and the next four reads fail: the three of that refusal's recovery
				// and the publish's read-back of what landed. A read after those would succeed.
				const { reads } = failReads(
					storage,
					file,
					read => (read >= 2 && read <= 5 ? new Error(CONNECTION_RESET) : undefined),
					{
						afterRead: async read => {
							if (read !== 1) return;
							const turn = { type: "message", id: "older2", parentId: null, timestamp: TIMESTAMP };
							await appendAsOlderBuild(
								db,
								file,
								`${JSON.stringify({ ...turn, message: userTurn("the older build's second turn") })}\n`,
							);
						},
					},
				);

				ours.appendMessage(userTurn("mine after the prune"));
				const flushed = await outcomeOf(ours.flush());

				expect({
					flushed,
					reads: reads(),
					sessionId: ours.getSessionId(),
					sessionFile: ours.getSessionFile(),
					...observed,
				}).toEqual({
					flushed: REFUSED,
					reads: 5,
					sessionId: ID,
					sessionFile: file,
					notices: [],
					errors: [REFUSED],
				});
				await ours.close().catch(() => undefined);
			});
		},
	);
}
