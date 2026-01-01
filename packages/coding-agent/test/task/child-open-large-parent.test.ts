/**
 * A new subagent's session open under a large parent on PostgreSQL (INFRA-3570).
 *
 * The parent is a stored transcript of many entries (tool results and compactions), open and claimed by a live
 * `SessionManager` on the same store, as an inline parent subagent's is. The child is spawned the way the task tool
 * spawns it (`runSubprocess`, inline, its transcript under the parent's artifacts directory). The probe measures the
 * child's open over a window that holds the whole `sessionOpenMs` span of the launch timing: from the spawn's start to
 * the launch's first read of the child manager's session id, which it makes as it stamps the span's end
 * (`sessionOpenedAt`, executor.ts). Over the window: its wall time, the process CPU, the longest event-loop block,
 * and the statements and bytes the store's client sent and read meanwhile. A statement counts when it is sent, so
 * one the server ends with an error, a timeout or a cancel counts as one that answers does; what came back of it,
 * an answer or an error's message, adds its bytes.
 *
 * The first row: what a new child needs from the store is its own key's index row, the lease of the parent's tree it
 * writes under, and the write of its header (three transactions). Its open reads no byte of the parent's transcript,
 * sends no statement that names the parent, parses none of the parent's cold-entry records and runs no full
 * collection, whatever the parent's size, also while the parent waits to resend an append the store refused. A
 * statement names the parent when it carries the parent's transcript key, its root's, or a key under the parent's
 * artifacts directory that is not the child's own; or when it carries the session id of the parent or of its root
 * and is not the tree lease's own statement. A statement carries a value either as a bound parameter or written
 * into its own text, since a read keyed by a literal reads the same rows as one that binds it; in the text, every
 * key of the tree holds the parent's or the root's id, so the id is what is looked for, once the child's own keys
 * are taken out of the text. The lease is told by what the statement is — on the lease table or its holder table
 * and on no other table of the store — never by the id it names, so a read of a session's rows or of its id index
 * counts even where the lease is keyed by that same id (the parent that is itself the root), and the lease's fence
 * and heartbeat, which write the id into their text, stay lease statements. The window's bytes sent bound the
 * child's own writes (its header): the parent's resend, which the child's landed write starts
 * (`SessionManager.#storeAccepted`), runs beside the window's end, and the second row bounds it. A control in the
 * same case shows the counter does see the parent's bytes when the parent's own open reads them.
 *
 * The second row: that resend sends the refused entry, not the parent's whole transcript, and reads nothing of it
 * back, over the whole spawn and the store's drain after it, and no other statement over that span names the parent:
 * a read the launch makes after the open's window, which no window bound sees, fails it. Both rows show the refused
 * append was still pending when the spawn started and landed by the drain after it.
 *
 * The third row is the counter's own control, under a parent that is the root of its tree: a read of the parent's
 * transcript keyed only by that session id, planted inside the window, is counted as a parent read, while the
 * lease's statements, which name the same id, are not. The fourth row plants the same read made to fail after its
 * scan, and it counts all the same. The fifth row plants it as the statement after the window's end: the window
 * does not hold it, and the spawn's counter does. The sixth row plants, inside the window, the same read with the
 * id bound (the control), the same read with the id written into its text and nothing bound, a read of the
 * parent's rows by its key written into the text, and that read of the child's own key, which names no parent:
 * each of the first three counts once, the last does not.
 *
 * PostgreSQL only, when `OMP_TEST_SQL_POSTGRES_URL` names a database. A check that provides PostgreSQL sets
 * `OMP_TEST_SQL_POSTGRES_REQUIRED=1` (sami-checks' ts-small job), under which a missing URL fails the file rather than
 * skips it.
 * Probe mode (`CHILD_OPEN_PROBE=1`) prints one `CHILD-OPEN-ROW` line per size: `CHILD_OPEN_SIZES` (comma-separated
 * `<entries>x<tool result bytes>`), `CHILD_OPEN_PROFILE=1` (a JavaScriptCore sampling profile of the largest size's
 * spawn), `CHILD_OPEN_COMPACT_EVERY`, `CHILD_OPEN_OTHER_ROWS`, `CHILD_OPEN_SIBLINGS`, `CHILD_OPEN_NESTED` and
 * `CHILD_OPEN_REFUSED_PARENT` (see {@link ParentShape}).
 */
