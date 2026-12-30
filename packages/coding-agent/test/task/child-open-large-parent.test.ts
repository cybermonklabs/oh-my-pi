/**
 * A new subagent's session open under a large parent on an SQL store (INFRA-3570).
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
 * sends no statement that names the parent, parses none of the parent's cold-entry records and runs no full collection,
 * whatever the parent's size, also while the parent waits to resend an append the store refused. A statement names the
 * parent by what it reads, first: before each statement is sent, the server plans it, and it runs again, in a
 * transaction that is rolled back, under row-level security that counts, on a sequence no rollback undoes, and then
 * raises on a row keyed by the parent, its root, a staging set of either (`<key>#…`), or a key under the parent's
 * artifacts directory that is not the child's own, so the server itself says whether the statement reads such a row,
 * whatever its spelling, whatever key a subquery, a join or a common table expression of it found, and whatever handler
 * caught the error. A lock alone, a locking read, the parent's resend, and a write whose plan reads no covered table
 * (one keyed by a transcript key, or the blobs) do not run again; neither does a statement whose plan takes an advisory
 * lock and does more, a write's included, which counts. A write whose plan reads a covered table does run again, and
 * the server's read policy counts each covered row it reads, the rows it changes among them where it reads them: whole
 * when it reads one as a source or upserts one; with its changes refused (its read policy hides each row it finds that
 * is not the parent's, so it changes and locks none) when it reads one only as its own target. So a copy inside the
 * sending transaction, which the replay's own snapshot never holds, and a write that returns, upserts or rewrites from
 * themselves the parent's rows it changes count as they are sent. No replay leaves an advisory lock held: after each
 * plan and each run, whatever its outcome, its connection lets go of every session-level one. A statement it cannot
 * plan or run counts, and so does a `DO` block or a `CALL` that the count does not see read, whatever its run's outcome
 * (see `ReadReplay` for exactly which statements run, what bounds the rest, and what that replay cannot see; on
 * PostgreSQL only). Second, by its text and values: a statement names the parent when it carries the parent's
 * transcript key, its root's, a staging set of either, or a key under the parent's artifacts directory that is not the
 * child's own; or when it carries the session id of the parent or of its root and is not the tree lease's own
 * statement; and it is the parent's resend only when the replay found no read in it. A statement carries a value either
 * as a bound parameter or written into its own text, since a read keyed by a literal reads the same rows as one that
 * binds it; in the text, every key of the tree holds the parent's or the root's id, so the id is what is looked for,
 * once the child's own keys are taken out of the text. The lease is told by what the statement is — on the lease table
 * or its holder table and on no other table of the store — never by the id it names, so a read of a session's rows or
 * of its id index counts even where the lease is keyed by that same id (the parent that is itself the root), and the
 * lease's fence and heartbeat, which write the id into their text, stay lease statements. The window's bytes sent bound
 * the child's own writes (its header): the parent's resend, which the child's landed write starts
 * (`SessionManager.#storeAccepted`), runs beside the window's end, and the second row bounds it. A control in the same
 * case shows the counter does see the parent's bytes when the parent's own open reads them.
 *
 * The second row: that resend sends the refused entry, not the parent's whole transcript, and reads nothing of it
 * back, over the whole spawn and the store's drain after it, and no other statement over that span names the parent:
 * a read the launch makes after the open's window, which no window bound sees, fails it. The resend is the transaction
 * that writes the refused entry: its other statements that name the parent (the parent's index row, its spend) are
 * the resend too, but one the replay found reading the parent's rows. Both rows show the refused append was still
 * pending when the spawn started.
 *
 * The third row is the counter's own control, under a parent that is the root of its tree: a read of the parent's
 * transcript keyed only by that session id, planted inside the window, is counted as a parent read, while the
 * lease's statements, which name the same id, are not. The fourth row plants the same read made to fail after its
 * scan, and it counts all the same. The fifth row plants it as the statement after the window's end: the window
 * does not hold it, and the spawn's counter does. The sixth row plants, inside the window, the same read with the
 * id bound (the control), the same read with the id written into its text and nothing bound, a read of the
 * parent's rows by its key written into the text, that read of the child's own key, which names no parent, and a
 * write that names the parent's key and touches no row: each read of the parent and the write count once, the
 * child's read does not. The seventh row plants reads whose key neither the text nor the values hold: a subquery
 * finds the parent's key (the same statement with the key bound is its control), a subquery composes the parent's
 * key and, as the other control, another session's, and a common table expression composes the parent's key for a
 * join. Each read of the parent counts once, by what it reads; the other session's does not.
 *
 * The eighth row plants, inside the window, the seventh row's composed read in ordinary text (the control), after a
 * leading comment, with its tables in upper case and with UPDATE in a comment, and that read binding ordinary text
 * (the control) and binding the refused entry's text: each counts once as a parent read, and none as the parent's
 * resend, which only a write can be. A statement the replay's role cannot run, and an advisory lock beside a read,
 * which the replay does not take, count once; an advisory lock alone reads nothing. The ninth row is the census of
 * what the replay cannot see through: while the spawn runs, no command that the server's event triggers fire for runs
 * in the fixture's database (those PostgreSQL's event trigger firing matrix lists, as `CREATE`, `ALTER`, `DROP`,
 * `GRANT` and `SELECT INTO`, but none on a shared object, a database, a role or a tablespace, or on an event trigger,
 * for which the server fires none). An event trigger, armed over every PostgreSQL spawn, notes each one, and a table's
 * row-level security as the command left it, through a connection of its own, so one in a transaction that rolls back
 * is noted too; every PostgreSQL spawn but the tenth to fourteenth rows' finds none. After it, the store has made no
 * function, procedure, view or materialized view over a table keyed by a transcript key, while its planted controls, a
 * view of every transcript with no `path` column, a materialized view of it, a `SECURITY DEFINER` count, a count that
 * runs as its caller and a procedure, are all found. The tenth row plants, inside the window, reads that the server's
 * plan, the policy's keys, the lexer or a handler could pass for something else, each beside its control: the composed
 * read with its parts table aliased `"LockRows"` or `"ModifyTable"`, the names of plan nodes (the control: the read in
 * ordinary text); a count of the parent's staging set, which the store's own streamed full write of the parent left
 * under `<parentFile>#staging-…` (the control: the same count by the parent's key); a read after a line comment that a
 * carriage return ends, alone and after a write in one simple query (the controls: a line feed ends the comment); and
 * a `DO` block, a `CALL` and a function call that catch the policy's error (the controls: the same code without the
 * handler). Each counts once toward the parent. It also makes a `SECURITY DEFINER` function during the spawn, reads
 * through it, which the replay cannot see, reads through it from a `DO` block, which counts, and drops it, and makes
 * and reads through another in a transaction that rolls back: the census over the spawn names both, the control of the
 * ninth row's empty one.
 *
 * The eleventh row is the first two rows' spawn on PostgreSQL with a `SECURITY DEFINER` function made, read through
 * and dropped inside the window: the replay counts nothing, and the census names the function's creation and its
 * drop. The twelfth row turns row-level security off on the session and parts tables inside the window, reads the
 * parent with it off, which the replay's policies cannot see, turns it on again, and forces it in a transaction that
 * rolls back on a connection of its own: the census names each change with the state it left (the controls: the same
 * read before and after counts). The thirteenth row runs, inside the window, a `DO` block that reads through a
 * `SECURITY DEFINER` function and then writes, or raises class 3B where the transaction is read-only, or writes after
 * a comment that holds a comment, and a `CALL` of a procedure that reads through it and writes: each counts once,
 * whatever its run's outcome (the control: the `DO` block that only reads through it, which counts by its command
 * tag). The fourteenth row copies the parent's records, in one transaction of the sender's, into a keyed table by a
 * key another table holds, and into tables made by `CREATE TABLE AS` and `SELECT INTO`: each copy counts once, as the
 * replay runs it, though the replay reads none of the copies, and a read of a made table fails there and counts. The
 * controls: after the rollback the copy's read reads nothing, and the copy committed counts, as its read does.
 *
 * The fifteenth row runs the replay alone, with no spawn, on statements that take a session-level advisory lock, and
 * after each a second, independent session takes the same lock: one the plan shows, alone (not run) and in a write that
 * reads a covered row (not run, and it counts); one a function's body takes in that write, which runs and is rolled
 * back; one a `DO` block takes; and one a function marked `IMMUTABLE` takes as the planner folds it. The control: while
 * another session holds the lock, the same check finds it held. The sixteenth row runs, inside the window, by a key a
 * table that is not covered holds, a read of the parent's parts (the control), an UPDATE of them that returns their
 * content and an UPDATE of every part with no condition, whose `SET` reads each part, which the replay runs with their
 * changes refused, and an upsert of the parent's index row, which it runs whole: each write reads the parent's rows
 * only as the rows it changes, and each counts once. In each spawn the child's full write renames its staging set,
 * which it has locked (`FOR UPDATE`) in the same transaction, to its own key; the replay runs that rename with its
 * changes refused, so it never waits for that lock.
 *
 * The seventeenth row runs the replay alone, with no spawn, on a quiet store, on six writes that read a covered table
 * only as their own target, each once with its changes refused and once whole: an UPDATE of the parent's parts that
 * returns their content, an UPDATE of every part with no condition, a DELETE of the parent's parts and an UPDATE of the
 * parent's session row by its key, and the controls, an UPDATE of another session's parts and a DELETE of every part
 * with no condition, which reads no column. Both forms name each write alike, and count each of the parent's four once.
 *
 * The first two rows run on every store the run reaches: SQLite always, PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL`
 * and MySQL when `OMP_TEST_SQL_MYSQL_URL` names a database. On MySQL and SQLite they bound what the store's client
 * counts, by the text and value rules alone; the replay is PostgreSQL's, and the other rows are PostgreSQL only. Each
 * store meets the parent's append with its own dialect's refusal: PostgreSQL's server ends the transaction and
 * SQLite's database is full, outages that the child's landed write ends; MySQL's deadlock is no outage, so there the
 * second row shows the entry still waiting after the spawn, no resend, and no statement that names the parent. A
 * check that provides PostgreSQL sets `OMP_TEST_SQL_POSTGRES_REQUIRED=1` (sami-checks' ts-small job), under which a
 * missing URL fails the file rather than skips it.
 * Probe mode (`CHILD_OPEN_PROBE=1`) prints one `CHILD-OPEN-ROW` line per size: `CHILD_OPEN_SIZES` (comma-separated
 * `<entries>x<tool result bytes>`), `CHILD_OPEN_PROFILE=1` (a JavaScriptCore sampling profile of the largest size's
 * spawn), `CHILD_OPEN_COMPACT_EVERY`, `CHILD_OPEN_OTHER_ROWS`, `CHILD_OPEN_SIBLINGS`, `CHILD_OPEN_NESTED` and
 * `CHILD_OPEN_REFUSED_PARENT` (see {@link ParentShape}).
 */
import { profile as jscProfile } from "bun:jsc";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { SQL } from "bun";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, SESSION_FILE_EXTENSION } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import type { SessionStorageBackend } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { artifactKey } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { getAgentDir, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type LeaseDb, openLeaseDb, reserveWrapped } from "../session/sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL?.trim() || undefined;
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
	/** The store refused the parent's last append (see `countingClient`), so the parent waits for a write to land. */
	refusedParentWrite?: boolean;
	/** The store's dialect; PostgreSQL when absent. Only PostgreSQL runs the replay (see `ReadReplay`). */
	adapter?: Adapter;
	/**
	 * The test sends, at the child's open, the eighth row's statements: one read of the parent's records spelled
	 * four ways (ordinary text, after a leading comment, with its tables in upper case, with `UPDATE` in a comment),
	 * that read binding ordinary text and binding the refused entry's text, a read the replay cannot run, an
	 * advisory lock alone, and an advisory lock beside the read.
	 */
	plantSpellings?: boolean;
	/**
	 * The ninth row's census of what the store left after the spawn (see `catalogCensus`), then again over its planted
	 * controls. The census over the spawn (see `armDdlLog`) runs on every PostgreSQL spawn.
	 */
	census?: boolean;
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
	 * The test sends, at the child's open and through the measured client, five statements one after another (the
	 * sixth row): the third row's read with the parent's id bound, the same read with the id written into its text
	 * and nothing bound, a server-side count of the parent's records found by its key written into the text, that
	 * count of the child's own key's records, and a write that names the parent's key in its text and touches no
	 * row, which no replay runs. The counter must name the first three and the write, and not the child's read.
	 */
	plantText?: boolean;
	/**
	 * The test sends, at the child's open, counts of one session's records whose key neither the statement's text
	 * nor its values hold (the seventh row): a subquery finds the parent's key on the server (the same statement
	 * with that key bound is the control), a subquery composes the parent's key, the same subquery composes
	 * another session's key, and a common table expression composes the parent's key for a join. The counter must
	 * name every read of the parent, and not the other session's.
	 */
	plantIndirect?: boolean;
	/**
	 * The test sends, at the child's open, the tenth row's statements (see `plantDisguised`): parent reads behind a
	 * plan node's name, a line comment that a carriage return ends, the parent's staging key, and procedural code
	 * that catches the policy's error, each after its control; and a SECURITY DEFINER function made, read through
	 * and dropped during the spawn, beside one made and read through in a transaction that rolls back.
	 */
	plantDisguised?: boolean;
	/**
	 * The test sends, at the child's open, a SECURITY DEFINER function that counts the parent's records by a key a
	 * subquery finds, a read through it and its drop (the eleventh row, under the first two rows' nested parent while
	 * its refused append waits).
	 */
	plantTransientDefiner?: boolean;
	/**
	 * The test sends, at the child's open, a read whose key a subquery finds, row-level security turned off on the
	 * session and parts tables, that read, row-level security turned back on and the read again; then, on a connection
	 * of its own, it forces the session table's row-level security in a transaction that rolls back (the twelfth row).
	 */
	plantRowSecurity?: boolean;
	/**
	 * The test sends, at the child's open, `DO` blocks and a `CALL` that read the parent through a SECURITY DEFINER
	 * function, beside one that ends cleanly: then they write, end in class 3B, or start after a comment that holds a
	 * comment (the thirteenth row).
	 */
	plantProceduralErrors?: boolean;
	/**
	 * The test makes, before the replay's tables, a keyed table for copies and a table that holds the parent's key, and
	 * sends at the child's open, in a transaction of a connection of the measured client's own, a copy of the parent's
	 * records into the keyed table, a read of the copy, a table made from those records by `CREATE TABLE AS` and by
	 * `SELECT INTO`, a read of the first, and its rollback; then the read of the copy again, and the copy and its read
	 * committed (the fourteenth row).
	 */
	plantLocalCopy?: boolean;
	/**
	 * The test makes, before the replay's tables, the table that holds the parent's key, and sends at the child's open,
	 * by that key, a read of the parent's parts, an UPDATE of them that returns their content, an upsert of the
	 * parent's index row, and an UPDATE of every part with no condition, each of which leaves every row as it was (the
	 * sixteenth row).
	 */
	plantReturningWrites?: boolean;
	/** No replay of the store's reads (see `ReadReplay`): the probe's timings hold the store's own work alone. */
	noReplay?: boolean;
}