import { profile as jscProfile } from "bun:jsc";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, SESSION_FILE_EXTENSION } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { artifactKey } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { getAgentDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { openLeaseDb, reserveWrapped } from "../session/sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const REQUIRED = process.env.OMP_TEST_SQL_POSTGRES_REQUIRED === "1";
const PROBE = process.env.CHILD_OPEN_PROBE === "1";
const PROFILE = process.env.CHILD_OPEN_PROFILE === "1";

/** The parent's transcript and what the table holds beside it. */
interface ParentShape {
	entries: number;
	/** Bytes of each tool result's text; a quarter of the entries are tool results. */
	toolResultBytes: number;
	/** A compaction every this many entries; 0 for none, so the parent's open holds its whole history. */
	compactEvery: number;
	/** Rows of other sessions in the same directory (other roots'). */
	otherRows: number;
	/** Sibling subagent transcripts already under the parent's artifacts directory. */
	siblings: number;
	/** The parent is itself a subagent of a root session of the same size, as an inline parent subagent is. */
	nested: boolean;
	/** The store refused the parent's last append (25P03), so the parent waits for a write to land on the store. */
	refusedParentWrite?: boolean;
	/**
	 * The test sends, at the child's open and through the measured client, a read of the parent's transcript keyed
	 * only by its session id: a server-side count of its records found through the transcript index, which answers
	 * the count ("answers", the third row) or ends with an error after its scan ("errors", the fourth row). The
	 * rows' known parent read, which the counter must attribute.
	 */
	plantIdScan?: "answers" | "errors";
	/**
	 * The planted read goes as the statement after the window's end, while the launch runs on (the fifth row),
	 * not at the child's open.
	 */
	plantAfterWindow?: boolean;
	/**
	 * The test sends, at the child's open and through the measured client, four reads one after another (the sixth
	 * row): the third row's read with the parent's id bound, the same read with the id written into its text and
	 * nothing bound, a server-side count of the parent's records found by its key written into the text, and that
	 * count of the child's own key's records. The counter must name the first three, and not the last.
	 */
	plantText?: boolean;
}

/** One of the sixth row's planted reads (`plantText`): the parent reads the counter named it, and what it counted. */
interface Planted {
	plant: string;
	/** Parent reads the counter added as the statement was sent, before any other statement could count. */
	parentMessages: number;
	/** The records the read counted on the server. */
	records: number;
}

/** What the store's client sent and read. */
interface Counter {
	/** `unsafe()` calls: one message each. */
	messages: number;
	/** Bytes of the strings and byte arrays the answers held. */
	bytes: number;
	/** Bytes of the string and byte-array values the messages sent: a whole rewrite of a transcript sends all of it. */
	sentBytes: number;
	/** Messages that name the parent's session (see `classify` in `spawnUnder`), but for its resend's. */
	parentMessages: number;
	/** Bytes of the answers to those messages. */
	parentBytes: number;
	/** Bytes those messages sent. */
	parentSentBytes: number;
	/** Messages naming the parent whose values carry the entry the store refused it: its resend. */
	resendMessages: number;
	/** Bytes of their answers. */
	resendBytes: number;
	/** Bytes they sent: a resend of the parent's whole transcript sends all of it. */
	resendSentBytes: number;
	/**
	 * Messages on the tree's lease tables alone that name a tree session's id: the lease's own statements, which
	 * name the parent's id where the parent is the root, and read nothing of its transcript.
	 */
	leaseMessages: number;
	/** Cold-entry records parsed back (`ColdEntryStore.parse`), and their bytes. */
	coldRecords: number;
	coldBytes: number;
	/** Full collections asked for on the main thread (`Bun.gc(true)`); `null` when `Bun.gc` could not be watched. */
	fullCollections: number | null;
	/** The messages' first characters, kept only for the child's open. */
	queries?: string[];
}

function newCounter(): Counter {
	return {
		messages: 0,
		bytes: 0,
		sentBytes: 0,
		parentMessages: 0,
		parentBytes: 0,
		parentSentBytes: 0,
		resendMessages: 0,
		resendBytes: 0,
		resendSentBytes: 0,
		leaseMessages: 0,
		coldRecords: 0,
		coldBytes: 0,
		fullCollections: 0,
	};
}

/** Bytes of the strings and byte arrays in `value`, at any depth: an answer's, or a statement's bound values. */
function answerBytes(value: unknown): number {
	if (typeof value === "string") return Buffer.byteLength(value, "utf8");
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
	if (Array.isArray(value)) {
		let sum = 0;
		for (const item of value) sum += answerBytes(item);
		return sum;
	}
	if (typeof value === "object" && value !== null) {
		let sum = 0;
		for (const item of Object.values(value)) sum += answerBytes(item);
		return sum;
	}
	return 0;
}

/** The start of every write transaction's first message: the write opening. */
const WRITE_OPENING = /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE\b/;

/** A PostgreSQL error as Bun.SQL reports one the server sent: 25P03, which ends the connection. */
function injected25P03(): Error {
	return Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "25P03",
		severity: "FATAL",
	});
}

/** What a statement is to the parent: its resend, another statement that names it, the tree lease's, or none of those. */
type Naming = "resend" | "parent" | "lease" | undefined;

/**
 * `client`, every message of which (pooled, in a transaction, on a reserved connection) adds to `counter.current`,
 * as `classify` names it, when it is sent: a statement the server ends with an error, a timeout or a cancel did its
 * work all the same, so it counts as one that answers does. While `fault.left` is above 0, each write transaction
 * fails as if the server ended it (25P03): the message holding its opening fails unsent when it also holds its
 * `COMMIT`, else the opening runs and the next statement fails unsent.
 */