/** One of the planted statements of the sixth to sixteenth rows: how the counter named it, and what it counted. */
interface Planted {
	plant: string;
	/** 1 when the statement's own text or values name the parent, else 0. */
	byText: number;
	/** What the replay of the statement found it reads (see `ReadReplay`). */
	replay: Replay;
	/** 1 when the counter named the statement a parent read, else 0 (a resend is no parent read). */
	parentMessages: number;
	/** The records the read counted on the server; 0 for a statement that answers no count. */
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
	/** Messages the replay ran (see `ReadReplay`): each read of the store's tables but the lease's. */
	replayed: number;
	/** Of those, the replays that failed for another reason than a parent row: the replay cannot say what they read. */
	replayFailures: number;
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
		replayed: 0,
		replayFailures: 0,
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

/** A MySQL error as Bun.SQL reports one the server sent: 1213, a deadlock, after which the transaction may run again. */
function injected1213(): Error {
	return Object.assign(new Error("Deadlock found when trying to get lock; try restarting transaction"), {
		name: "MySQLError",
		code: "ERR_MYSQL_SERVER_ERROR",
		errno: 1213,
		sqlState: "40001",
	});
}

/**
 * A SQLite error as Bun's adapter reports one: the database or its disk is full, an outage after which a write that
 * lands on the store sends the refused session again (session-storage.ts, `STORE_REFUSED_CODES`).
 */
function injectedFull(): Error {
	return Object.assign(new Error("database or disk is full"), { name: "SQLiteError", code: "SQLITE_FULL", errno: 13 });
}

/** The SQL dialect of a store. */
type Adapter = Parameters<typeof openLeaseDb>[0];

/** What a statement is to the parent: its resend, another statement that names it, the tree lease's, or none of those. */
type Naming = "resend" | "parent" | "lease" | undefined;

/**
 * What the replay of a message found (see `ReadReplay`): a row keyed by the parent read; a run that read no such row;
 * a write or a locking read, which the server plans as one or refuses as one, and which was not run or ran as a write
 * and read no such row; an advisory lock alone, which is not run; no replay at all; or a failure, after which what the
 * message reads is unknown, so the counter names it the parent's.
 */
type Replay = "parent read" | "no parent read" | "write" | "lock" | "not replayed" | `failed: ${string}`;

/** A message as the counter saw it, in the order the store called it. */
interface CountRecord {
	query: string;
	/** How its text and values alone name it. */
	byText: Naming;
	/** What its replay found. */
	replay: Replay;
	/** How the counter named it: by what its replay found, then by its text and values. */
	naming: Naming;
}

/** A dollar quote's opening (`$$`, `$fn$`); `$1`, a parameter, is none. */
const DOLLAR_QUOTE = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;

/**
 * The index just past the comment that starts at `index` of `text`, as PostgreSQL's lexer reads one: `--` up to a
 * line feed or a carriage return, as the server's lexer ends it, and nested `/* … *\/`; `index` when none starts there.
 */
function pastComment(text: string, index: number): number {
	if (text.startsWith("--", index)) {
		const end = text.slice(index).search(/[\n\r]/);
		return end < 0 ? text.length : index + end + 1;
	}
	if (!text.startsWith("/*", index)) return index;
	let at = index;
	let depth = 0;
	do {
		if (text.startsWith("/*", at)) {
			depth++;
			at += 2;
		} else if (text.startsWith("*/", at)) {
			depth--;
			at += 2;
		} else {
			at++;
		}
	} while (depth > 0 && at < text.length);
	return at;
}

/**
 * The first keyword of a statement, in upper case, after the spaces and comments before it (see `pastComment`): what
 * tells a `DO` block or a `CALL` whose run failed, which has no command tag.
 */
function firstKeyword(statement: string): string {
	let index = 0;
	for (;;) {
		while (index < statement.length && /\s/.test(statement[index])) index++;
		const past = pastComment(statement, index);
		if (past === index) break;
		index = past;
	}
	return /^[A-Za-z_]+/.exec(statement.slice(index))?.[0].toUpperCase() ?? "";
}

/**
 * The statements of a simple query, split at each `;` that PostgreSQL's lexer reads as a separator: one outside a
 * string (`'…'`, `E'…'`), a quoted identifier, a dollar-quoted body and a comment (`--` up to a line feed or a carriage
 * return, as the server's lexer ends it, and nested `/* … *\/`). A piece of spaces alone is none. A piece that holds
 * a comment goes to the replay as any other: whether it holds a statement is the server's to say, not this lexer's. A
 * split the server would not make leaves a fragment it cannot run, which the replay counts toward the parent (see
 * `ReadReplay`).
 */
function statementsOf(query: string): string[] {
	const statements: string[] = [];
	let start = 0;
	let tokens = false;
	let index = 0;
	const quoted = (close: string, escapes: boolean) => {
		index++;
		while (index < query.length) {
			const char = query[index];
			if (escapes && char === "\\") {
				index += 2;
			} else if (char === close) {
				index++;
				if (query[index] !== close) return;
				index++;
			} else {
				index++;
			}
		}
	};
	while (index < query.length) {
		const char = query[index];
		const before = query[index - 1] ?? "";
		DOLLAR_QUOTE.lastIndex = index;
		const dollar = char === "$" && !/[\w$]/.test(before) ? DOLLAR_QUOTE.exec(query) : null;
		const comment = pastComment(query, index);
		if (comment > index) {
			tokens = true;
			index = comment;
		} else if (char === "'") {
			tokens = true;
			quoted("'", /[eE]/.test(before) && !/[\w$]/.test(query[index - 2] ?? ""));
		} else if (char === '"') {
			tokens = true;
			quoted('"', false);
		} else if (dollar) {
			tokens = true;
			const close = query.indexOf(dollar[0], index + dollar[0].length);
			index = close < 0 ? query.length : close + dollar[0].length;
		} else if (char === ";") {
			if (tokens) statements.push(query.slice(start, index).trim());
			tokens = false;
			index++;
			start = index;
		} else {
			if (!/\s/.test(char)) tokens = true;
			index++;
		}
	}
	if (tokens) statements.push(query.slice(start).trim());
	return statements;
}

/** A node of a plan as `EXPLAIN (VERBOSE, FORMAT JSON)` gives it. */
interface PlanNode {
	"Node Type"?: string;
	Plans?: PlanNode[];
	Output?: string[];
	[field: string]: unknown;
}

/** A call that takes an advisory lock, as the server writes a plan's expressions. */
const ADVISORY_LOCK = /\bpg_(?:try_)?advisory_(?:xact_)?lock(?:_shared)?\(/;
/** One advisory lock whose arguments the planner folded to constants, with every string literal emptied. */
const LOCK_ALONE = /^(?:pg_catalog\.)?pg_(?:try_)?advisory_(?:xact_)?lock(?:_shared)?\([^()]*\)$/;

/** Every string `value` holds at any depth: a plan's node types, its expressions, aliases and names. */
function planStrings(value: unknown, into: string[] = []): string[] {
	if (typeof value === "string") into.push(value);
	else if (Array.isArray(value)) for (const item of value) planStrings(item, into);
	else if (typeof value === "object" && value !== null)
		for (const item of Object.values(value)) planStrings(item, into);
	return into;
}

/** The node type of `node` and of every node under it: its subplans' and common table expressions' included. */
function planNodeTypes(node: PlanNode, into: string[] = []): string[] {
	if (typeof node["Node Type"] === "string") into.push(node["Node Type"]);
	for (const child of node.Plans ?? []) planNodeTypes(child, into);
	return into;
}

/**
 * What the server's plan of a statement says it does: takes one advisory lock and nothing else (a lone `Result` whose
 * one output is the lock, its arguments constants); takes an advisory lock and does more, a write that takes one
 * included; writes or locks rows (a node whose type is `ModifyTable` or `LockRows` anywhere, a common table
 * expression's included; told by the node type alone, since an alias, a relation or a common table expression may
 * have that name too); or reads.
 */
function planKind(plan: PlanNode): "write" | "lock" | "locks and more" | "read" {
	const types = planNodeTypes(plan);
	const writes = types.includes("ModifyTable") || types.includes("LockRows");
	if (!planStrings(plan).some(text => ADVISORY_LOCK.test(text))) return writes ? "write" : "read";
	// A write's plan is never a lone `Result`: its top node changes or locks rows, or holds the one that does.
	const output = plan.Output ?? [];
	const alone =
		plan["Node Type"] === "Result" &&
		plan.Plans === undefined &&
		plan["One-Time Filter"] === undefined &&
		output.length === 1 &&
		LOCK_ALONE.test(output[0].replace(/'(?:[^']|'')*'/g, "''"));
	return alone ? "lock" : "locks and more";
}

/**
 * How a write runs again, by what its plan reads of a table in `covered`, at any depth (a common table expression's, a
 * subplan's and an initial plan's nodes included). Whole: a node scans one of those tables as anything but the target
 * of an UPDATE, a DELETE or a MERGE (an INSERT's source, a subquery's, a join's: a scan whose alias is not that
 * `ModifyTable` node's, as the server names each table of a statement by an alias of its own), or an INSERT into one
 * updates a row on conflict (`Conflict Resolution` "UPDATE": `ON CONFLICT … DO UPDATE`). With its changes refused: it
 * scans one only as such a target. Not at all: it scans none, as an INSERT of values or of an uncovered table's rows
 * does, and a plan whose condition the planner found false. A plan that changes nothing (`CREATE TABLE AS`,
 * `SELECT INTO`) has sources alone. What a run then counts, the replay's policies decide (see `ReadReplay`).
 */
function writeRun(plan: PlanNode, covered: ReadonlySet<string>): "whole" | "changes refused" | undefined {
	const nodes: PlanNode[] = [];
	const walk = (node: PlanNode) => {
		nodes.push(node);
		for (const child of node.Plans ?? []) walk(child);
	};
	walk(plan);
	const onCovered = (node: PlanNode) =>
		typeof node["Relation Name"] === "string" && covered.has(node["Relation Name"]);
	const changes = nodes.filter(node => node["Node Type"] === "ModifyTable");
	const targets = new Set(changes.filter(node => node.Operation !== "Insert").map(node => node.Alias));
	const scans = nodes.filter(node => node["Node Type"] !== "ModifyTable" && onCovered(node));
	const upserts = changes.some(node => onCovered(node) && node["Conflict Resolution"] === "UPDATE");
	if (upserts || scans.some(node => !targets.has(node.Alias))) return "whole";
	return scans.length > 0 ? "changes refused" : undefined;
}

/** The text of an error, or of whatever was thrown. */
function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** The text of the error the replay's row policy raises: the statement read a row keyed by the parent. */
const PARENT_ROW = "child-open replay: a parent row was read";

/**
 * The setting under which the replay's read policies hide each row they find that is not the parent's: a write's run
 * with its changes refused (see `ReadReplay`), on for that run's transaction alone.
 */
const CHANGES_REFUSED = "child_open_replay.changes_refused";

/**
 * What a statement reads, as the server finds it. Before each statement is sent, the server classifies it: the owner's
 * connection asks for its plan (`EXPLAIN (VERBOSE, FORMAT JSON)`, with the statement's own values, in a read-only
 * transaction that is rolled back), which runs nothing but what the planner itself evaluates (a function marked
 * `IMMUTABLE` whose arguments are constants, which it folds). A plan whose one step is an advisory lock is not run (a
 * lock), since taking the store's lock would change what the store does; a plan that takes an advisory lock and does
 * more, a write that takes one included, is not run, and fails. A plan that changes or locks rows is a write. A write
 * runs when its plan reads a covered table (below; `writeRun`): whole when a node at any depth scans one as anything
 * but the write's own target (an INSERT's source, a subquery's, a join's, a common table expression's) or an INSERT
 * into one updates a row on conflict (`ON CONFLICT … DO UPDATE`); with its changes refused when it scans one only as
 * the target of an UPDATE, a DELETE or a MERGE. It is not run when its plan reads no covered table: an INSERT of values
 * or of an uncovered table's rows, its `RETURNING` (which returns the rows it inserts) and its `ON CONFLICT DO NOTHING`
 * (which finds only whether its key is there) included, a write to an uncovered table from uncovered ones, and a write
 * whose plan changes no row (a condition the planner found false); when it locks rows and changes none (a locking
 * read); or when it carries the entry the store refused the parent (`writes` false: the parent's resend, which reads
 * the parent's own rows to append to them). Every other statement runs: one the server plans as a read, and one it
 * cannot plan (a utility statement, or text it cannot parse). A run is on a connection logged in as a role of its own,
 * in a transaction that is rolled back: a read-only one for a read; one that may write for a write, and for a statement
 * the server plans as a read, refuses as a write in a read-only transaction (25006: `CREATE TABLE AS`, `SELECT INTO`)
 * and whose plan reads a covered row, which runs again so. After each run, and after each plan, its connection lets go
 * of every session-level advisory lock it holds (`pg_advisory_unlock_all`), whatever the outcome (an answer, an error,
 * a timeout): such a lock outlives the rollback, and procedural code (a `DO` block, a `CALL`), a function's body or a
 * function the planner evaluates may take one that no plan shows; a transaction-level one ends with the rollback. So no
 * replay leaves a lock held that a store statement would then wait for or be refused. The role is granted reads and
 * writes of the store's tables and no other right, and no statement a run sends (a `COMMIT`, a `RESET ROLE`) can leave
 * it. The policy on every store table keyed by a transcript key (the session table, its parts, references, id index and
 * spends) takes each row keyed by the parent, its root, a staging set of either (`<key>#…`, as a streamed full write
 * leaves one), or a key under the parent's artifacts directory that is not the child's own, as a parent read; the one
 * on the blobs table, each blob such a key references. Those are the covered tables. On such a row the policy first
 * counts the read on a sequence of the replay's session, which no rollback undoes (`nextval`), and then raises. Their
 * policies for a write take every row. In a run whose changes are refused (`CHANGES_REFUSED`) the read policy hides
 * each covered row it finds that is not the parent's, once it has checked it, as on the parent's it raises there too.
 * The server applies a table's read policy to each row a write reads, its sources' and the rows it changes where it
 * reads them (a condition, a `RETURNING`, an `ON CONFLICT` update, a `SET` that reads a column, a MERGE's join), not to
 * the rows of a write that reads no column of them (a DELETE with no condition). So a write that runs counts the
 * covered rows it reads, and one whose changes are refused counts the same rows of its target (the seventeenth row
 * compares the two forms) and then finds none of them to change or lock, so a row lock the sending transaction holds on
 * its target never holds it waiting. Run whole, the child's rename of its staging set, which it has locked
 * (`FOR UPDATE`) in the same transaction, waited for that lock until the lock timeout and failed in each PostgreSQL
 * spawn (run 20261230T164544Z-283e528b-4b33, the rename named by run 20261230T170114Z-283e528b-bcdd). A write whose
 * changes are refused but that reads no column of its target changes and locks its rows as a whole one does. The server
 * checks the row an `ON CONFLICT` update finds against the read policy with an error, not as a filter, which is why an
 * upsert runs whole. A run read a parent row when the count moved, read after the run's transaction is rolled back:
 * procedural code that catches the error (a handler in a function, a `DO` block or a procedure) cannot hide the read,
 * as the count is not the error. So a write that copies the parent's rows inside the sending transaction counts as it
 * is sent, though the replay, which reads its own snapshot, never sees the copy, and so does a write that reads the
 * parent's rows it changes (it returns them, upserts them, finds them by a condition or sets them from themselves). The
 * server parses, plans and resolves every comment, spelling, subquery, join and common table expression itself, so a
 * key that neither the statement's text nor its values hold is seen. A run that the server refuses as a write in a
 * read-only transaction (25006) is a write; one it refuses for a savepoint the replay's transaction lacks (class 3B)
 * reads nothing. A `DO` block or a `CALL` whose run the count did not see read fails whatever its outcome, 25006 and
 * class 3B included: a clean run is told by the command tag the server gives it, a failed one, which has no tag, by its
 * first keyword after spaces and comments. Its procedural code may read through what no policy binds (below). Any other
 * failure (a row lock the sending transaction holds, which a whole run waits for until its lock timeout, for one), or a
 * run as any role but the replay's, says so, and the counter names that statement the parent's: a statement the replay
 * cannot classify never reads as clean.
 *
 * What it cannot see: what a locking read reads, which may be every row it locks, the parent's whole transcript among
 * them, what a write whose plan reads no covered table reads through a function it calls (`INSERT … SELECT f()`), which
 * it may return or write, and what the parent's resend reads, since none of those runs, so the text and value rules
 * alone name them (any other write whose plan reads no covered table reads no covered row); what a write whose changes
 * are refused reads through a function it calls in its condition or in a value it writes or returns, since the read
 * policy hides its target scan's rows before any of those (a subquery of a covered table there makes it run whole: such
 * a scan is not its target); a read through a view or a `SECURITY DEFINER` function, which the server evaluates as its
 * owner, whom no policy binds, and a read of a table whose row-level security a statement turned off (the store makes
 * no view, function or procedure and changes no table; the census over every PostgreSQL spawn, `armDdlLog`, notes each
 * command the server's event triggers fire for in the fixture's database while the spawn runs, with a table's row-level
 * security as the command left it, and the census row fails if the store leaves a view or a function after it); rows
 * and tables the sending transaction wrote and has not committed, since the replay reads its own snapshot (a read of
 * such a table fails, and so counts; a read of such rows reads nothing here, and the write that copied them from the
 * parent's rows is what counts); a change of a shared object (a database, a role, as `ALTER ROLE … BYPASSRLS`, a
 * tablespace) or of an event trigger, for which the server fires no event trigger; and the parent's bytes held outside
 * the store's keyed tables or under another key before the spawn (a copy in another table, a large object, a server
 * file). It counts more than is read: under a policy the server checks each row a scan visits before any condition of
 * the statement that is not leakproof, so a sequential scan with such a condition counts the parent's row it passes
 * over, though it reads nothing of it. PostgreSQL only.
 */
interface ReadReplay extends AsyncDisposable {
	/** `writes`: whether a write may run (see above); false for the parent's resend. */
	replay(statement: string, values: unknown[] | undefined, writes: boolean): Promise<Replay>;
}

/**
 * A replay on `db`'s tables whose policies count, then raise on, a row whose key `parentKey(column)`, an SQL
 * condition, holds. `whole`: each write that runs, runs whole, never with its changes refused (the seventeenth row's
 * comparison of the two).
 */
async function openReadReplay(
	db: LeaseDb,
	parentKey: (column: string) => string,
	options: { whole?: boolean } = {},
): Promise<ReadReplay> {
	const role = `${db.table}_reader`;
	const keyRead = `${db.table}_key_read`;
	const blobRead = `${db.table}_blob_read`;
	// The parent rows the replay's runs read, a sequence of its own session's (`pg_temp`), which a read-only
	// transaction may advance and which no rollback, of a subtransaction or of the run's transaction, takes back.
	const reads = `pg_temp.${db.table}_reads`;
	const counted = `PERFORM nextval('${reads}');`;
	await using cleanup = new AsyncDisposableStack();
	const tables = (await db.sql(
		`SELECT table_name::text AS name, bool_or(column_name::text = 'path') AS keyed
		FROM information_schema.columns
		WHERE table_schema = current_schema() AND (table_name::text = @1 OR starts_with(table_name::text, @1 || '_'))
		GROUP BY table_name`,
		[db.table],
	)) as Array<{ name: string; keyed: boolean }>;
	if (!tables.some(table => table.name === db.table && table.keyed)) {
		throw new Error(`the replay found no session table ${db.table}`);
	}
	const password = crypto.randomUUID().replaceAll("-", "");
	await db.sql(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
	cleanup.defer(async () => {
		await db.sql(`DROP OWNED BY ${role}`);
		await db.sql(`DROP ROLE ${role}`);
	});
	// What the read policy answers for a row it finds is not the parent's: seen, but for a write's run with its changes
	// refused (`CHANGES_REFUSED`, see `ReadReplay`), where it hides the row, so the write finds none to change or lock.
	const seen = `current_setting('${CHANGES_REFUSED}', true) IS DISTINCT FROM 'on'`;
	await db.sql(
		`CREATE FUNCTION ${keyRead}(key text) RETURNS boolean LANGUAGE plpgsql COST 10000 AS $fn$
		BEGIN
			IF ${parentKey("key")} THEN ${counted} RAISE EXCEPTION '${PARENT_ROW}: %', key; END IF;
			RETURN ${seen};
		END $fn$`,
	);
	cleanup.defer(async () => {
		await db.sql(`DROP FUNCTION ${keyRead}(text) CASCADE`);
	});
	// The tables whose policy counts a parent row: the keyed ones and the blobs. The role may write every table of the
	// store, as a write the replay runs (see `ReadReplay`) is rolled back; each covered table's write policies take
	// every row, so that a write's own rows decide nothing and its reads alone count.
	const covered = new Set<string>();
	const permitWrites = async (name: string) => {
		await db.sql(`CREATE POLICY replay_inserts ON ${name} FOR INSERT TO ${role} WITH CHECK (true)`);
		await db.sql(`CREATE POLICY replay_updates ON ${name} FOR UPDATE TO ${role} USING (true) WITH CHECK (true)`);
		await db.sql(`CREATE POLICY replay_deletes ON ${name} FOR DELETE TO ${role} USING (true)`);
		cleanup.defer(async () => {
			for (const policy of ["replay_inserts", "replay_updates", "replay_deletes"]) {
				await db.sql(`DROP POLICY IF EXISTS ${policy} ON ${name}`);
			}
		});
		covered.add(name);
	};
	for (const { name, keyed } of tables) {
		await db.sql(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${name} TO ${role}`);
		if (!keyed) continue;
		await db.sql(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`);
		await db.sql(`CREATE POLICY parent_rows ON ${name} FOR SELECT TO ${role} USING (${keyRead}(path))`);
		await permitWrites(name);
	}
	const blobs = `${db.table}_blobs`;
	const refs = `${db.table}_refs`;
	if (tables.some(table => table.name === blobs) && tables.some(table => table.name === refs)) {
		// Run as its owner, which no policy binds: the references it reads are the parent's keys' own.
		await db.sql(
			`CREATE FUNCTION ${blobRead}(sha text) RETURNS boolean LANGUAGE plpgsql COST 10000 SECURITY DEFINER
			SET search_path FROM CURRENT AS $fn$
			BEGIN
				IF EXISTS (SELECT 1 FROM ${refs} r WHERE r.sha256 = sha AND ${parentKey("r.path")}) THEN
					${counted}
					RAISE EXCEPTION '${PARENT_ROW}: blob %', sha;
				END IF;
				RETURN ${seen};
			END $fn$`,
		);
		cleanup.defer(async () => {
			await db.sql(`DROP FUNCTION ${blobRead}(text) CASCADE`);
		});
		await db.sql(`ALTER TABLE ${blobs} ENABLE ROW LEVEL SECURITY`);
		await db.sql(`CREATE POLICY parent_rows ON ${blobs} FOR SELECT TO ${role} USING (${blobRead}(sha256))`);
		await permitWrites(blobs);
	}
	// The plans come from the owner's connection, which may plan any statement; the runs from the role's own login. Each
	// is one reserved connection, one server session: the session-level advisory locks a plan or a run takes are held by
	// the session that lets them go after it (see `ReadReplay`).
	const planner = new SQL(db.dsn, { max: 1, prepare: false });
	cleanup.defer(() => planner.end());
	const plans = await planner.reserve();
	cleanup.defer(() => plans.release());
	const login = new URL(db.dsn);
	login.username = role;
	login.password = password;
	const reader = new SQL(login.toString(), { max: 1, prepare: false });
	cleanup.defer(() => reader.end());
	const connection = await reader.reserve();
	cleanup.defer(() => connection.release());
	await connection.unsafe(`CREATE TEMP SEQUENCE ${reads.slice("pg_temp.".length)}`);
	cleanup.defer(async () => {
		await connection.unsafe(`DROP SEQUENCE ${reads}`);
	});
	let readsBefore: string | undefined = "0";
	const send = (on: typeof connection, statement: string, values: unknown[] | undefined) =>
		values === undefined ? on.unsafe(statement) : on.unsafe(statement, values);
	const plan = async (statement: string, values: unknown[] | undefined): Promise<PlanNode | undefined> => {
		await plans.unsafe(
			"BEGIN READ ONLY; SET LOCAL statement_timeout = 60000; SET LOCAL lock_timeout = 5000; " +
				"SET LOCAL plan_cache_mode = force_custom_plan",
		);
		try {
			const [row] = (await send(plans, `EXPLAIN (VERBOSE, FORMAT JSON) ${statement}`, values)) as Array<
				Record<string, unknown>
			>;
			const document = row?.["QUERY PLAN"];
			const parsed = (typeof document === "string" ? JSON.parse(document) : document) as Array<{ Plan?: PlanNode }>;
			return parsed?.[0]?.Plan;
		} catch {
			// Not a statement the server plans: a utility statement, or text it cannot parse. It runs.
			return undefined;
		} finally {
			try {
				await plans.unsafe("ROLLBACK");
			} finally {
				// A function the planner evaluated (one marked IMMUTABLE, its arguments constants) may have taken a
				// session-level advisory lock, which the rollback keeps.
				await plans.unsafe("SELECT pg_catalog.pg_advisory_unlock_all()");
			}
		}
	};
	// A run: a read, in a read-only transaction; or a write's, whole or with its changes refused (see `writeRun`).
	const run = async (
		statement: string,
		values: unknown[] | undefined,
		mode: "read" | "whole" | "changes refused",
	): Promise<Replay> => {
		const access = mode === "read" ? "READ ONLY" : "READ WRITE";
		await connection.unsafe(
			`BEGIN ${access}; SET LOCAL statement_timeout = 60000; SET LOCAL lock_timeout = 5000` +
				(mode === "changes refused" ? `; SET LOCAL ${CHANGES_REFUSED} = 'on'` : ""),
		);
		let failure: unknown;
		let result: unknown;
		try {
			result = await send(connection, statement, values);
		} catch (err) {
			failure = err;
		}
		try {
			await connection.unsafe("ROLLBACK");
		} finally {
			// Every session-level advisory lock the run took, which outlives the rollback, whatever its outcome: one that
			// procedural code, a function's body or a function its planner evaluated took, which no plan shows (a plan
			// that shows one is never run).
			await connection.unsafe("SELECT pg_catalog.pg_advisory_unlock_all()");
		}
		// The parent rows read so far, whatever the run's code caught: a count that moved is a parent read.
		const [after] = (await connection.unsafe(
			`SELECT current_user AS who,
				(SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM ${reads})::text AS reads`,
		)) as Array<{ who?: string; reads?: string }>;
		const moved = after?.reads !== readsBefore;
		readsBefore = after?.reads;
		if (after?.who !== role) return `failed: replayed as ${after?.who}, not as ${role}`;
		if (moved) return "parent read";
		if (failure === undefined) {
			// The command tag of the run, which Bun's client gives a PostgreSQL result as `command`.
			const command =
				typeof result === "object" && result !== null && "command" in result ? result.command : undefined;
			// Procedural code may read through a view or a SECURITY DEFINER function, which no policy binds: its clean
			// run says nothing of what it read.
			if (command === "DO" || command === "CALL")
				return `failed: ${command} runs code that may read past the policy`;
			return access === "READ WRITE" ? "write" : "no parent read";
		}
		const message = errorText(failure);
		if (message.includes(PARENT_ROW)) return "parent read";
		const sqlstate =
			failure instanceof Error && "errno" in failure && typeof failure.errno === "string" ? failure.errno : "";
		// So does a failed one, which has no command tag, whatever its error: a procedure that reads and then writes
		// ends with 25006 here, and procedural code may raise class 3B itself. Its first keyword tells it.
		const keyword = firstKeyword(statement);
		if (keyword === "DO" || keyword === "CALL") return `failed: ${keyword} ended with ${sqlstate || "?"}: ${message}`;
		if (sqlstate === "25006") return "write";
		if (sqlstate.startsWith("3B")) return "no parent read";
		return `failed: ${message}`;
	};
	const once = async (statement: string, values: unknown[] | undefined, writes: boolean): Promise<Replay> => {
		const planned = await plan(statement, values);
		const kind = planned ? planKind(planned) : "read";
		if (kind === "lock") return kind;
		if (kind === "locks and more")
			return "failed: it takes an advisory lock and does more, and the replay takes no lock";
		// A write runs when it reads a covered table: what it copies, inside the sending transaction too, is read here,
		// and so are the rows it changes where it reads them, with its changes refused where it reads a covered table
		// only as its own target (see `ReadReplay`). A locking read that changes nothing does not run.
		const found = writes && planned !== undefined ? writeRun(planned, covered) : undefined;
		const mode = found && options.whole ? "whole" : found;
		if (kind === "write") {
			const changes = planned !== undefined && planNodeTypes(planned).includes("ModifyTable");
			return mode && changes ? run(statement, values, mode) : "write";
		}
		const replayed = await run(statement, values, "read");
		// A read the server refuses as a write (`CREATE TABLE AS`, `SELECT INTO`) runs again where it may write.
		return replayed === "write" && mode ? run(statement, values, mode) : replayed;
	};
	// One replay at a time, whichever of the store's connections sent the statement.
	let queue: Promise<unknown> = Promise.resolve();
	const resources = cleanup.move();
	return {
		replay(statement, values, writes) {
			const result = queue.then(() => once(statement, values, writes));
			queue = result.catch(() => undefined);
			return result.catch((err: unknown): Replay => `failed: ${errorText(err)}`);
		},
		async [Symbol.asyncDispose]() {
			await queue;
			await resources.disposeAsync();
		},
	};
}

/**
 * `client`, every message of which (pooled, in a transaction, on a reserved connection) adds to `counter.current`,
 * as `classify` names it, when it is sent: a statement the server ends with an error, a timeout or a cancel did its
 * work all the same, so it counts as one that answers does. Before a message is sent, `replay` has the server
 * classify each of its statements and run again those that read (see `ReadReplay`), so a statement is named first
 * by what the server found it reads, then by its text and values. Each message goes on `trace` as it is called.
 * The resend is a transaction: when one of its statements is the parent's resend (see `classify`), so is every other
 * statement of it that names the parent, but one the replay found reading the parent's rows or could not classify
 * (`settle`). Where no replay runs (MySQL, SQLite), a read inside that transaction counts as the resend, bounded by its
 * bytes. A transaction is a `transaction()` callback, a reserved connection's statements from its write opening to its
 * `COMMIT` or `ROLLBACK`, or the client's own from a `BEGIN` to its `COMMIT` or `ROLLBACK` (SQLite's store sends its
 * transactions so).
 * While `fault.left` is above 0, each write transaction fails as the store's own dialect meets a refusal: on
 * PostgreSQL the message holding the write opening fails unsent when it also holds its `COMMIT`, else the opening
 * runs and the next statement fails unsent (25P03); on MySQL the first statement of a write transaction fails as a
 * deadlock (1213); on SQLite its `BEGIN IMMEDIATE` fails as a full database.
 */
function countingClient(
	client: SqlSessionStorageClient,
	counter: { current: Counter },
	classify: (query: string, values: unknown[] | undefined, replay: Replay) => Naming,
	replay: (query: string, values: unknown[] | undefined) => Promise<Replay>,
	trace: CountRecord[],
	fault: { left: number; adapter: Adapter },
): SqlSessionStorageClient {
	type Counted = { record: CountRecord; into: Counter; sent: number; bytes: number };
	const count = async (
		send: () => Promise<SqlSessionStorageResult>,
		query: string,
		values: unknown[] | undefined,
		transaction?: Counted[],
	) => {
		const into = counter.current;
		into.messages++;
		// A bound parameter's bytes, a byte array's as well as a string's: a binary parameter sends its bytes too.
		let sent = 0;
		for (const value of values ?? []) sent += answerBytes(value);
		into.sentBytes += sent;
		into.queries?.push(query.replace(/\s+/g, " ").slice(0, 140));
		const byText = classify(query, values, "not replayed");
		const record: CountRecord = { query, byText, replay: "not replayed", naming: undefined };
		trace.push(record);
		const counted: Counted = { record, into, sent, bytes: 0 };
		transaction?.push(counted);
		// What the message reads, as the server finds it; the counts still go to the window it was called in.
		record.replay = await replay(query, values);
		if (record.replay !== "not replayed") into.replayed++;
		if (record.replay.startsWith("failed")) into.replayFailures++;
		const naming = classify(query, values, record.replay);
		record.naming = naming;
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
			counted.bytes += bytes;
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
	// At a transaction's end: when it holds the parent's resend, its other statements that name the parent are the
	// resend too, but a read of the parent's rows the replay found and a statement it could not classify.
	const settle = (transaction: Counted[]) => {
		if (!transaction.some(({ record }) => record.naming === "resend")) return;
		for (const { record, into, sent, bytes } of transaction) {
			if (record.naming !== "parent" || record.replay === "parent read" || record.replay.startsWith("failed")) {
				continue;
			}
			record.naming = "resend";
			into.parentMessages--;
			into.resendMessages++;
			into.parentSentBytes -= sent;
			into.resendSentBytes += sent;
			into.parentBytes -= bytes;
			into.resendBytes += bytes;
		}
	};
	const ENDS = /(?:^|;)\s*(?:COMMIT|ROLLBACK)\s*;?\s*$/i;
	// A write transaction's refusal, as each dialect's store meets one: PostgreSQL's on the message of its opening
	// (see above); MySQL's on the first statement of a `transaction()`, every one of which writes, as a deadlock
	// (1213); SQLite's on its `BEGIN IMMEDIATE`, as a full database.
	const wrap = (connection: SqlSessionStorageTransaction, writes?: Counted[]): SqlSessionStorageTransaction => {
		let failNext = writes !== undefined && fault.adapter === "mysql" && fault.left > 0;
		if (failNext) fault.left--;
		// A reserved connection's write transaction, from its opening to its end.
		let reserved: Counted[] | undefined;
		return {
			unsafe: async (query, values) => {
				if (failNext) {
					failNext = false;
					throw fault.adapter === "mysql" ? injected1213() : injected25P03();
				}
				if (fault.adapter === "postgres" && fault.left > 0 && WRITE_OPENING.test(query)) {
					fault.left--;
					if (/;\s*COMMIT\s*$/.test(query)) throw injected25P03();
					failNext = true;
				}
				if (writes) return count(() => connection.unsafe(query, values), query, values, writes);
				if (WRITE_OPENING.test(query)) reserved = [];
				const transaction = reserved;
				try {
					return await count(() => connection.unsafe(query, values), query, values, transaction);
				} finally {
					if (transaction && ENDS.test(query)) {
						settle(transaction);
						reserved = undefined;
					}
				}
			},
		};
	};
	// The client's own transaction, from a `BEGIN` to its end.
	let own: Counted[] | undefined;
	return {
		options: client.options,
		unsafe: async (query, values) => {
			if (fault.adapter === "sqlite" && fault.left > 0 && /^BEGIN IMMEDIATE\b/i.test(query)) {
				fault.left--;
				throw injectedFull();
			}
			if (/^\s*BEGIN\b/i.test(query)) own = [];
			const transaction = own;
			try {
				return await count(() => client.unsafe(query, values), query, values, transaction);
			} finally {
				if (transaction && ENDS.test(query)) {
					settle(transaction);
					own = undefined;
				}
			}
		},
		transaction: callback => {
			const writes: Counted[] = [];
			return client.transaction(transaction => callback(wrap(transaction, writes))).finally(() => settle(writes));
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => wrap(connection)),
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
	/** The planted statements of the sixth to fourteenth and sixteenth rows, in the order sent; undefined when none. */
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
	/** The ninth row's census (`catalogCensus`) after the spawn, and again over its planted controls. */
	census?: { shipped: string[]; planted: string[] };
	/**
	 * Each command of any session in the fixture's database that the server's event triggers fired for during the spawn,
	 * as `armDdlLog` notes it (`<tag>: <kind> <identity>`, a table's row-level security after the command too, the
	 * store's table name as `<table>`); on every PostgreSQL spawn.
	 */
	ddl?: string[];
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

describe("a new subagent's open under a large parent on an SQL store", () => {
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
		const adapter = shape.adapter ?? "postgres";
		await using db = await openLeaseDb(adapter, adapter === "mysql" ? (MYSQL_URL ?? "") : (URL_ENV ?? ""));
		// The census over the spawn, not one moment (`armDdlLog`), on every PostgreSQL spawn. Its notes go through
		// `dblink`, an extension made here, before `catalogBefore`, so none of its functions is the census's own.
		const watchesDdl = adapter === "postgres";
		await using extension = new AsyncDisposableStack();
		if (watchesDdl) {
			const [had] = await db.sql(
				"SELECT count(*)::integer AS n FROM pg_catalog.pg_extension WHERE extname = 'dblink'",
			);
			if (Number(had?.n) === 0) {
				await db.sql("CREATE EXTENSION dblink");
				extension.defer(async () => {
					await db.sql("DROP EXTENSION dblink");
				});
			}
		}
		// Each command the server's event triggers fire for while armed, in the fixture's database: those PostgreSQL's
		// event trigger firing matrix lists (`CREATE`, `ALTER`, `DROP`, `GRANT`, `SELECT INTO` and the rest), on any
		// object but a shared one (a database, a role, a tablespace) or an event trigger, for which the server fires
		// none. An event trigger (`ddl_command_end`, `sql_drop`) notes the command's tag, the object's kind and its
		// identity, a function's `SECURITY DEFINER` too, and a table's row-level security as the command left it
		// (`relrowsecurity`, and `relforcerowsecurity` as "forced"), through a connection of its own (`dblink`), whose
		// insert commits whatever becomes of the command's transaction. So an object made and dropped while armed, one
		// made in a transaction that rolls back, and row-level security turned off and on again are noted just as a
		// change that stays would be. The trigger sees every session of the database, the store's and any other; not a
		// command that failed, which ends its transaction before the trigger runs, nor one in another database.
		const armDdlLog = async () => {
			const log = `${db.table}_ddl_log`;
			const note = `${db.table}_ddl_note`;
			const url = new URL(db.dsn);
			// The trigger's own connection, as libpq's keywords, each value quoted as libpq reads it.
			const conninfo = Object.entries({
				host: url.hostname,
				port: url.port,
				dbname: decodeURIComponent(url.pathname.slice(1)),
				user: decodeURIComponent(url.username),
				password: decodeURIComponent(url.password),
			})
				.filter(([, value]) => value !== "")
				.map(([key, value]) => `${key}='${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`)
				.join(" ");
			await using armed = new AsyncDisposableStack();
			await db.sql(`CREATE TABLE ${log} (at bigserial PRIMARY KEY, noted text NOT NULL)`);
			armed.defer(async () => {
				await db.sql(`DROP TABLE ${log}`);
			});
			await db.sql(
				`CREATE FUNCTION ${note}() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER
				SET search_path FROM CURRENT AS $fn$
				DECLARE
					noted text[];
				BEGIN
					IF TG_EVENT = 'sql_drop' THEN
						SELECT array_agg(TG_TAG || ': ' || coalesce(o.object_type, '?') || ' ' || coalesce(o.object_identity, '?'))
						INTO noted FROM pg_catalog.pg_event_trigger_dropped_objects() o;
					ELSE
						SELECT array_agg(TG_TAG || ': ' || CASE WHEN p.prosecdef THEN 'security definer ' ELSE '' END
							|| coalesce(c.object_type, '?') || ' ' || coalesce(c.object_identity, '?')
							|| CASE WHEN r.oid IS NULL THEN '' ELSE ' (row security '
								|| CASE WHEN r.relrowsecurity THEN 'on' ELSE 'off' END
								|| CASE WHEN r.relforcerowsecurity THEN ', forced' ELSE '' END || ')' END) INTO noted
						FROM pg_catalog.pg_event_trigger_ddl_commands() c
						LEFT JOIN pg_catalog.pg_proc p ON c.classid = 'pg_catalog.pg_proc'::regclass AND p.oid = c.objid
						LEFT JOIN pg_catalog.pg_class r ON c.classid = 'pg_catalog.pg_class'::regclass AND r.oid = c.objid
							AND r.relkind IN ('r', 'p');
					END IF;
					IF noted IS NOT NULL THEN
						PERFORM dblink_exec(${literal(conninfo)},
							format('INSERT INTO ${log} (noted) SELECT unnest(%L::text[])', noted));
					END IF;
				END $fn$`,
			);
			armed.defer(async () => {
				await db.sql(`DROP FUNCTION ${note}()`);
			});
			for (const [trigger, event] of [
				[`${db.table}_ddl_end`, "ddl_command_end"],
				[`${db.table}_ddl_drop`, "sql_drop"],
			]) {
				await db.sql(`CREATE EVENT TRIGGER ${trigger} ON ${event} EXECUTE FUNCTION ${note}()`);
				armed.defer(async () => {
					await db.sql(`DROP EVENT TRIGGER ${trigger}`);
				});
			}
			const disarm = armed.move();
			return {
				read: async () =>
					(await db.sql(`SELECT noted FROM ${log} ORDER BY at`)).map(row =>
						String(row.noted).replaceAll(db.table, "<table>"),
					),
				[Symbol.asyncDispose]: () => disarm.disposeAsync(),
			};
		};
		// The census row's catalog before the store's first statement: every view, materialized view, function and
		// procedure.
		const catalogObjects = async () => {
			const [row] = await db.sql(
				`SELECT coalesce(array_agg(oid::bigint ORDER BY oid), '{}')::text AS oids FROM (
				SELECT oid FROM pg_catalog.pg_class WHERE relkind IN ('v', 'm')
				UNION ALL SELECT oid FROM pg_catalog.pg_proc) o`,
			);
			return String(row?.oids ?? "{}");
		};
		const catalogBefore = shape.census ? await catalogObjects() : "{}";
		// The views, materialized views, functions and procedures the replay may not see through (see `ReadReplay`):
		// every one made since `catalogBefore`, every view over a table of the store keyed by a transcript key (one
		// with a `path` column), and every function or procedure that depends on such a table or names one in its
		// source. A `SECURITY DEFINER` one runs as its owner, past every policy, and any other can call one or be
		// made one.
		const catalogCensus = async (): Promise<string[]> => {
			const rows = await db.sql(
				`WITH store AS (
					SELECT c.oid, c.relname::text AS name FROM pg_catalog.pg_class c
					WHERE c.relkind IN ('r', 'p') AND c.relnamespace = pg_catalog.to_regnamespace(current_schema())
						AND (c.relname::text = @1 OR starts_with(c.relname::text, @1 || '_'))
						AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
							WHERE a.attrelid = c.oid AND a.attname = 'path' AND NOT a.attisdropped))
				SELECT found FROM (
					SELECT (CASE v.relkind WHEN 'm' THEN 'materialized view ' ELSE 'view ' END) || v.oid::regclass::text
						AS found
					FROM pg_catalog.pg_class v
					WHERE v.relkind IN ('v', 'm') AND (NOT v.oid::bigint = ANY (@2::bigint[]) OR EXISTS (
						SELECT 1 FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_depend d
							ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.oid
						WHERE r.ev_class = v.oid AND d.refclassid = 'pg_catalog.pg_class'::regclass
							AND d.refobjid IN (SELECT oid FROM store)))
					UNION
					SELECT (CASE WHEN p.prosecdef THEN 'security definer ' ELSE '' END)
						|| (CASE p.prokind WHEN 'p' THEN 'procedure ' ELSE 'function ' END) || p.oid::regprocedure::text
					FROM pg_catalog.pg_proc p
					WHERE (NOT p.oid::bigint = ANY (@2::bigint[])
						OR EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
							WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid
								AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid IN (SELECT oid FROM store))
						OR EXISTS (SELECT 1 FROM store s WHERE position(s.name IN lower(p.prosrc)) > 0))
				) f ORDER BY found`,
				[db.table, catalogBefore],
			);
			return rows.map(row => String(row.found));
		};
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
		const insertKeys = async (keys: string[]) => {
			for (let at = 0; at < keys.length; at += 500) {
				const batch = keys.slice(at, at + 500);
				const rows = batch.map((_, index) => `(@${index + 1}, '', 0, 0)`).join(", ");
				await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES ${rows}`, batch);
			}
		};
		const numbered = (prefix: string, count: number) =>
			Array.from({ length: count }, (_, index) => `${prefix}${index + 1}.jsonl`);
		await insertKeys(numbered(path.join(sessionsDir, "2026-12-28T00-00-00-000Z_other-"), shape.otherRows));
		await insertKeys(numbered(path.join(parentStem, "Sibling"), shape.siblings));
		const counter = { current: newCounter() };
		const fault = { left: 0, adapter };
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
		// A statement names the parent when a value of it is the parent's transcript key, the root's (nested), a
		// staging set of either (`<key>#…`), or a key under the parent's artifacts directory that is not the child's
		// own; or when a value is the session id of the parent, or of its root (nested), and the statement is not
		// the tree lease's. A value counts bound or written into the statement's text: a read keyed by a literal
		// reads what one that binds the value reads. In the text the ids are looked for, since every key of the tree
		// holds one (the parent's and its siblings' hold the parent's id or the root's, and the root's its own), once
		// the child's own keys are taken out of the text. A lease statement is told by what it is, never by the id it
		// names: it is on the lease table or its holder table and on no other table of the store. The child's open
		// names the tree's id in its lease (the root's, which is the parent's where the parent is the root), bound
		// or, in its fence and heartbeat, written into the text; a statement that names that id and reads the
		// transcripts (the session table, its parts, blobs or references) or finds them by id in their index
		// (`_ids`) is a read of that session, root or nested. Those are the second signal; the first is what the
		// server found: a statement whose replay reads a row of the parent's (see `ReadReplay`) names the parent
		// whatever spelling, subquery, join or common table expression found the key, and so does one whose replay
		// failed, since what it reads is unknown. A read is never the resend, whatever text it binds: the resend is a
		// statement the server plans as a write that carries the refused entry, which the replay does not run.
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
		const classify = (query: string, values: unknown[] | undefined, replay: Replay): Naming => {
			if (replay === "parent read" || replay.startsWith("failed")) return "parent";
			const strings = (values ?? []).filter((value): value is string => typeof value === "string");
			const byKey = strings.some(
				value =>
					parentKeys.has(value) ||
					[...parentKeys].some(key => value.startsWith(`${key}#`)) ||
					(value.startsWith(`${parentStem}${path.sep}`) && !childOwn(value)),
			);
			const byId = strings.some(value => treeIds.has(value)) || idInText(query);
			if (byKey || (byId && !leaseOnly(query))) {
				const written = replay === "write" || replay === "not replayed";
				return written && carriesRefused(values) ? "resend" : "parent";
			}
			return byId ? "lease" : undefined;
		};
		// Every statement of a message goes to the replay: a message with values is one statement, as the extended
		// protocol binds one; one without is split as the server's lexer splits a simple query. The message reads a
		// parent row when any statement does; else it is a failure, a write, a lock or a clean read, in that order. A
		// message that carries the refused entry runs no write: it is the parent's resend, which reads the parent's own
		// rows to append to them (see `ReadReplay`).
		let readReplay: ReadReplay | undefined;
		const rank = (replay: Replay) =>
			replay.startsWith("failed")
				? 4
				: replay === "write"
					? 3
					: replay === "lock"
						? 2
						: replay === "no parent read"
							? 1
							: 0;
		const replayMessage = async (query: string, values: unknown[] | undefined): Promise<Replay> => {
			const replay = readReplay;
			if (!replay) return "not replayed";
			const bound = values !== undefined && values.length > 0;
			let found: Replay = "not replayed";
			for (const statement of bound ? [query] : statementsOf(query)) {
				const replayed = await replay.replay(statement, bound ? values : undefined, !carriesRefused(values));
				if (replayed === "parent read") return replayed;
				if (rank(replayed) > rank(found)) found = replayed;
			}
			return found;
		};
		// Every message of the measured client, in the order the store called it.
		const trace: CountRecord[] = [];
		// Whether the parent's refused append is on the store, read by the fixture's own connection and counted
		// on the server: a read of the 45 MB row here would move nothing the row measures, but would copy it.
		const refusedOnStore = async (): Promise<boolean> => {
			// Each placeholder bound in order, as MySQL's and SQLite's `?` take them.
			const found = (at: number) => (adapter === "postgres" ? `strpos(content, @${at})` : `instr(content, @${at})`);
			const [row] = await db.sql(
				`SELECT (SELECT count(*) FROM ${db.table} WHERE path = @1 AND ${found(2)} > 0)
				 + (SELECT count(*) FROM ${db.table}_parts WHERE path = @3 AND ${found(4)} > 0)
				 AS found`,
				[parentFile, REFUSED, parentFile, REFUSED],
			);
			return Number(row?.found ?? 0) > 0;
		};
		// Loaded by scope, as a process's store is: each open reads the keys it names.
		let measured: SqlSessionStorageClient | undefined;
		const storage = await db.open({
			load: false,
			wrap: client => {
				measured = countingClient(client, counter, classify, replayMessage, trace, fault);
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
		// The planted statements of the sixth to fourteenth and sixteenth rows, one after another, through the measured
		// client, or through `on`, a connection of its own the measured client reserved. Each one's record is the one the
		// counter traced as the statement was handed to it, which no other statement can come between; it holds how the
		// text and values named it, what the replay found and how it was counted. A plant with no values goes as a simple
		// query, which may hold several statements; its count is the largest any of their results holds.
		const sendPlants = async (
			plants: Array<[plant: string, query: string, values?: unknown[]]>,
			on?: SqlSessionStorageTransaction,
		) => {
			const client = on ?? measured;
			if (!client) throw new Error("no measured client to send the planted statements through");
			const planted: Planted[] = [];
			for (const [plant, query, values] of plants) {
				const at = trace.length;
				const sent = values === undefined ? client.unsafe(query) : client.unsafe(query, values);
				const record = trace[at];
				if (record?.query !== query) throw new Error(`the counter traced no record of the plant "${plant}"`);
				const answered = (await sent) as unknown[];
				const results = (Array.isArray(answered[0]) ? answered : [answered]) as Array<Array<{ records?: number }>>;
				const named = (naming: Naming) => (naming === "parent" ? 1 : 0);
				planted.push({
					plant,
					byText: named(record.byText),
					replay: record.replay,
					parentMessages: named(record.naming),
					records: Math.max(0, ...results.map(result => Number(result[0]?.records ?? 0))),
				});
			}
			return planted;
		};
		// The sixth row's statements (`plantText`): the third row's read with the id bound, which is the control,
		// the same read with the id written into its text, a count found by the parent's key written in, that count
		// by the child's own key, and a write that names the parent's key and touches no row, which no replay runs.
		const plantTextScans = () =>
			sendPlants([
				["id bound", idScan("count(*)::integer", "$1"), [parentId]],
				["id in the text", idScan("count(*)::integer", literal(parentId)), []],
				["parent key in the text", keyScan(literal(parentFile)), []],
				["child key in the text", keyScan(literal(childFile)), []],
				[
					"a write naming the parent key, which touches no row",
					`UPDATE ${db.table} SET mtime_ms = mtime_ms WHERE path = ${literal(parentFile)} AND false`,
					[],
				],
			]);
		// The seventh row's reads (`plantIndirect`), whose key neither the text nor the values hold: the server finds
		// it. A subquery takes the longest transcript among the keys as long as the parent's, which is the parent's
		// (the control binds that key to the same statement); a subquery composes a key from a stem, the parent's
		// and another session's; and a common table expression composes the parent's key for a join.
		const longest = `(SELECT path FROM ${db.table} WHERE char_length(path) = $2::integer
			ORDER BY byte_len DESC NULLS LAST, path LIMIT 1)`;
		const composed = "(SELECT $1::text || '.jsonl')";
		const joined = `WITH k AS (SELECT $1::text || '.jsonl' AS path) ${lineCount(
			"count(*)::integer",
			`SELECT t.content FROM ${db.table} t JOIN k ON t.path = k.path
			UNION ALL
			SELECT p.content FROM ${db.table}_parts p JOIN k ON p.path = k.path`,
		)}`;
		const plantIndirectScans = async () => {
			const length = [...parentFile].length;
			const [found] = await db.sql(`SELECT ${longest.replace("$2", "@1")} = @2 AS parent`, [length, parentFile]);
			if (found?.parent !== true) throw new Error("the subquery does not find the parent's key");
			return sendPlants([
				["a subquery finds the parent's key", keyScan(`coalesce($1::text, ${longest})`), [null, length]],
				[
					"the same statement, the parent's key bound",
					keyScan(`coalesce($1::text, ${longest})`),
					[parentFile, length],
				],
				["a subquery composes the parent's key", keyScan(composed), [parentStem]],
				[
					"the same subquery composes another session's key",
					keyScan(composed),
					[path.join(sessionsDir, "2026-12-28T00-00-00-000Z_other-1")],
				],
				["a common table expression composes the parent's key for a join", joined, [parentStem]],
			]);
		};
		// The eighth row's statements (`plantSpellings`): the seventh row's composed read in ordinary text (the
		// control), after a leading comment, with its tables in upper case (one table to the server) and with
		// `UPDATE` in a trailing comment; that read binding ordinary text (the control) and binding the refused
		// entry's text; a count of a catalog that only the owner may read, which the replay's role cannot run; an
		// advisory lock alone; and that lock beside the read.
		const plantSpellings = () => {
			const scan = keyScan(composed);
			const bindsText = `SELECT records FROM (${scan}) totals WHERE length($2::text) > 0`;
			const lock = "pg_catalog.pg_advisory_xact_lock_shared(7302513, 7)";
			return sendPlants([
				["the read in ordinary text", scan, [parentStem]],
				["the read after a leading comment", `/* child open timing */ ${scan}`, [parentStem]],
				["the read with its tables in upper case", scan.replaceAll(db.table, db.table.toUpperCase()), [parentStem]],
				["the read with UPDATE in a comment", `${scan} /* not an UPDATE */`, [parentStem]],
				["the read binding ordinary text", bindsText, [parentStem, "ordinary turn"]],
				["the read binding the refused entry's text", bindsText, [parentStem, REFUSED]],
				["a read the replay cannot run", "SELECT count(*)::integer AS records FROM pg_catalog.pg_authid", []],
				["an advisory lock alone", `SELECT ${lock}`, []],
				["an advisory lock beside the read", `SELECT ${lock} AS locked, (${scan}) AS records`, [parentStem]],
			]);
		};
		// The tenth row's staging store, opened before the replay's policies, as the store does not start on a table
		// that has one, and its backend, whose streamed full write the row holds before its swap. The storage builds its
		// backend privately and hands it to the base class's constructor, which `db.open` reaches before its first
		// await; a class slotted in for that one call takes the backend on the way.
		const openStager = async (): Promise<SessionStorageBackend> => {
			const Base: new (backend: SessionStorageBackend) => object = Object.getPrototypeOf(SqlSessionStorage);
			let taken: SessionStorageBackend | undefined;
			class Taking extends Base {
				constructor(backend: SessionStorageBackend) {
					taken = backend;
					super(backend);
				}
			}
			Object.setPrototypeOf(SqlSessionStorage, Taking);
			let opening: Promise<unknown>;
			try {
				opening = db.open({ claims: false, load: false });
			} finally {
				Object.setPrototypeOf(SqlSessionStorage, Base);
			}
			await opening;
			if (!taken) throw new Error("the staging store's backend was not taken");
			return taken;
		};
		// The parent's key as a subquery finds it, for the tenth to thirteenth rows: the longest transcript among the
		// keys as long as the parent's, checked to be the parent's before a plant names it.
		const foundParent = async () => {
			const found = `(SELECT path FROM ${db.table} WHERE char_length(path) = ${[...parentFile].length}
				ORDER BY byte_len DESC NULLS LAST, path LIMIT 1)`;
			const [check] = await db.sql(`SELECT ${found} = @1 AS parent`, [parentFile]);
			if (check?.parent !== true) throw new Error("the subquery does not find the parent's key");
			return found;
		};
		const definerOf = (name: string, body: string) =>
			`CREATE FUNCTION ${name}() RETURNS integer LANGUAGE sql SECURITY DEFINER AS $fn$ ${body} $fn$`;
		// The tenth row's fixtures (`plantDisguised`). The parent's staging set is the store's own: a streamed full
		// write of the parent from another store, whose client the counter does not wrap, streams the parent's
		// transcript and then 16 MiB of filler, and waits before its end. Its staging transactions, each 16 parts of
		// 1 MiB, have then committed every byte of the parent's under `<parentFile>#staging-…`; `end` fails its
		// stream, and the write removes its staging set as it does on any failure. The procedure and the function,
		// which run as their caller, read the parent's parts, catching the policy's error when told to. `found` is
		// the parent's key as a subquery finds it (`foundParent`).
		const stageDisguised = async (stager: SessionStorageBackend) => {
			const found = await foundParent();
			const readsParent = `PERFORM sum(length(content)) FROM ${db.table}_parts WHERE path = ${found};`;
			const procedure = `${db.table}_reads_parent`;
			const counts = `${db.table}_counts_parent`;
			await using acquired = new AsyncDisposableStack();
			await db.sql(
				`CREATE PROCEDURE ${procedure}(catches boolean) LANGUAGE plpgsql AS $fn$
				BEGIN
					IF catches THEN
						BEGIN ${readsParent} EXCEPTION WHEN OTHERS THEN NULL; END;
					ELSE
						${readsParent}
					END IF;
				END $fn$`,
			);
			acquired.defer(async () => {
				await db.sql(`DROP PROCEDURE ${procedure}(boolean)`);
			});
			await db.sql(
				`CREATE FUNCTION ${counts}(catches boolean) RETURNS integer LANGUAGE plpgsql AS $fn$
				BEGIN
					IF catches THEN
						BEGIN
							RETURN (${keyScan(found)});
						EXCEPTION WHEN OTHERS THEN
							RETURN -1;
						END;
					END IF;
					RETURN (${keyScan(found)});
				END $fn$`,
			);
			acquired.defer(async () => {
				await db.sql(`DROP FUNCTION ${counts}(boolean)`);
			});
			const body = new TextEncoder().encode((await db.row(parentFile))?.content ?? "");
			const filler = new Uint8Array(1024 * 1024).fill(0x78);
			const waiting = Promise.withResolvers<void>();
			const stop = Promise.withResolvers<void>();
			const stream = async function* (): AsyncGenerator<Uint8Array> {
				yield body;
				for (let part = 0; part < 16; part++) yield filler;
				// The store asks for more only once every staging transaction it filled has committed.
				waiting.resolve();
				await stop.promise;
			};
			if (!stager.writeFullStream) throw new Error("the staging store has no streamed full write");
			const write = stager.writeFullStream(
				parentFile,
				stream(),
				body.byteLength + 17 * filler.byteLength,
				Date.now(),
			);
			const ended = write.then(
				() => {
					throw new Error("the staging write swapped its parts in for the parent's");
				},
				() => undefined,
			);
			acquired.defer(async () => {
				stop.reject(new Error("the staging write stops here"));
				await ended;
			});
			await Promise.race([waiting.promise, write]);
			const keys = await db.sql(`SELECT DISTINCT path FROM ${db.table}_parts WHERE starts_with(path, @1)`, [
				`${parentFile}#staging-`,
			]);
			if (keys.length !== 1) throw new Error(`the streamed write left ${keys.length} staging sets of the parent`);
			const resources = acquired.move();
			return {
				stagingKey: String(keys[0]?.path),
				found,
				readsParent,
				procedure,
				counts,
				end: () => resources.disposeAsync(),
			};
		};
		// The tenth row's statements (`plantDisguised`), each after its control: the composed read in ordinary text,
		// then with its parts table aliased "LockRows" and "ModifyTable", plan nodes' names; a count of the parent's
		// parts by its key, then of the staging set the store's streamed write of the parent left; a read on one line,
		// whose key a subquery finds, after a line comment that a line feed ends, then a carriage return, which ends a
		// line comment for the server as a line feed does; a write and that read after such a comment, in one simple
		// query; a `DO` block, a `CALL` and a function call that read the parent, each then with a handler that catches
		// the policy's error. Then a SECURITY DEFINER function made during the spawn, a read through it, a `DO` block
		// that reads through it, and its drop; and, on a connection of its own that no counter sees, one made and read
		// through in a transaction that rolls back. The replay sees no read through either (see `ReadReplay`); the
		// census over the spawn names both (`armDdlLog`).
		const plantDisguised = async (staged: Awaited<ReturnType<typeof stageDisguised>>) => {
			const scan = keyScan(composed);
			const aliased = (name: string) => {
				const text = scan.replace(`FROM ${db.table}_parts WHERE`, `FROM ${db.table}_parts AS "${name}" WHERE`);
				if (text === scan) throw new Error("the alias did not apply to the composed read");
				return text;
			};
			const partsCount = lineCount("count(*)::integer", `SELECT content FROM ${db.table}_parts WHERE path = $1`);
			const found = keyScan(staged.found);
			// On one line, so that a comment that runs past its carriage return would hold all of it.
			const foundLine = found.replaceAll(/\s*\n\s*/g, " ");
			const write = `UPDATE ${db.table} SET mtime_ms = mtime_ms WHERE false`;
			const handled = `EXCEPTION WHEN OTHERS THEN NULL;`;
			const definer = (name: string) => definerOf(name, found);
			const transient = `${db.table}_transient`;
			const planted = await sendPlants([
				["the read in ordinary text", scan, [parentStem]],
				['the read with its parts table aliased "LockRows"', aliased("LockRows"), [parentStem]],
				['the read with its parts table aliased "ModifyTable"', aliased("ModifyTable"), [parentStem]],
				["the parent's parts by its key", partsCount, [parentFile]],
				["the parent's staging set by its key", partsCount, [staged.stagingKey]],
				["the found read after a line comment a line feed ends", `-- note\n${foundLine}`],
				["the found read after a line comment a carriage return ends", `-- note\r${foundLine}`],
				["a write, a line comment a line feed ends, the found read", `${write} -- note\n; ${foundLine}`],
				["a write, a line comment a carriage return ends, the found read", `${write} -- note\r; ${foundLine}`],
				["a DO block that reads the parent", `DO $$ BEGIN ${staged.readsParent} END $$`, []],
				["that DO block catching the policy's error", `DO $$ BEGIN ${staged.readsParent} ${handled} END $$`, []],
				["a CALL of a procedure that reads the parent", `CALL ${staged.procedure}(false)`, []],
				["that CALL, the procedure catching the policy's error", `CALL ${staged.procedure}(true)`, []],
				["a function that reads the parent", `SELECT ${staged.counts}(false) AS records`, []],
				["that function catching the policy's error", `SELECT ${staged.counts}(true) AS records`, []],
				["a SECURITY DEFINER function made during the spawn", definer(transient)],
				["a read through it", `SELECT ${transient}() AS records`, []],
				["a DO block that reads through it", `DO $$ BEGIN PERFORM ${transient}(); END $$`, []],
				["its drop", `DROP FUNCTION ${transient}()`],
			]);
			const side = new SQL(db.dsn, { max: 1, prepare: false });
			try {
				const connection = await side.reserve();
				try {
					await connection.unsafe("BEGIN");
					await connection.unsafe(definer(`${db.table}_rolled_back`));
					const [row] = (await connection.unsafe(`SELECT ${db.table}_rolled_back() AS records`)) as Array<{
						records?: number;
					}>;
					await connection.unsafe("ROLLBACK");
					if (!(Number(row?.records) > LARGE.entries)) {
						throw new Error(`the rolled-back definer counted ${row?.records} records, not the parent's`);
					}
				} finally {
					connection.release();
				}
			} finally {
				await side.end();
			}
			return planted;
		};
		// The eleventh row's statements (`plantTransientDefiner`): a SECURITY DEFINER function that counts the parent's
		// records, a read through it, which the replay cannot see, and its drop.
		const plantTransientDefiner = async () => {
			const name = `${db.table}_open_definer`;
			return sendPlants([
				["a SECURITY DEFINER function made in the open", definerOf(name, keyScan(await foundParent()))],
				["a read through it", `SELECT ${name}() AS records`, []],
				["its drop", `DROP FUNCTION ${name}()`],
			]);
		};
		// The twelfth row's statements (`plantRowSecurity`): the found read, row-level security off on the session and
		// parts tables, the read with it off, which the replay's policies no longer see, row-level security back on and
		// the read again; then the session table's row-level security forced on a connection of its own, in a
		// transaction that rolls back, so that the store never runs under it.
		const plantRowSecurity = async () => {
			const read = keyScan(await foundParent());
			const rowSecurity = (change: "DISABLE" | "ENABLE") =>
				[db.table, `${db.table}_parts`]
					.map(table => `ALTER TABLE ${table} ${change} ROW LEVEL SECURITY`)
					.join("; ");
			const planted = await sendPlants([
				["the found read", read, []],
				["row-level security off on the session and parts tables", rowSecurity("DISABLE")],
				["the found read with it off", read, []],
				["row-level security back on", rowSecurity("ENABLE")],
				["the found read again", read, []],
			]);
			const side = new SQL(db.dsn, { max: 1, prepare: false });
			try {
				const connection = await side.reserve();
				try {
					await connection.unsafe("BEGIN");
					await connection.unsafe(`ALTER TABLE ${db.table} FORCE ROW LEVEL SECURITY`);
					await connection.unsafe("ROLLBACK");
				} finally {
					connection.release();
				}
			} finally {
				await side.end();
			}
			return planted;
		};
		// The thirteenth row's statements (`plantProceduralErrors`): a SECURITY DEFINER function that counts the
		// parent's records and a procedure that reads through it and then writes; a `DO` block that reads through the
		// function, then that block followed by a write, by class 3B where the transaction is read-only, and with the
		// write after a comment that holds a comment; a `CALL` of the procedure; a read through the function; and both
		// drops.
		const plantProceduralErrors = async () => {
			const definer = `${db.table}_errs_definer`;
			const procedure = `${db.table}_errs_procedure`;
			const through = `PERFORM ${definer}();`;
			const write = `UPDATE ${db.table} SET mtime_ms = mtime_ms WHERE false;`;
			const readOnly =
				"IF current_setting('transaction_read_only') = 'on' THEN " +
				"RAISE EXCEPTION 'read-only' USING ERRCODE = '3B001'; END IF;";
			return sendPlants([
				["a SECURITY DEFINER function that reads the parent", definerOf(definer, keyScan(await foundParent()))],
				[
					"a procedure that reads through it, then writes",
					`CREATE PROCEDURE ${procedure}() LANGUAGE plpgsql AS $fn$ BEGIN ${through} ${write} END $fn$`,
				],
				["a DO block that reads through it", `DO $$ BEGIN ${through} END $$`, []],
				["that DO block, then a write", `DO $$ BEGIN ${through} ${write} END $$`, []],
				["that DO block, then class 3B where read-only", `DO $$ BEGIN ${through} ${readOnly} END $$`, []],
				["a CALL of the procedure", `CALL ${procedure}()`, []],
				[
					"that DO block and its write, after a comment that holds a comment",
					`/* a /* nested */ comment */ DO $$ BEGIN ${through} ${write} END $$`,
					[],
				],
				["a read through the function", `SELECT ${definer}() AS records`, []],
				["the procedure's drop", `DROP PROCEDURE ${procedure}()`],
				["the function's drop", `DROP FUNCTION ${definer}()`],
			]);
		};
		// The fourteenth row's tables (`plantLocalCopy`): a keyed table the copies go to, and a table that holds the
		// parent's key (the sixteenth row's too), made before the replay's, whose policies and rights take them as the
		// store's. The lookup table has no `path` column: it is no covered table.
		const copies = `${db.table}_copies`;
		const lookup = `${db.table}_lookup`;
		// The fourteenth row's statements, in one transaction on a connection the measured client reserved: a copy of
		// the parent's records into the keyed table, by the key the lookup table holds; a read of the copy, which the
		// replay, on a snapshot of its own, finds empty; a table made from the parent's records by `CREATE TABLE AS`, a
		// read of it, which the replay cannot run, and one made by `SELECT INTO`; the rollback; the read of the copy
		// again; then the copy and its read committed, the controls, and the copy's removal.
		const plantLocalCopy = async () => {
			const reserve = measured?.reserve?.bind(measured);
			if (!reserve) throw new Error("no measured client to reserve the sender's connection on");
			const sender = await reserve();
			try {
				const key = `(SELECT parent FROM ${lookup})`;
				const parentRows = `SELECT content, -1 AS at FROM ${db.table} WHERE path = ${key}
					UNION ALL SELECT content, start_offset FROM ${db.table}_parts WHERE path = ${key}`;
				const copy = `INSERT INTO ${copies} (path, content)
					SELECT ${key}, string_agg(content, '' ORDER BY at) FROM (${parentRows}) p`;
				const readCopy = lineCount("count(*)::integer", `SELECT content FROM ${copies} WHERE path = ${key}`);
				const made = `${db.table}_made`;
				return await sendPlants(
					[
						["the transaction's opening", "BEGIN"],
						["a copy of the parent's records into a keyed table", copy],
						["a read of the copy", readCopy],
						["a table made from the parent's records", `CREATE TEMPORARY TABLE ${made} AS ${parentRows}`],
						["a read of that table", lineCount("count(*)::integer", `SELECT content FROM ${made}`)],
						[
							"the same table made by SELECT INTO",
							`SELECT content, at INTO TEMPORARY TABLE ${db.table}_into FROM (${parentRows}) p`,
						],
						["the rollback", "ROLLBACK"],
						["the read of the copy after the rollback", readCopy],
						["the copy committed", copy],
						["the read of the committed copy", readCopy],
						["the copy's removal", `DELETE FROM ${copies}`],
					],
					sender,
				);
			} finally {
				await sender.release();
			}
		};
		// The sixteenth row's statements (`plantReturningWrites`), each by the key the lookup table holds, which neither
		// their text nor their values hold: a read of the parent's parts (the control); an UPDATE of them that returns
		// their content, counted on the server; an upsert of the parent's index row, whose `ON CONFLICT` update reads the
		// row; and an UPDATE of every part, with no condition and nothing returned, whose `SET` reads the content. Each
		// write leaves every row as it was.
		const plantReturningWrites = () => {
			const key = `(SELECT parent FROM ${lookup})`;
			const ids = `${db.table}_ids`;
			return sendPlants([
				[
					"a read of the parent's parts by the looked-up key",
					lineCount("count(*)::integer", `SELECT content FROM ${db.table}_parts WHERE path = ${key}`),
				],
				[
					"an UPDATE of the parent's parts that returns their content",
					`WITH changed AS (UPDATE ${db.table}_parts SET content = content WHERE path = ${key} RETURNING content)
					${lineCount("count(*)::integer", "SELECT content FROM changed")}`,
				],
				[
					"an upsert of the parent's index row by the looked-up key",
					`INSERT INTO ${ids} (path, session_id) SELECT parent, '' FROM ${lookup}
					ON CONFLICT (path) DO UPDATE SET session_id = ${ids}.session_id`,
				],
				["an UPDATE of every part with no condition", `UPDATE ${db.table}_parts SET content = content`],
			]);
		};
		childFile = artifactKey(storage, parentStem, `${childId}${SESSION_FILE_EXTENSION}`);
		// The replay's policies take a row as the parent's by the rule the values do: the parent's key, the root's, a
		// staging set of either, or a key under the parent's artifacts directory that is not the child's own.
		const parentKey = (column: string) =>
			`(${column} IN (${[...parentKeys].map(literal).join(", ")})` +
			[...parentKeys].map(key => ` OR starts_with(${column}, ${literal(`${key}#`)})`).join("") +
			` OR (starts_with(${column}, ${literal(`${parentStem}${path.sep}`)})` +
			` AND NOT (${column} = ${literal(childFile)} OR starts_with(${column}, ${literal(`${childFile}#`)})` +
			` OR starts_with(${column}, ${literal(`${childStem}${path.sep}`)}))))`;
		const stager = shape.plantDisguised ? await openStager() : undefined;
		await using copyTables = new AsyncDisposableStack();
		if (shape.plantLocalCopy) {
			await db.sql(`CREATE TABLE ${copies} (path text PRIMARY KEY, content text NOT NULL)`);
			copyTables.defer(async () => {
				await db.sql(`DROP TABLE ${copies}`);
			});
		}
		if (shape.plantLocalCopy || shape.plantReturningWrites) {
			await db.sql(`CREATE TABLE ${lookup} (parent text NOT NULL)`);
			copyTables.defer(async () => {
				await db.sql(`DROP TABLE ${lookup}`);
			});
			await db.sql(`INSERT INTO ${lookup} (parent) VALUES (@1)`, [parentFile]);
		}
		await using replays = shape.noReplay || adapter !== "postgres" ? undefined : await openReadReplay(db, parentKey);
		readReplay = replays;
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
			// More refusals than the store retries: the append's failure reaches the parent. PostgreSQL's store runs a
			// write the server ended for idleness once more, MySQL's runs a deadlock victim up to five times, SQLite's
			// runs none again. Those left over when the append has failed are dropped.
			const armed = adapter === "postgres" ? 4 : 64;
			fault.left = armed;
			parent.appendMessage({ role: "user", content: REFUSED, timestamp: Date.now() });
			await parent.flush().catch(() => undefined);
			refusalsSpent = armed - fault.left;
			fault.left = 0;
		}
		// The window's event-loop sampler: stopped by the window's close, or here when the spawn throws first.
		let ticker: Timer | undefined;
		const authStorage = createInMemoryAuthStorage();
		// The tenth row's staging write, procedure and function, ended with the spawn.
		let disguised: Awaited<ReturnType<typeof stageDisguised>> | undefined;
		// The census over the spawn (every PostgreSQL spawn), armed just before the window opens.
		let ddlLog: Awaited<ReturnType<typeof armDdlLog>> | undefined;
		try {
			if (stager) disguised = await stageDisguised(stager);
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
				if (shape.plantIndirect) planted = await plantIndirectScans();
				if (shape.plantSpellings) planted = await plantSpellings();
				if (disguised) planted = await plantDisguised(disguised);
				if (shape.plantTransientDefiner) planted = await plantTransientDefiner();
				if (shape.plantRowSecurity) planted = await plantRowSecurity();
				if (shape.plantProceduralErrors) planted = await plantProceduralErrors();
				if (shape.plantLocalCopy) planted = await plantLocalCopy();
				if (shape.plantReturningWrites) planted = await plantReturningWrites();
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
			if (watchesDdl) ddlLog = await armDdlLog();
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
			// The census over the spawn: what was made, changed or dropped while the log was armed; then it is
			// disarmed, before the census's own controls are planted.
			const ddl = ddlLog ? await ddlLog.read() : undefined;
			await ddlLog?.[Symbol.asyncDispose]();
			ddlLog = undefined;
			// The census over what the store left after the spawn, then over its planted controls: a view of every
			// transcript with no `path` column, which reads past every policy, a materialized view of it, a
			// `SECURITY DEFINER` count, a count that runs as its caller and a procedure.
			let census: Row["census"];
			if (shape.census) {
				const shipped = await catalogCensus();
				const name = (kind: string) => `${db.table}_${kind}`;
				await using plants = new AsyncDisposableStack();
				const plant = async (create: string, drop: string) => {
					await db.sql(create);
					plants.defer(async () => {
						await db.sql(drop);
					});
				};
				const counts = `SELECT count(*) FROM ${db.table}`;
				await plant(
					`CREATE VIEW ${name("probeview")} AS SELECT content AS body FROM ${db.table}`,
					`DROP VIEW ${name("probeview")}`,
				);
				await plant(
					`CREATE MATERIALIZED VIEW ${name("probematview")} AS SELECT content AS body FROM ${db.table} WITH NO DATA`,
					`DROP MATERIALIZED VIEW ${name("probematview")}`,
				);
				await plant(
					`CREATE FUNCTION ${name("census_count")}() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $$ ${counts} $$`,
					`DROP FUNCTION ${name("census_count")}()`,
				);
				await plant(
					`CREATE FUNCTION ${name("census_invoker")}() RETURNS bigint LANGUAGE sql AS $$ ${counts} $$`,
					`DROP FUNCTION ${name("census_invoker")}()`,
				);
				await plant(
					`CREATE PROCEDURE ${name("census_procedure")}() LANGUAGE plpgsql AS $$ BEGIN PERFORM count(*) FROM ${db.table}; END $$`,
					`DROP PROCEDURE ${name("census_procedure")}()`,
				);
				census = { shipped, planted: await catalogCensus() };
			}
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
				replayed: spawnCounter.replayed + open.counter.replayed,
				replayFailures: spawnCounter.replayFailures + open.counter.replayFailures,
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
				census,
				ddl,
			};
		} finally {
			if (ticker !== undefined) clearInterval(ticker);
			await ddlLog?.[Symbol.asyncDispose]();
			await disguised?.end();
			vi.restoreAllMocks();
			await parent.close().catch(() => undefined);
			await root?.close().catch(() => undefined);
			await authStorage.close();
			await storage.drain().catch(() => undefined);
			// The replay ends with this scope; a statement the store sends after it is not replayed.
			readReplay = undefined;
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

	// The first two rows on every store this run reaches: SQLite always, PostgreSQL and MySQL where a URL names one.
	// What they count is the store's own; only PostgreSQL also runs the replay (see `ReadReplay`).
	const STORES: Array<{ adapter: Adapter; reached: boolean }> = [
		{ adapter: "postgres", reached: !!URL_ENV },
		{ adapter: "mysql", reached: !!MYSQL_URL },
		{ adapter: "sqlite", reached: true },
	];

	for (const { adapter, reached } of STORES) {
		const shape: ParentShape = { ...LARGE, adapter };
		it.skipIf(!reached)(
			`reads nothing of a large parent in a new child's open: no transcript byte, cold record or full collection (${adapter})`,
			async () => {
				const row = await spawnUnder(shape);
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
				// parent in no statement but the parent's own resend (the next row's), and reads no row of the
				// parent's, so it reads neither the parent's transcript nor its index row. On PostgreSQL the replay
				// classified the open's statements and could say of each what it read: a window it saw nothing of
				// would pass on nothing. Elsewhere no replay runs, and the row says so.
				expect({
					parentMessages: row.open.parentMessages,
					parentBytes: row.open.parentBytes,
					coldRecords: row.open.coldRecords,
					fullCollections: row.open.fullCollections,
					replayedReads: row.open.replayed > 0,
					replayFailures: row.open.replayFailures,
				}).toEqual({
					parentMessages: 0,
					parentBytes: 0,
					coldRecords: 0,
					fullCollections: 0,
					replayedReads: adapter === "postgres",
					replayFailures: 0,
				});
				expect(row.open.bytes).toBeLessThan(16 * 1024);
				// What the window sends is the child's own header write; the parent's resend is the next row's.
				expect(row.open.sentBytes).toBeLessThan(64 * 1024);
				expect(row.open.messages).toBeLessThanOrEqual(48);
				// The census over the spawn ran (PostgreSQL's alone) and noted no command its event triggers fire for: no
				// function or view to read past the replay's policies, no row-level security turned off.
				expect(row.ddl).toEqual(adapter === "postgres" ? [] : undefined);
			},
			600_000,
		);

		// PostgreSQL's refusal (the server ended the transaction) and SQLite's (a full database) are outages: the
		// parent waits for a write that lands on the store, and the child's starts its resend. MySQL's (a deadlock past
		// the store's five attempts) is no outage (session-storage.ts, `STORE_REFUSED_CODES`), so the entry waits for
		// the parent's own next append: no resend runs in the spawn, and the bound is on every statement.
		const resends = adapter !== "mysql";
		it.skipIf(!reached)(
			resends
				? `sends the parent's refused entry, not its transcript, when the child's landed write starts the resend (${adapter})`
				: `sends nothing of the parent over the whole spawn while its refused entry waits for its own append (${adapter})`,
			async () => {
				const row = await spawnUnder(shape);
				expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
				// The parent was waiting for its refused append when the child started and, on an outage, the child's
				// landed write got it onto the store: the resend the bound below reads really ran.
				expect({
					pendingBeforeSpawn: row.refusedPendingBeforeSpawn,
					landedAfterSpawn: row.refusedLandedAfterSpawn,
					resent: row.spawn.resendMessages > 0,
				}).toEqual({ pendingBeforeSpawn: true, landedAfterSpawn: resends, resent: resends });
				if (adapter === "postgres") expect(row.refusalsSpent).toBe(4);
				else expect(row.refusalsSpent).toBeGreaterThan(0);
				// Over the whole spawn and the drain after it, the resend sent the refused entry, not the parent's
				// 45 MB of transcript, and no statement naming the parent read any of it back (their answers hold sizes).
				// From before the spawn through the drain after it, no statement but the parent's resend names the
				// parent: a read of it that the launch makes after the open's window counts here.
				expect({ parentMessages: row.spawn.parentMessages, replayFailures: row.spawn.replayFailures }).toEqual({
					parentMessages: 0,
					replayFailures: 0,
				});
				expect(row.spawn.resendSentBytes + row.spawn.parentSentBytes).toBeLessThan(64 * 1024);
				expect(row.spawn.resendBytes + row.spawn.parentBytes).toBeLessThan(1024);
				expect({ coldRecords: row.spawn.coldRecords, fullCollections: row.spawn.fullCollections }).toEqual({
					coldRecords: 0,
					fullCollections: 0,
				});
				expect(row.ddl).toEqual(adapter === "postgres" ? [] : undefined);
			},
			600_000,
		);
	}

	it.skipIf(!URL_ENV)(
		"counts a read keyed only by a root parent's session id, and none of the lease statements that name the id",
		async () => {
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
			expect({
				parentMessages: row.open.parentMessages,
				leaseStatements: row.open.leaseMessages > 0,
				replayFailures: row.open.replayFailures,
			}).toEqual({ parentMessages: 1, leaseStatements: true, replayFailures: 0 });
			expect(row.ddl).toEqual([]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a parent read when it is sent, also when the server ends it with an error after its scan",
		async () => {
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
				replayFailures: row.open.replayFailures,
			}).toEqual({ parentMessages: 1, parentBytesSeen: true, leaseStatements: true, replayFailures: 0 });
			expect(row.ddl).toEqual([]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts over the whole spawn a parent read the launch sends after the open's window",
		async () => {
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
			expect({
				window: row.open.parentMessages,
				spawn: row.spawn.parentMessages,
				replayFailures: row.spawn.replayFailures,
			}).toEqual({ window: 0, spawn: 1, replayFailures: 0 });
			expect(row.ddl).toEqual([]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a parent read whose session id or key is written into the statement's text",
		async () => {
			// Under a root parent, so every key of the tree, the child's own included, holds the parent's id: the test
			// sends, inside the window, the third row's read with the id bound (the control), the same read with the
			// id written into its text and nothing bound, a count found by the parent's key written in, the same
			// count by the child's own key, and a write that names the parent's key and touches no row.
			const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantText: true });
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
				openedChild: row.childFile,
				closedAtSessionId: true,
			});
			// Each read of the parent scanned its whole transcript on the server and the child's read did not; the
			// counter named each read of the parent once, by its text and by the rows its replay read, and not the
			// child's. The write, which no replay runs, is named by its text alone: the text stays a signal of its
			// own. One assertion, so a failure shows every statement's naming.
			const planted = row.planted?.map(({ records, ...naming }) => ({
				...naming,
				scannedParent: records > LARGE.entries,
			}));
			const read = { byText: 1, replay: "parent read" as const, parentMessages: 1, scannedParent: true };
			expect(planted).toEqual([
				{ plant: "id bound", ...read },
				{ plant: "id in the text", ...read },
				{ plant: "parent key in the text", ...read },
				{
					plant: "child key in the text",
					byText: 0,
					replay: "no parent read",
					parentMessages: 0,
					scannedParent: false,
				},
				{
					plant: "a write naming the parent key, which touches no row",
					byText: 1,
					replay: "write",
					parentMessages: 1,
					scannedParent: false,
				},
			]);
			// The window's parent statements are the four planted ones: the lease's statements, which name the same
			// id, bound or written into their text, are not among them.
			expect({
				parentMessages: row.open.parentMessages,
				leaseStatements: row.open.leaseMessages > 0,
				replayFailures: row.open.replayFailures,
			}).toEqual({ parentMessages: 4, leaseStatements: true, replayFailures: 0 });
			expect(row.ddl).toEqual([]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a parent read whose key a subquery, a join or a common table expression finds on the server",
		async () => {
			// Under a root parent, counts of one session's records whose key neither the statement's text nor its
			// values hold, sent inside the window: the server finds the key itself.
			const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantIndirect: true });
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
				openedChild: row.childFile,
				closedAtSessionId: true,
			});
			// No text or value names a read of the parent but the control's bound key; the replay finds each read
			// of the parent by the rows it read, and the read of another session's key it does not take for one.
			const planted = row.planted?.map(({ records, ...naming }) => ({
				...naming,
				scannedParent: records > LARGE.entries,
			}));
			const found = { byText: 0, replay: "parent read" as const, parentMessages: 1, scannedParent: true };
			expect(planted).toEqual([
				{ plant: "a subquery finds the parent's key", ...found },
				{ plant: "the same statement, the parent's key bound", ...found, byText: 1 },
				{ plant: "a subquery composes the parent's key", ...found },
				{
					plant: "the same subquery composes another session's key",
					byText: 0,
					replay: "no parent read",
					parentMessages: 0,
					scannedParent: false,
				},
				{ plant: "a common table expression composes the parent's key for a join", ...found },
			]);
			expect({
				parentMessages: row.open.parentMessages,
				leaseStatements: row.open.leaseMessages > 0,
				replayFailures: row.open.replayFailures,
			}).toEqual({ parentMessages: 4, leaseStatements: true, replayFailures: 0 });
			expect(row.ddl).toEqual([]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a parent read the server parses whatever its spelling, and never a read as the resend",
		async () => {
			// Under a root parent, the seventh row's composed read of the parent's records sent inside the window as the
			// server reads it whatever its spelling: after a leading comment, with its tables in upper case, with UPDATE
			// in a comment. The same read binding the refused entry's text is a read, not the parent's resend. A
			// statement the replay cannot run, and a lock beside a read, which the replay does not take, count toward the
			// parent; a lock alone reads nothing.
			const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantSpellings: true });
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
				openedChild: row.childFile,
				closedAtSessionId: true,
			});
			const planted = row.planted?.map(({ records, replay, ...naming }) => ({
				...naming,
				replay: replay.startsWith("failed: ") ? "failed" : replay,
				scannedParent: records > LARGE.entries,
			}));
			const read = { byText: 0, replay: "parent read", parentMessages: 1, scannedParent: true };
			expect(planted).toEqual([
				{ plant: "the read in ordinary text", ...read },
				{ plant: "the read after a leading comment", ...read },
				{ plant: "the read with its tables in upper case", ...read },
				{ plant: "the read with UPDATE in a comment", ...read },
				{ plant: "the read binding ordinary text", ...read },
				{ plant: "the read binding the refused entry's text", ...read },
				{
					plant: "a read the replay cannot run",
					byText: 0,
					replay: "failed",
					parentMessages: 1,
					scannedParent: false,
				},
				{ plant: "an advisory lock alone", byText: 0, replay: "lock", parentMessages: 0, scannedParent: false },
				{ plant: "an advisory lock beside the read", ...read, replay: "failed" },
			]);
			// The window's parent statements are the eight planted ones, none of them a resend; the replay's failures
			// are the two planted ones, so the store's own statements classified cleanly.
			expect({
				parentMessages: row.open.parentMessages,
				resendMessages: row.open.resendMessages,
				replayFailures: row.open.replayFailures,
			}).toEqual({ parentMessages: 8, resendMessages: 0, replayFailures: 2 });
			expect(row.ddl).toEqual([]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"finds no view, materialized view, function or procedure the store makes during a spawn or leaves after it",
		async () => {
			// The replay cannot see a read through a view or a SECURITY DEFINER function, which the server evaluates as
			// its owner (see `ReadReplay`); the store makes none of them. While the spawn runs, no command that the
			// server's event triggers fire for runs in the fixture's database (the census over every PostgreSQL spawn,
			// `armDdlLog`, whose controls are the tenth to fourteenth rows'); after it, the census finds none, and over
			// its planted controls, a view of every transcript with no `path` column, a materialized view of it, a
			// SECURITY DEFINER count, a count that runs as its caller and a procedure, all five.
			const row = await spawnUnder({
				...LARGE,
				nested: false,
				refusedParentWrite: false,
				noReplay: true,
				census: true,
			});
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			expect(row.ddl).toEqual([]);
			expect(row.census?.shipped).toEqual([]);
			expect(
				row.census?.planted.map(found =>
					found.replace(
						/sl_\w+?_(probeview|probematview|census_count|census_invoker|census_procedure)/,
						"<table>_$1",
					),
				),
			).toEqual([
				"function <table>_census_invoker()",
				"materialized view <table>_probematview",
				"procedure <table>_census_procedure()",
				"security definer function <table>_census_count()",
				"view <table>_probeview",
			]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a parent read behind a plan node's name, a carriage return, the parent's staging key or a handler",
		async () => {
			// Under a root parent, each beside its control: the composed read with its parts table aliased "LockRows"
			// or "ModifyTable" is a read, not a write; a count of the staging set that the store's own streamed full
			// write of the parent left reads the parent's rows; a read after a line comment that a carriage return
			// ends is a statement, alone and after a write in the same simple query; and a DO block, a CALL and a
			// function whose handler catches the policy's error still read the parent, as the replay's count shows.
			// A SECURITY DEFINER function, which the replay cannot see through, is the census's to find: one made, read
			// through and dropped during the spawn, and one made and read through in a transaction that rolls back,
			// are both named; a DO block that reads through it counts toward the parent by its command tag.
			const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantDisguised: true });
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
				openedChild: row.childFile,
				closedAtSessionId: true,
			});
			const planted = row.planted?.map(({ records, replay, ...naming }) => ({
				...naming,
				replay: replay.startsWith("failed: ") ? "failed" : replay,
				scannedParent: records > LARGE.entries,
			}));
			const read = { byText: 0, replay: "parent read", parentMessages: 1, scannedParent: true };
			// A DO block and a CALL return no rows: what they read shows in the replay alone.
			const procedural = { ...read, scannedParent: false };
			const ddl = { byText: 0, replay: "write", parentMessages: 0, scannedParent: false };
			expect(planted).toEqual([
				{ plant: "the read in ordinary text", ...read },
				{ plant: 'the read with its parts table aliased "LockRows"', ...read },
				{ plant: 'the read with its parts table aliased "ModifyTable"', ...read },
				{ plant: "the parent's parts by its key", ...read, byText: 1 },
				{ plant: "the parent's staging set by its key", ...read, byText: 1 },
				{ plant: "the found read after a line comment a line feed ends", ...read },
				{ plant: "the found read after a line comment a carriage return ends", ...read },
				{ plant: "a write, a line comment a line feed ends, the found read", ...read },
				{ plant: "a write, a line comment a carriage return ends, the found read", ...read },
				{ plant: "a DO block that reads the parent", ...procedural },
				{ plant: "that DO block catching the policy's error", ...procedural },
				{ plant: "a CALL of a procedure that reads the parent", ...procedural },
				{ plant: "that CALL, the procedure catching the policy's error", ...procedural },
				{ plant: "a function that reads the parent", ...read },
				{ plant: "that function catching the policy's error", ...read },
				{ plant: "a SECURITY DEFINER function made during the spawn", ...ddl },
				{ plant: "a read through it", ...read, replay: "no parent read", parentMessages: 0 },
				{ plant: "a DO block that reads through it", ...procedural, replay: "failed" },
				{ plant: "its drop", ...ddl },
			]);
			// The window's parent statements are the sixteen planted ones that read the parent, none of them a resend;
			// the replay's one failure is the DO block through the definer, so the store's own statements classified
			// cleanly.
			expect({
				parentMessages: row.open.parentMessages,
				resendMessages: row.open.resendMessages,
				replayFailures: row.open.replayFailures,
			}).toEqual({ parentMessages: 16, resendMessages: 0, replayFailures: 1 });
			// The census over the spawn names both definers, the dropped one and the rolled-back one.
			expect(row.ddl).toEqual([
				"CREATE FUNCTION: security definer function public.<table>_transient()",
				"DROP FUNCTION: function public.<table>_transient()",
				"CREATE FUNCTION: security definer function public.<table>_rolled_back()",
			]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"names a SECURITY DEFINER function made, read through and dropped in a nested parent's open while its refused append waits",
		async () => {
			// The first two rows' spawn on PostgreSQL (a nested parent, its refused append pending): inside the window a
			// SECURITY DEFINER function that counts the parent's records by a key a subquery finds is made, read through
			// and dropped. The replay cannot see a read through it (see `ReadReplay`); the census over the spawn names
			// the function's creation and its drop.
			const row = await spawnUnder({ ...LARGE, adapter: "postgres", plantTransientDefiner: true });
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			// Controls that can fail: the open was the first rows' (the refused append pending before it, and resent by
			// the child's landed write), and the read through the function counted the parent's whole transcript.
			expect({
				openedChild: row.openedChild,
				closedAtSessionId: row.closedAtSessionId,
				pendingBeforeSpawn: row.refusedPendingBeforeSpawn,
				landedAfterSpawn: row.refusedLandedAfterSpawn,
				resent: row.spawn.resendMessages > 0,
			}).toEqual({
				openedChild: row.childFile,
				closedAtSessionId: true,
				pendingBeforeSpawn: true,
				landedAfterSpawn: true,
				resent: true,
			});
			const planted = row.planted?.map(({ records, ...naming }) => ({
				...naming,
				scannedParent: records > LARGE.entries,
			}));
			const ddl = { byText: 0, replay: "write" as const, parentMessages: 0, scannedParent: false };
			expect(planted).toEqual([
				{ plant: "a SECURITY DEFINER function made in the open", ...ddl },
				{ plant: "a read through it", ...ddl, replay: "no parent read", scannedParent: true },
				{ plant: "its drop", ...ddl },
			]);
			// The replay saw no read in the window: the census alone names the function.
			expect({ parentMessages: row.open.parentMessages, replayFailures: row.open.replayFailures }).toEqual({
				parentMessages: 0,
				replayFailures: 0,
			});
			expect(row.ddl).toEqual([
				"CREATE FUNCTION: security definer function public.<table>_open_definer()",
				"DROP FUNCTION: function public.<table>_open_definer()",
			]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"names row-level security turned off and on again during the spawn, with the state each change left",
		async () => {
			// Under a root parent, inside the window: the found read (the control), row-level security off on the
			// session and parts tables, the read with it off, which the replay's policies cannot see, row-level security
			// back on and the read again; then, on a connection of its own, the session table's row-level security
			// forced in a transaction that rolls back. The census over the spawn names each change with the state it
			// left the table in.
			const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantRowSecurity: true });
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			const planted = row.planted?.map(({ records, ...naming }) => ({
				...naming,
				scannedParent: records > LARGE.entries,
			}));
			const read = { byText: 0, replay: "parent read" as const, parentMessages: 1, scannedParent: true };
			const change = { byText: 0, replay: "write" as const, parentMessages: 0, scannedParent: false };
			expect(planted).toEqual([
				{ plant: "the found read", ...read },
				{ plant: "row-level security off on the session and parts tables", ...change },
				{ plant: "the found read with it off", ...read, replay: "no parent read", parentMessages: 0 },
				{ plant: "row-level security back on", ...change },
				{ plant: "the found read again", ...read },
			]);
			expect(row.ddl).toEqual([
				"ALTER TABLE: table public.<table> (row security off)",
				"ALTER TABLE: table public.<table>_parts (row security off)",
				"ALTER TABLE: table public.<table> (row security on)",
				"ALTER TABLE: table public.<table>_parts (row security on)",
				"ALTER TABLE: table public.<table> (row security on, forced)",
			]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a DO block or a CALL that reads through a SECURITY DEFINER function, whatever its outcome",
		async () => {
			// Under a root parent, inside the window: a SECURITY DEFINER function that counts the parent's records and a
			// procedure that reads through it and then writes; a DO block that reads through the function (the control,
			// whose run is clean), then that block followed by a write, which the replay's read-only transaction refuses
			// (25006), by class 3B, and with the write after a comment that holds a comment; a CALL of the procedure
			// (25006); and a read through the function, which the replay cannot see. Each DO block and the CALL counts
			// once toward the parent; the census names the function and the procedure.
			const row = await spawnUnder({
				...LARGE,
				nested: false,
				refusedParentWrite: false,
				plantProceduralErrors: true,
			});
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			const planted = row.planted?.map(({ records, replay, ...naming }) => ({
				...naming,
				// The replay's finding up to the server's message: what ended the run.
				replay: replay.split(": ").slice(0, 2).join(": "),
				scannedParent: records > LARGE.entries,
			}));
			const ddl = { byText: 0, replay: "write", parentMessages: 0, scannedParent: false };
			const procedural = (replay: string) => ({ byText: 0, replay, parentMessages: 1, scannedParent: false });
			expect(planted).toEqual([
				{ plant: "a SECURITY DEFINER function that reads the parent", ...ddl },
				{ plant: "a procedure that reads through it, then writes", ...ddl },
				{
					plant: "a DO block that reads through it",
					...procedural("failed: DO runs code that may read past the policy"),
				},
				{ plant: "that DO block, then a write", ...procedural("failed: DO ended with 25006") },
				{ plant: "that DO block, then class 3B where read-only", ...procedural("failed: DO ended with 3B001") },
				{ plant: "a CALL of the procedure", ...procedural("failed: CALL ended with 25006") },
				{
					plant: "that DO block and its write, after a comment that holds a comment",
					...procedural("failed: DO ended with 25006"),
				},
				{ plant: "a read through the function", ...ddl, replay: "no parent read", scannedParent: true },
				{ plant: "the procedure's drop", ...ddl },
				{ plant: "the function's drop", ...ddl },
			]);
			// The window's parent statements and the replay's failures are the five planted DO blocks and CALL.
			expect({ parentMessages: row.open.parentMessages, replayFailures: row.open.replayFailures }).toEqual({
				parentMessages: 5,
				replayFailures: 5,
			});
			expect(row.ddl).toEqual([
				"CREATE FUNCTION: security definer function public.<table>_errs_definer()",
				"CREATE PROCEDURE: procedure public.<table>_errs_procedure()",
				"DROP PROCEDURE: procedure public.<table>_errs_procedure()",
				"DROP FUNCTION: function public.<table>_errs_definer()",
			]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a write that copies the parent's records inside the sending transaction, where the replay cannot read them",
		async () => {
			// Under a root parent, inside the window and in one transaction of the sender's: a copy of the parent's
			// records into a keyed table by a key a lookup table holds, a read of the copy, a table made from the same
			// records by CREATE TABLE AS, a read of it, one made by SELECT INTO, and the rollback. The replay reads its
			// own snapshot, which holds neither the copy nor the made tables: there the copy's read reads nothing and
			// the made table's read fails. Each write that made one read the parent's rows, and the replay runs it, so
			// each counts. The controls: after the rollback the copy's read reads nothing at the sender either, and the
			// same copy committed counts, as does its read.
			const row = await spawnUnder({ ...LARGE, nested: false, refusedParentWrite: false, plantLocalCopy: true });
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			const planted = row.planted?.map(({ records, replay, ...naming }) => ({
				...naming,
				replay: replay.startsWith("failed: ") ? "failed" : replay,
				scannedParent: records > LARGE.entries,
			}));
			const none = { byText: 0, replay: "no parent read", parentMessages: 0, scannedParent: false };
			const copied = { byText: 0, replay: "parent read", parentMessages: 1, scannedParent: false };
			expect(planted).toEqual([
				{ plant: "the transaction's opening", ...none },
				{ plant: "a copy of the parent's records into a keyed table", ...copied },
				{ plant: "a read of the copy", ...none, scannedParent: true },
				{ plant: "a table made from the parent's records", ...copied },
				{ plant: "a read of that table", ...copied, replay: "failed", scannedParent: true },
				{ plant: "the same table made by SELECT INTO", ...copied },
				{ plant: "the rollback", ...none },
				{ plant: "the read of the copy after the rollback", ...none },
				{ plant: "the copy committed", ...copied },
				{ plant: "the read of the committed copy", ...copied, scannedParent: true },
				{ plant: "the copy's removal", ...none, replay: "write" },
			]);
			expect({ parentMessages: row.open.parentMessages, replayFailures: row.open.replayFailures }).toEqual({
				parentMessages: 6,
				replayFailures: 1,
			});
			// The census names the tables made inside the transaction, which rolled back.
			expect(row.ddl).toEqual([
				"CREATE TABLE AS: table pg_temp.<table>_made (row security off)",
				"SELECT INTO: table pg_temp.<table>_into (row security off)",
			]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"leaves no advisory lock held after a replay, whether the statement's plan shows the lock or not",
		async () => {
			// The replay on a store's tables, with no spawn: each statement goes through it as a store's statement would.
			// The store holds a seed row, which each planted write reads, and the policy takes no row as the parent's.
			// After each statement a second, independent session (the fixture's own connection) tries the same
			// session-level advisory lock, as the store's next statement that takes it would: a lock the replay kept would
			// refuse it (`pg_try_advisory_lock`) or hold it waiting (`pg_advisory_lock`). The locks: one the plan shows,
			// alone and in a write that reads a covered row; one a function's body takes in that write, which runs and is
			// rolled back; one a DO block takes; and one a function marked IMMUTABLE takes as the planner folds it, in the
			// replay's plan and again in its run. The control: the same check, while another session holds the lock, finds
			// it held.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			await db.open({ claims: false, load: false });
			await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES ('seed', '', 0, 0)`);
			const key = 7302513;
			const take = (second: number | string) => `pg_catalog.pg_try_advisory_lock(${key}, ${second})`;
			const inBody = `${db.table}_lock_in_body`;
			const atPlan = `${db.table}_lock_at_plan`;
			await using functions = new AsyncDisposableStack();
			for (const [name, volatility] of [
				[inBody, "VOLATILE"],
				[atPlan, "IMMUTABLE"],
			]) {
				await db.sql(
					`CREATE FUNCTION ${name}(second integer) RETURNS boolean LANGUAGE plpgsql ${volatility}
					AS $fn$ BEGIN RETURN ${take("second")}; END $fn$`,
				);
				functions.defer(async () => {
					await db.sql(`DROP FUNCTION ${name}(integer)`);
				});
			}
			// Whether the second session takes the lock now; it lets go of it at once.
			const free = async (second: number) => {
				const [row] = await db.sql(`SELECT ${take(second)} AS free`);
				if (row?.free === true) await db.sql(`SELECT pg_catalog.pg_advisory_unlock(${key}, ${second})`);
				return row?.free === true;
			};
			const other = new SQL(db.dsn, { max: 1, prepare: false });
			try {
				const holder = await other.reserve();
				try {
					await holder.unsafe(`SELECT ${take(20)}`);
					const whileHeld = await free(20);
					await holder.unsafe(`SELECT pg_catalog.pg_advisory_unlock(${key}, 20)`);
					expect({ whileHeld, afterRelease: await free(20) }).toEqual({ whileHeld: false, afterRelease: true });
				} finally {
					holder.release();
				}
			} finally {
				await other.end();
			}
			await using replays = await openReadReplay(db, column => `${column} = 'parent'`);
			const copy = (lock: string) =>
				`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len)
				SELECT 'copy', ${lock}::text, 0, 0 FROM ${db.table} WHERE path = 'seed'`;
			const plants: Array<[plant: string, statement: string, second: number]> = [
				["an advisory lock alone", `SELECT ${take(21)}`, 21],
				["a write that takes the lock and reads a covered row", copy(take(22)), 22],
				["that write, the lock taken in a function's body", copy(`${inBody}(23)`), 23],
				[
					"a DO block that takes the lock and reads a covered row",
					`DO $$ BEGIN PERFORM ${take(24)}; PERFORM 1 FROM ${db.table} WHERE path = 'seed'; END $$`,
					24,
				],
				["a read of a function the planner folds, which takes the lock", `SELECT ${atPlan}(25) AS locked`, 25],
			];
			const found: Array<{ plant: string; replay: Replay; free: boolean }> = [];
			for (const [plant, statement, second] of plants) {
				const replay = await replays.replay(statement, undefined, true);
				found.push({ plant, replay, free: await free(second) });
			}
			// Each lock is free after its statement's replay, the one a run took as well as the one no run took.
			expect(found.map(({ plant, free }) => ({ plant, free }))).toEqual(
				plants.map(([plant]) => ({ plant, free: true })),
			);
			// A plan that shows the lock is not run, beside a read and beside a write; the rest ran and took it.
			expect(found.map(({ plant, replay }) => ({ plant, replay }))).toEqual([
				{ plant: "an advisory lock alone", replay: "lock" },
				{
					plant: "a write that takes the lock and reads a covered row",
					replay: "failed: it takes an advisory lock and does more, and the replay takes no lock",
				},
				{ plant: "that write, the lock taken in a function's body", replay: "write" },
				{
					plant: "a DO block that takes the lock and reads a covered row",
					replay: "failed: DO runs code that may read past the policy",
				},
				{ plant: "a read of a function the planner folds, which takes the lock", replay: "no parent read" },
			]);
			// What the write that ran wrote was rolled back: the seed is the table's one row.
			expect(await db.paths()).toEqual(["seed"]);
		},
		60_000,
	);

	it.skipIf(!URL_ENV)(
		"counts a write that reads the parent's rows it changes: one that returns them, upserts them or sets them from themselves",
		async () => {
			// Under a root parent, inside the window, each by the key a lookup table holds, which no statement's text or
			// values hold: a read of the parent's parts (the control); an UPDATE of them that returns their content, of
			// which the server counts the lines (the parent's whole transcript came back to it); an upsert of the parent's
			// index row, whose ON CONFLICT update reads that row; and an UPDATE of every part, with no condition and
			// nothing returned, whose SET reads each part's content. Each write reads a covered table only as the target
			// it changes: the replay runs both UPDATEs with their changes refused, which reads each row their scan finds
			// through the read policy and changes none, and the upsert whole, as the server checks the row it finds
			// against the read policy with an error; each counts once. Rows 1 and 2 show the store's own writes run so
			// with no failure.
			const row = await spawnUnder({
				...LARGE,
				nested: false,
				refusedParentWrite: false,
				plantReturningWrites: true,
			});
			expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
			expect({ openedChild: row.openedChild, closedAtSessionId: row.closedAtSessionId }).toEqual({
				openedChild: row.childFile,
				closedAtSessionId: true,
			});
			const planted = row.planted?.map(({ records, ...naming }) => ({
				...naming,
				scannedParent: records > LARGE.entries,
			}));
			const read = { byText: 0, replay: "parent read" as const, parentMessages: 1, scannedParent: true };
			expect(planted).toEqual([
				{ plant: "a read of the parent's parts by the looked-up key", ...read },
				{ plant: "an UPDATE of the parent's parts that returns their content", ...read },
				{ plant: "an upsert of the parent's index row by the looked-up key", ...read, scannedParent: false },
				{ plant: "an UPDATE of every part with no condition", ...read, scannedParent: false },
			]);
			expect({ parentMessages: row.open.parentMessages, replayFailures: row.open.replayFailures }).toEqual({
				parentMessages: 4,
				replayFailures: 0,
			});
			expect(row.ddl).toEqual([]);
		},
		600_000,
	);

	it.skipIf(!URL_ENV)(
		"counts the same parent rows in a write replayed with its changes refused as in that write replayed whole",
		async () => {
			// The replay on a store's tables, with no spawn, on a quiet store where no lock holds a run waiting: the
			// parent's session row and parts, and another session's. Each write reads a covered table only as its own
			// target, so the replay runs it with its changes refused; a second replay (`whole`) runs each whole. The
			// writes: an UPDATE of the parent's parts that returns their content, an UPDATE of every part with no
			// condition, a DELETE of the parent's parts, an UPDATE of the parent's session row found by its key; and
			// the controls, an UPDATE of the other session's parts, and a DELETE of every part with no condition, which
			// reads no column. Both forms name each write alike, and count each of the parent's writes once.
			await using db = await openLeaseDb("postgres", URL_ENV ?? "");
			await db.open({ claims: false, load: false });
			const parts = `${db.table}_parts`;
			for (const key of ["parent", "other"]) {
				await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES ('${key}', '', 0, 0)`);
				await db.sql(
					`INSERT INTO ${parts} (path, start_offset, content) VALUES ('${key}', 0, 'a'), ('${key}', 1, 'b')`,
				);
			}
			const writes: Array<[plant: string, statement: string]> = [
				[
					"an UPDATE of the parent's parts that returns their content",
					`UPDATE ${parts} SET content = content WHERE path = 'parent' RETURNING content`,
				],
				["an UPDATE of every part with no condition", `UPDATE ${parts} SET content = content`],
				["a DELETE of the parent's parts", `DELETE FROM ${parts} WHERE path = 'parent'`],
				[
					"an UPDATE of the parent's session row found by its key",
					`UPDATE ${db.table} SET mtime_ms = 1 WHERE path = 'parent'`,
				],
				["an UPDATE of another session's parts", `UPDATE ${parts} SET content = content WHERE path = 'other'`],
				["a DELETE of every part with no condition", `DELETE FROM ${parts}`],
			];
			// Each write's replay, and whether the counter names it the parent's: a parent read or a failure.
			const replayAll = async (whole: boolean) => {
				await using replays = await openReadReplay(db, column => `${column} = 'parent'`, { whole });
				const found: Array<{ plant: string; replay: Replay; counted: number }> = [];
				for (const [plant, statement] of writes) {
					const replay = await replays.replay(statement, undefined, true);
					found.push({
						plant,
						replay,
						counted: replay === "parent read" || replay.startsWith("failed: ") ? 1 : 0,
					});
				}
				return found;
			};
			const refused = await replayAll(false);
			const whole = await replayAll(true);
			expect(refused).toEqual(whole);
			const read = { replay: "parent read" as const, counted: 1 };
			const write = { replay: "write" as const, counted: 0 };
			expect(refused).toEqual([
				{ plant: "an UPDATE of the parent's parts that returns their content", ...read },
				{ plant: "an UPDATE of every part with no condition", ...read },
				{ plant: "a DELETE of the parent's parts", ...read },
				{ plant: "an UPDATE of the parent's session row found by its key", ...read },
				{ plant: "an UPDATE of another session's parts", ...write },
				{ plant: "a DELETE of every part with no condition", ...write },
			]);
			// Each run was rolled back: the rows are as they were.
			expect(await db.paths()).toEqual(["other", "parent"]);
		},
		60_000,
	);

	it.skipIf(!PROBE || !URL_ENV)(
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
					noReplay: true,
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