function countingClient(
	client: SqlSessionStorageClient,
	counter: { current: Counter },
	classify: (query: string, values: unknown[] | undefined) => Naming,
	fault: { left: number },
): SqlSessionStorageClient {
	const count = async (send: () => Promise<SqlSessionStorageResult>, query: string, values: unknown[] | undefined) => {
		const into = counter.current;
		into.messages++;
		// A bound parameter's bytes, a byte array's as well as a string's: a binary parameter sends its bytes too.
		let sent = 0;
		for (const value of values ?? []) sent += answerBytes(value);
		into.sentBytes += sent;
		into.queries?.push(query.replace(/\s+/g, " ").slice(0, 140));
		const naming = classify(query, values);
		if (naming === "resend") {
			into.resendMessages++;
			into.resendSentBytes += sent;
		} else if (naming === "parent") {
			into.parentMessages++;
			into.parentSentBytes += sent;
		} else if (naming === "lease") {
			into.leaseMessages++;
		}
		// What came back, an answer's bytes or an error's message, adds to the same window's counter.
		const received = (bytes: number) => {
			into.bytes += bytes;
			if (naming === "resend") into.resendBytes += bytes;
			else if (naming === "parent") into.parentBytes += bytes;
		};
		let answer: SqlSessionStorageResult;
		try {
			answer = await send();
		} catch (err) {
			received(Buffer.byteLength(err instanceof Error ? err.message : String(err), "utf8"));
			throw err;
		}
		received(answerBytes(answer));
		return answer;
	};
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let failNext = false;
		return {
			unsafe: async (query, values) => {
				if (failNext) {
					failNext = false;
					throw injected25P03();
				}
				if (fault.left > 0 && WRITE_OPENING.test(query)) {
					fault.left--;
					if (/;\s*COMMIT\s*$/.test(query)) throw injected25P03();
					failNext = true;
				}
				return count(() => connection.unsafe(query, values), query, values);
			},
		};
	};
	return {
		options: client.options,
		unsafe: (query, values) => count(() => client.unsafe(query, values), query, values),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

/** A stored transcript of `shape`'s entries under session id `id`. */
function* parentTranscript(id: string, cwd: string, shape: ParentShape): Generator<string> {
	const { entries, toolResultBytes, compactEvery } = shape;
	const timestamp = "2026-12-29T00:00:00.000Z";
	yield `${JSON.stringify({ type: "session", version: 3, id, timestamp, cwd })}\n`;
	const filler = "x".repeat(Math.max(16, toolResultBytes));
	let parentId: string | null = null;
	let chunk = "";
	for (let n = 0; n < entries; n++) {
		const entryId = `e${n.toString(36)}`;
		let entry: Record<string, unknown>;
		const step = n % 4;
		if (compactEvery > 0 && n % compactEvery === compactEvery - 1) {
			entry = {
				type: "compaction",
				id: entryId,
				parentId,
				timestamp,
				summary: `summary through ${n}`,
				firstKeptEntryId: `e${(n - 200).toString(36)}`,
				tokensBefore: 200_000,
			};
		} else if (step === 0) {
			entry = {
				type: "message",
				id: entryId,
				parentId,
				timestamp,
				message: { role: "user", content: `turn ${n} ${filler.slice(0, 64)}`, timestamp: n },
			};
		} else if (step === 1) {
			entry = {
				type: "message",
				id: entryId,
				parentId,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: `c${n}`, name: "read", arguments: { path: `/f/${n}` } }],
					api: "mock",
					provider: "mock",
					model: "mock",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0 } },
					stopReason: "toolUse",
					timestamp: n,
				},
			};
		} else if (step === 2) {
			entry = {
				type: "message",
				id: entryId,
				parentId,
				timestamp,
				message: {
					role: "toolResult",
					toolCallId: `c${n - 1}`,
					toolName: "read",
					content: [{ type: "text", text: filler }],
					isError: false,
					timestamp: n,
				},
			};
		} else {
			entry = {
				type: "message",
				id: entryId,
				parentId,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: `answer ${n} ${filler.slice(0, 128)}` }],
					api: "mock",
					provider: "mock",
					model: "mock",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0 } },
					stopReason: "stop",
					timestamp: n,
				},
			};
		}
		parentId = entryId;
		chunk += `${JSON.stringify(entry)}\n`;
		if (chunk.length >= 4 * 1024 * 1024) {
			yield chunk;
			chunk = "";
		}
	}
	if (chunk) yield chunk;
}

/** What one spawn under a parent of one size measured. */
interface Row {
	entries: number;
	parentBytes: number;
	/** What the parent's own open read: its bytes show the parent was read before the child's spawn. */
	parentOpen: Counter;
	/** The child's transcript key, composed as the launch composes it (`artifactKey`, executor.ts). */
	childFile: string;
	/** The key the launch's own open of this parent's child named: the measured key, or none. */
	openedChild: string | undefined;
	/** The window closed where the launch stamps the end of `sessionOpenMs`, not at the spawn's end. */
	closedAtSessionId: boolean;
	/** Refusals the parent's queued append spent of the four injected; 0 when the shape injects none. */
	refusalsSpent: number;
	/** The refused append was still absent from the store when the spawn started. */
	refusedPendingBeforeSpawn: boolean | undefined;
	/** It was on the store after the spawn and the store's drain. */
	refusedLandedAfterSpawn: boolean | undefined;
	/** The parent's records the planted scan counted (`plantIdScan`); undefined when the shape plants none. */
	plantedRecords: number | undefined;
	/** The sixth row's planted reads (`plantText`), in the order sent; undefined when the shape plants none. */
	planted: Planted[] | undefined;
	openMs: number;
	openCpuMs: number;
	maxBlockMs: number;
	open: Counter;
	spawn: Counter;
	sessionOpenMs: number | undefined;
	exitCode: number;
	error?: string;
	profile?: string;
}

// A check that provides PostgreSQL says so: there a missing URL fails this file rather than skipping it, so
// the check cannot read a pass on a file that ran nothing (sami-checks' ts-small job, sc.py TS_SMALL_POSTGRES).
describe.skipIf(!REQUIRED || !!URL_ENV)("the PostgreSQL this check provides", () => {
	it("names a database in OMP_TEST_SQL_POSTGRES_URL", () => {
		expect(URL_ENV ?? "").not.toBe("");
	});
});

/** Spawns made so far, so each one's parent, root and child have their own ids. */
let spawns = 0;
/** The parent's append the store refuses: its text marks the statements of the resend that writes it. */
const REFUSED = "refused turn";

describe.skipIf(!URL_ENV)("a new subagent's open under a large parent on PostgreSQL", () => {
	let agentDir: string;
	let temp: TempDir;
	const source = "test/child-open-large-parent";

	beforeEach(() => {
		agentDir = getAgentDir();
		temp = TempDir.createSync("@omp-child-open-");
		setAgentDir(temp.join("agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(source);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(source);
		setAgentDir(agentDir);
		temp.removeSync();
	});

	async function spawnUnder(shape: ParentShape, profile = false): Promise<Row> {
		const { entries, nested } = shape;
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const cwd = temp.path();
		// Each spawn its own parent, root and child, whatever their sizes: a spawned id stays registered for
		// the rest of the test, and two sizes of the probe may hold the same entry count.
		const run = ++spawns;
		const mark = `${entries.toString(16).padStart(8, "0")}${run.toString(16).padStart(4, "0")}`;
		const sessionsDir = path.join(temp.path(), "sessions");
		const rootId = `01a2a555-9126-7000-9000-${mark}`;
		const rootStem = path.join(sessionsDir, `2026-12-29T00-00-00-000Z_${rootId}`);
		const rootFile = `${rootStem}.jsonl`;
		const parentId = `01a2a555-9126-7000-8000-${mark}`;
		const parentStem = nested
			? path.join(rootStem, `Parent${entries}r${run}`)
			: path.join(sessionsDir, `2026-12-29T00-00-00-000Z_${parentId}`);
		const parentFile = `${parentStem}.jsonl`;
		const childId = `ChildOpen${entries}r${run}`;
		// The child's key as the launch composes it (executor.ts, `artifactKey` on the store it is given): on a
		// store that keeps keys as given, `path.join` would file a `./` or `nested/..` parent's child under
		// another key's. Assigned once the store exists, before any statement of the child's.
		const childStem = `${parentStem}${path.sep}${childId}`;
		let childFile = "";
		// The transcripts' bytes, written by a store that claims nothing (as an older build writes).
		let parentBytes = 0;
		{
			const writerStore = await db.open({ claims: false });
			const transcripts: Array<[file: string, id: string]> = nested ? [[rootFile, rootId]] : [];
			transcripts.push([parentFile, parentId]);
			for (const [file, id] of transcripts) {
				const writer = writerStore.openWriter(file);
				for (const chunk of parentTranscript(id, cwd, shape)) {
					if (file === parentFile) parentBytes += Buffer.byteLength(chunk, "utf8");
					await writer.append(chunk);
				}
				await writer.close();
			}
			await writerStore.drain();
		}
		// Rows the child's open has no need of: other sessions in the same directory, and siblings under the parent.
		if (shape.otherRows > 0) {
			await db.sql(
				`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) SELECT @1 || g || '.jsonl', '', 0, 0 FROM generate_series(1, @2::int) AS g`,
				[path.join(sessionsDir, "2026-12-28T00-00-00-000Z_other-"), shape.otherRows],
			);
		}
		if (shape.siblings > 0) {
			await db.sql(
				`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) SELECT @1 || g || '.jsonl', '', 0, 0 FROM generate_series(1, @2::int) AS g`,
				[path.join(parentStem, "Sibling"), shape.siblings],
			);
		}
		const counter = { current: newCounter() };
		const fault = { left: 0 };
		// The child's own keys: its transcript, the staging keys of its writes (`<key>#staging-...`) and its
		// own artifacts directory. A key of the parent's directory that is none of those is the parent's.
		const childOwn = (value: string) =>
			value === childFile || value.startsWith(`${childFile}#`) || value.startsWith(`${childStem}${path.sep}`);
		// The parent's refused entry, in a statement's values: the resend that writes it, or any rewrite that
		// carries it, the parent's whole transcript included.
		const carriesRefused = (values: unknown[] | undefined) =>
			(values ?? []).some(
				value =>
					(typeof value === "string" && value.includes(REFUSED)) ||
					(value instanceof Uint8Array &&
						Buffer.from(value.buffer, value.byteOffset, value.byteLength).includes(REFUSED)),
			);
		// A statement names the parent when a value of it is the parent's transcript key, the root's (nested), or a
		// key under the parent's artifacts directory that is not the child's own; or when a value is the session
		// id of the parent, or of its root (nested), and the statement is not the tree lease's. A value counts
		// bound or written into the statement's text: a read keyed by a literal reads what one that binds the
		// value reads. In the text the ids are looked for, since every key of the tree holds one (the parent's
		// and its siblings' hold the parent's id or the root's, and the root's its own), once the child's own keys
		// are taken out of the text. A lease statement is told by what it is, never by the id it names: it is on
		// the lease table or its holder table and on no other table of the store. The child's open names the
		// tree's id in its lease (the root's, which is the parent's where the parent is the root), bound or, in
		// its fence and heartbeat, written into the text; a statement that names that id and reads the
		// transcripts (the session table, its parts, blobs or references) or finds them by id in their index
		// (`_ids`) is a read of that session, root or nested.
		const parentKeys = new Set(nested ? [parentFile, rootFile] : [parentFile]);
		const treeIds = new Set(nested ? [parentId, rootId] : [parentId]);
		const storeTables = new RegExp(`\\b${db.table}(?:_[a-z_]+)?\\b`, "g");
		const leaseTables = new Set([db.leaseTable, `${db.leaseTable}_holder`]);
		const leaseOnly = (query: string) => {
			const named = query.match(storeTables) ?? [];
			return named.length > 0 && named.every(table => leaseTables.has(table));
		};
		const idInText = (query: string) => {
			const text = query.replaceAll(childFile, "").replaceAll(`${childStem}${path.sep}`, "");
			return [...treeIds].some(id => text.includes(id));
		};
		const classify = (query: string, values: unknown[] | undefined): Naming => {
			const strings = (values ?? []).filter((value): value is string => typeof value === "string");
			const byKey = strings.some(
				value => parentKeys.has(value) || (value.startsWith(`${parentStem}${path.sep}`) && !childOwn(value)),
			);
			const byId = strings.some(value => treeIds.has(value)) || idInText(query);
			if (byKey || (byId && !leaseOnly(query))) return carriesRefused(values) ? "resend" : "parent";
			return byId ? "lease" : undefined;
		};
		// Whether the parent's refused append is on the store, read by the fixture's own connection and counted
		// on the server: a read of the 45 MB row here would move nothing the row measures, but would copy it.
		const refusedOnStore = async (): Promise<boolean> => {
			const [row] = await db.sql(
				`SELECT (SELECT count(*) FROM ${db.table} WHERE path = @1 AND position(@2 in content) > 0)
				 + (SELECT count(*) FROM ${db.table}_parts WHERE path = @1 AND position(@2 in content) > 0)
				 AS found`,
				[parentFile, REFUSED],
			);
			return Number(row?.found ?? 0) > 0;
		};
		// Loaded by scope, as a process's store is: each open reads the keys it names.
		let measured: SqlSessionStorageClient | undefined;
		const storage = await db.open({
			load: false,
			wrap: client => {
				measured = countingClient(client, counter, classify, fault);
				return measured;
			},
		});
		// A server-side count of a session's records: the lines of its rows in the session table and its parts,
		// found by its session id through the transcript index (`idScan`) or by its key (`keyScan`), each given as
		// the statement's text holds it, a bound parameter (`$1`) or a literal.
		const lineCount = (count: string, rows: string) =>
			`SELECT ${count} AS records FROM (${rows}) j
			CROSS JOIN LATERAL regexp_split_to_table(j.content, chr(10)) r(line) WHERE length(r.line) > 0`;
		const idScan = (count: string, sid: string) =>
			lineCount(
				count,
				`SELECT t.content FROM ${db.table} t JOIN ${db.table}_ids i ON i.path = t.path WHERE i.session_id = ${sid}
				UNION ALL
				SELECT p.content FROM ${db.table}_parts p JOIN ${db.table}_ids i ON i.path = p.path WHERE i.session_id = ${sid}`,
			);
		const keyScan = (key: string) =>
			lineCount(
				"count(*)::integer",
				`SELECT content FROM ${db.table} WHERE path = ${key}
				UNION ALL
				SELECT content FROM ${db.table}_parts WHERE path = ${key}`,
			);
		const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
		// The known parent read of the third to fifth rows (`plantIdScan`): the parent's records counted on the
		// server, found by its session id alone through the transcript index, so the one value it binds is that id.
		// "answers" returns the count; "errors" casts the count, with a word after it, to an integer, so the server
		// scans the whole transcript and then ends the statement with an error that holds the count.
		const plantIdScan = async (mode: "answers" | "errors"): Promise<number> => {
			if (!measured) throw new Error("no measured client to send the planted scan through");
			const count = mode === "answers" ? "count(*)::integer" : "(count(*)::text || ' records')::integer";
			const scan = measured.unsafe(idScan(count, "$1"), [parentId]);
			if (mode === "answers") {
				const [row] = (await scan) as Array<{ records?: number }>;
				return Number(row?.records ?? 0);
			}
			const error = await scan.then(
				() => new Error("the planted scan answered where it was to end with an error"),
				(err: unknown) => err,
			);
			const message = error instanceof Error ? error.message : String(error);
			const found = /(\d+) records/.exec(message);
			if (!found) throw new Error(`the planted scan did not end with the count's cast error: ${message}`);
			return Number(found[1]);
		};
		// The sixth row's reads (`plantText`), one after another: the third row's read with the id bound, which is
		// the control, the same read with the id written into its text, a count found by the parent's key written
		// in, and that count by the child's own key. Each one's naming is read off the counter as it is sent: the
		// counter names a statement in the same turn as it is handed the statement, so no other can count between.
		const plantTextScans = async (): Promise<Planted[]> => {
			const client = measured;
			if (!client) throw new Error("no measured client to send the planted scans through");
			const plants: Array<[plant: string, query: string, values: unknown[]]> = [
				["id bound", idScan("count(*)::integer", "$1"), [parentId]],
				["id in the text", idScan("count(*)::integer", literal(parentId)), []],
				["parent key in the text", keyScan(literal(parentFile)), []],
				["child key in the text", keyScan(literal(childFile)), []],
			];
			const planted: Planted[] = [];
			for (const [plant, query, values] of plants) {
				const before = counter.current.parentMessages;
				const sent = client.unsafe(query, values);
				const parentMessages = counter.current.parentMessages - before;
				const [row] = (await sent) as Array<{ records?: number }>;
				planted.push({ plant, parentMessages, records: Number(row?.records ?? 0) });
			}
			return planted;
		};
		childFile = artifactKey(storage, parentStem, `${childId}${SESSION_FILE_EXTENSION}`);
		const root = nested ? await SessionManager.open(rootFile, undefined, storage) : undefined;
		await root?.claimOpenedSession();
		const parentOpen = newCounter();
		counter.current = parentOpen;
		const parent = await SessionManager.open(
			parentFile,
			undefined,
			storage,
			nested ? { parentSession: rootFile } : undefined,
		);
		await parent.claimOpenedSession();
		counter.current = newCounter();
		let refusalsSpent = 0;
		if (shape.refusedParentWrite) {
			// More refusals than the store retries: the append's failure reaches the parent, which queues for a resend.
			fault.left = 4;
			parent.appendMessage({ role: "user", content: REFUSED, timestamp: Date.now() });
			await parent.flush().catch(() => undefined);
			refusalsSpent = 4 - fault.left;
			fault.left = 0;
		}
		// The window's event-loop sampler: stopped by the window's close, or here when the spawn throws first.
		let ticker: Timer | undefined;
		const authStorage = createInMemoryAuthStorage();
		try {
			authStorage.keys.setRuntime("mock", "test-key");
			const model = createMockModel({ handler: () => ({ content: ["done"] }) });
			const modelRegistry = new ModelRegistry(authStorage);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
			let sessionOpenMs: number | undefined;
			const debug = logger.debug.bind(logger);
			vi.spyOn(logger, "debug").mockImplementation((message: string, fields?: Record<string, unknown>) => {
				if (message === "subagent launch timing" && fields?.id === childId) {
					sessionOpenMs = fields.sessionOpenMs as number | undefined;
				}
				return debug(message, fields);
			});
			// The child's open, measured over the whole `sessionOpenMs` span of the launch timing: the window
			// opens before the spawn, so a read the launch makes before it calls `SessionManager.open` is inside
			// it, and closes where the launch stamps the span's end — at its first read of the child manager's
			// session id, the statement after `sessionOpenedAt` (executor.ts).
			const open = {
				counter: { ...newCounter(), queries: [] as string[] },
				ms: 0,
				cpuMs: 0,
				maxBlockMs: 0,
				closedAtSessionId: false,
			};
			const spawnCounter = newCounter();
			let openedChild: string | undefined;
			let plantedRecords: number | undefined;
			let planted: Planted[] | undefined;
			// The fifth row's planted read, sent as the statement after the window's end, while the launch runs on.
			let afterWindow: Promise<void> | undefined;
			let afterWindowFailure: unknown;
			let last = 0;
			let started = 0;
			let cpu = process.cpuUsage();
			const closeWindow = (atSessionId: boolean) => {
				if (ticker === undefined) return;
				const used = process.cpuUsage(cpu);
				open.ms = performance.now() - started;
				open.cpuMs = (used.user + used.system) / 1000;
				open.maxBlockMs = Math.max(open.maxBlockMs, performance.now() - last);
				clearInterval(ticker);
				ticker = undefined;
				open.closedAtSessionId = atSessionId;
				// The rest of the spawn counts into the spawn's own counter, added below.
				counter.current = spawnCounter;
			};
			const originalOpen = SessionManager.open.bind(SessionManager);
			vi.spyOn(SessionManager, "open").mockImplementation(async (file, dir, store, options) => {
				// The launch's own open under this parent, found by the parent it names and not by the key it
				// composes: a key composed another way is then seen here, not missed.
				if (options?.parentSession !== parentFile) return originalOpen(file, dir, store, options);
				openedChild = file;
				const manager = await originalOpen(file, dir, store, options);
				// Inside the window, as a read the open itself made would be.
				if (shape.plantIdScan && !shape.plantAfterWindow) plantedRecords = await plantIdScan(shape.plantIdScan);
				if (shape.plantText) planted = await plantTextScans();
				const sessionId = manager.getSessionId.bind(manager);
				Object.defineProperty(manager, "getSessionId", {
					configurable: true,
					writable: true,
					value: () => {
						closeWindow(true);
						if (shape.plantIdScan && shape.plantAfterWindow && afterWindow === undefined) {
							afterWindow = plantIdScan(shape.plantIdScan).then(
								records => {
									plantedRecords = records;
								},
								(err: unknown) => {
									afterWindowFailure = err;
								},
							);
						}
						return sessionId();
					},
				});
				return manager;
			});
			// Cold-entry record reads and full collections count into the same window as the store's messages.
			const originalParse = ColdEntryStore.prototype.parse;
			vi.spyOn(ColdEntryStore.prototype, "parse").mockImplementation(
				function (this: ColdEntryStore, record, resolveBlobs, onRestored) {
					counter.current.coldRecords++;
					counter.current.coldBytes += record.length;
					return originalParse.call(this, record, resolveBlobs, onRestored);
				},
			);
			let gcWatched = true;
			try {
				const originalGc = Bun.gc.bind(Bun);
				vi.spyOn(Bun, "gc").mockImplementation((force?: boolean) => {
					if (force && counter.current.fullCollections !== null) counter.current.fullCollections++;
					return originalGc(force);
				});
			} catch {
				gcWatched = false;
			}
			const refusedPendingBeforeSpawn = shape.refusedParentWrite ? !(await refusedOnStore()) : undefined;
			counter.current = open.counter;
			// The longest event-loop block is a real-time measure: a fake clock would not see a synchronous stretch.
			last = performance.now();
			started = last;
			cpu = process.cpuUsage();
			ticker = setInterval(() => {
				const now = performance.now();
				open.maxBlockMs = Math.max(open.maxBlockMs, now - last);
				last = now;
			}, 5);
			const spawn = () =>
				runSubprocess({
					cwd,
					artifactsDir: parentStem,
					sessionFile: parentFile,
					parentArtifactManager: parent.getArtifactManager() ?? undefined,
					rootSessionId: nested ? rootId : parentId,
					agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] },
					task: "say done",
					index: 0,
					id: childId,
					modelOverride: `${model.provider}/${model.id}`,
					authStorage,
					modelRegistry,
					settings: Settings.isolated({ "async.enabled": false, "advisor.enabled": false }),
					sessionStorage: storage,
					enableIrc: false,
					enableLsp: false,
					enableMCP: false,
				});
			let result: SingleResult;
			let profileText: string | undefined;
			if (profile) {
				let held: SingleResult | undefined;
				const sampled = await jscProfile(async () => {
					held = await spawn();
				}, 500);
				result = held as SingleResult;
				profileText = `${sampled.functions}\n${JSON.stringify(sampled.stackTraces).slice(0, 12_000)}`;
			} else {
				result = await spawn();
			}
			// A launch that never read the child manager's session id leaves the window open: it closes here, and
			// the row reads where it closed rather than passing on a window of another shape.
			closeWindow(false);
			await afterWindow;
			if (afterWindowFailure !== undefined) throw afterWindowFailure;
			// The parent's resend, which the child's landed write starts, lands by this drain at the latest, so
			// the spawn's own counter holds what it sent.
			await storage.drain();
			const refusedLandedAfterSpawn = shape.refusedParentWrite ? await refusedOnStore() : undefined;
			counter.current = newCounter();
			const total: Counter = {
				messages: spawnCounter.messages + open.counter.messages,
				bytes: spawnCounter.bytes + open.counter.bytes,
				sentBytes: spawnCounter.sentBytes + open.counter.sentBytes,
				parentMessages: spawnCounter.parentMessages + open.counter.parentMessages,
				parentBytes: spawnCounter.parentBytes + open.counter.parentBytes,
				parentSentBytes: spawnCounter.parentSentBytes + open.counter.parentSentBytes,
				resendMessages: spawnCounter.resendMessages + open.counter.resendMessages,
				resendBytes: spawnCounter.resendBytes + open.counter.resendBytes,
				resendSentBytes: spawnCounter.resendSentBytes + open.counter.resendSentBytes,
				leaseMessages: spawnCounter.leaseMessages + open.counter.leaseMessages,
				coldRecords: spawnCounter.coldRecords + open.counter.coldRecords,
				coldBytes: spawnCounter.coldBytes + open.counter.coldBytes,
				fullCollections: gcWatched
					? (spawnCounter.fullCollections ?? 0) + (open.counter.fullCollections ?? 0)
					: null,
			};
			if (!gcWatched) open.counter.fullCollections = null;
			return {
				entries,
				parentBytes,
				parentOpen,
				childFile,
				openedChild,
				plantedRecords,
				planted,
				closedAtSessionId: open.closedAtSessionId,
				refusalsSpent,
				refusedPendingBeforeSpawn,
				refusedLandedAfterSpawn,
				openMs: Math.round(open.ms),
				openCpuMs: Math.round(open.cpuMs),
				maxBlockMs: Math.round(open.maxBlockMs),
				open: open.counter,
				spawn: total,
				sessionOpenMs,
				exitCode: result.exitCode,
				error: result.exitCode === 0 ? undefined : (result.error ?? result.stderr),
				profile: profileText,
			};
		} finally {
			if (ticker !== undefined) clearInterval(ticker);
			vi.restoreAllMocks();
			await parent.close().catch(() => undefined);
			await root?.close().catch(() => undefined);
			await authStorage.close();
			await storage.drain().catch(() => undefined);
		}
	}

	/** About 45 MB of parent, and as much of its root, held whole in memory; other sessions and siblings in the table. */
	const LARGE: ParentShape = {
		entries: 20_000,
		toolResultBytes: 8_000,
		compactEvery: 0,
		otherRows: 20_000,
		siblings: 200,
		nested: true,
		refusedParentWrite: true,
	};

	it("reads nothing of a large parent in a new child's open: no transcript byte, cold record or full collection", async () => {
		const row = await spawnUnder(LARGE);
		expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
		// The measurement ran: the launch logged its span, the window held it and closed at its end, and the
		// key the launch opened is the key the window measured. Every bound below is read on those statements.
		expect({
			openedChild: row.openedChild,
			closedAtSessionId: row.closedAtSessionId,
			sessionOpenMs: typeof row.sessionOpenMs,
			refusedPending: row.refusedPendingBeforeSpawn,
		}).toEqual({
			openedChild: row.childFile,
			closedAtSessionId: true,
			sessionOpenMs: "number",
			refusedPending: true,
		});
		expect(row.refusalsSpent).toBeGreaterThan(0);
		expect(row.open.messages).toBeGreaterThan(0);
		expect(row.openMs).toBeGreaterThanOrEqual(row.sessionOpenMs ?? Number.POSITIVE_INFINITY);
		// Control: the counter sees the parent's bytes when an open reads them, as the parent's own open did.
		expect(row.parentOpen.parentBytes).toBeGreaterThanOrEqual(row.parentBytes);
		// The child's open reads its own key's row and the tree's lease, and writes its header: it names the
		// parent in no statement but the parent's own resend (the next row's), so it reads neither the parent's
		// transcript nor its index row.
		expect({
			parentMessages: row.open.parentMessages,
			parentBytes: row.open.parentBytes,
			coldRecords: row.open.coldRecords,
			fullCollections: row.open.fullCollections,
		}).toEqual({ parentMessages: 0, parentBytes: 0, coldRecords: 0, fullCollections: 0 });
		expect(row.open.bytes).toBeLessThan(16 * 1024);
		// What the window sends is the child's own header write; the parent's resend is the next row's.
		expect(row.open.sentBytes).toBeLessThan(64 * 1024);
		expect(row.open.messages).toBeLessThanOrEqual(48);
	}, 600_000);

	it("sends the parent's refused entry, not its transcript, when the child's landed write starts the resend", async () => {
		const row = await spawnUnder(LARGE);
		expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
		// The parent was waiting for its refused append when the child started, and the child's landed write
		// got it onto the store: the resend the bound below reads really ran.
		expect({
			refusalsSpent: row.refusalsSpent,
			pendingBeforeSpawn: row.refusedPendingBeforeSpawn,
			landedAfterSpawn: row.refusedLandedAfterSpawn,
		}).toEqual({ refusalsSpent: 4, pendingBeforeSpawn: true, landedAfterSpawn: true });
		// Over the whole spawn and the drain after it, the resend sent the refused entry, not the parent's 45 MB
		// of transcript, and no statement naming the parent read any of it back (their answers hold sizes).
		expect(row.spawn.resendMessages).toBeGreaterThan(0);
		// From before the spawn through the drain after it, no statement but the parent's resend names the
		// parent: a read of it that the launch makes after the open's window counts here.
		expect(row.spawn.parentMessages).toBe(0);
		expect(row.spawn.resendSentBytes + row.spawn.parentSentBytes).toBeLessThan(64 * 1024);
		expect(row.spawn.resendBytes + row.spawn.parentBytes).toBeLessThan(1024);
		expect({ coldRecords: row.spawn.coldRecords, fullCollections: row.spawn.fullCollections }).toEqual({
			coldRecords: 0,
			fullCollections: 0,
		});
	}, 600_000);

	it("counts a read keyed only by a root parent's session id, and none of the lease statements that name the id", async () => {
		// The parent is the root, so the tree's lease is keyed by the parent's own id; the test sends, inside the
		// window, a server-side count of the parent's records found by that id alone.
		const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantIdScan: "answers" });
		expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
		expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
			openedChild: row.childFile,
			closedAtSessionId: true,
		});
		// The planted scan read the parent's whole transcript on the server, and answered one number.
		expect(row.plantedRecords).toBeGreaterThan(LARGE.entries);
		// The child's open named the same id in the lease's statements, and they are not parent reads: the
		// planted scan is the window's one parent read. One assertion, so a failure shows both counts.
		expect({ parentMessages: row.open.parentMessages, leaseStatements: row.open.leaseMessages > 0 }).toEqual({
			parentMessages: 1,
			leaseStatements: true,
		});
	}, 600_000);

	it("counts a parent read when it is sent, also when the server ends it with an error after its scan", async () => {
		// The same planted read under a root parent, which scans the parent's whole transcript and then fails its
		// cast: the statement did its work, and its error, not an answer, comes back.
		const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantIdScan: "errors" });
		expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
		expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
			openedChild: row.childFile,
			closedAtSessionId: true,
		});
		// The count the error holds: the server read the parent's whole transcript before it failed.
		expect(row.plantedRecords).toBeGreaterThan(LARGE.entries);
		// Counted when sent, so the failed scan is the window's one parent read, and its error's message is what
		// came back of it.
		expect({
			parentMessages: row.open.parentMessages,
			parentBytesSeen: row.open.parentBytes > 0,
			leaseStatements: row.open.leaseMessages > 0,
		}).toEqual({ parentMessages: 1, parentBytesSeen: true, leaseStatements: true });
	}, 600_000);

	it("counts over the whole spawn a parent read the launch sends after the open's window", async () => {
		// The planted read under the nested parent of the first two rows, sent as the statement after the window's
		// end while the launch runs on: the window does not hold it, the spawn's counter does.
		const row = await spawnUnder({
			...LARGE,
			refusedParentWrite: false,
			plantIdScan: "answers",
			plantAfterWindow: true,
		});
		expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
		expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
			openedChild: row.childFile,
			closedAtSessionId: true,
		});
		expect(row.plantedRecords).toBeGreaterThan(LARGE.entries);
		expect({ window: row.open.parentMessages, spawn: row.spawn.parentMessages }).toEqual({ window: 0, spawn: 1 });
	}, 600_000);

	it("counts a parent read whose session id or key is written into the statement's text", async () => {
		// Under a root parent, so every key of the tree, the child's own included, holds the parent's id: the test
		// sends, inside the window, the third row's read with the id bound (the control), the same read with the
		// id written into its text and nothing bound, a count found by the parent's key written in, and the same
		// count by the child's own key.
		const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantText: true });
		expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
		expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
			openedChild: row.childFile,
			closedAtSessionId: true,
		});
		// Each read of the parent scanned its whole transcript on the server and the child's read did not; the
		// counter named each read of the parent once as it was sent, bound or written in, and not the child's.
		// One assertion, so a failure shows every read's count.
		const planted = row.planted?.map(({ plant, parentMessages, records }) => ({
			plant,
			parentMessages,
			scannedParent: records > LARGE.entries,
		}));
		expect(planted).toEqual([
			{ plant: "id bound", parentMessages: 1, scannedParent: true },
			{ plant: "id in the text", parentMessages: 1, scannedParent: true },
			{ plant: "parent key in the text", parentMessages: 1, scannedParent: true },
			{ plant: "child key in the text", parentMessages: 0, scannedParent: false },
		]);
		// The window's parent reads are the three planted ones: the lease's statements, which name the same id,
		// bound or written into their text, are not among them.
		expect({ parentMessages: row.open.parentMessages, leaseStatements: row.open.leaseMessages > 0 }).toEqual({
			parentMessages: 3,
			leaseStatements: true,
		});
	}, 600_000);

	it.skipIf(!PROBE)(
		"probe: scaling of a new child's open with the parent's size",
		async () => {
			const sizes = (process.env.CHILD_OPEN_SIZES ?? "5000x2000,20000x9000,80000x9000").split(",").map(size => {
				const [entries, toolResultBytes] = size.split("x").map(Number);
				return { entries, toolResultBytes };
			});
			const env = process.env;
			for (const [index, size] of sizes.entries()) {
				const shape: ParentShape = {
					...size,
					compactEvery: Number(env.CHILD_OPEN_COMPACT_EVERY ?? "1000"),
					otherRows: Number(env.CHILD_OPEN_OTHER_ROWS ?? "0"),
					siblings: Number(env.CHILD_OPEN_SIBLINGS ?? "0"),
					nested: env.CHILD_OPEN_NESTED === "1",
					refusedParentWrite: env.CHILD_OPEN_REFUSED_PARENT === "1",
				};
				const row = await spawnUnder(shape, PROFILE && index === sizes.length - 1);
				const { profile, ...fields } = row;
				console.log(`CHILD-OPEN-ROW ${JSON.stringify(fields)}`);
				if (profile) console.log(`CHILD-OPEN-PROFILE\n${profile}\nCHILD-OPEN-PROFILE-END`);
				expect(row.exitCode).toBe(0);
			}
		},
		1_150_000,
	);
});
