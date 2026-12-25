import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { structuredCloneDeep } from "@oh-my-pi/pi-utils";
import { runInSlices, runToCompletion } from "@oh-my-pi/pi-utils/event-loop-slice";
import type { SqlSessionStorageClient, SqlSessionStorageResult } from "../../../src/session/sql-session-storage";
import type { ResumeRecord, SessionEntry } from "../../../src/session/session-entries";
import type { DataRowField } from "../../helpers/postgres-counting-proxy";
import { SESSION_REDUCER_READS } from "../session-read-methods";
import type {
	ClaimEvent,
	CompactionEvent,
	DatabaseEvent,
	LoadEvent,
	OpenEvent,
	OperationEvent,
	ReplayEvent,
	ReplayLine,
	ReplayManifest,
	ReplayProcessInput,
	RequestEvent,
	StatusEvent,
	ThrowEvent,
} from "./contracts";
import { attributeThrows } from "./fences";
import { digest, ReplayObserver, serviceAnswer, wireField } from "./process-observer";

const SCOPE = JSON.stringify(["hindsight", "https://hindsight.invalid", "bank", ["project:legion"]]);
const HINDSIGHT = new URL("https://hindsight.invalid/v1/default/banks/bank/config");

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

class Fence extends Error {}

/**
 * An observer of stop 1's way `way` (the partial way where none is given) in a scratch run directory: the exported
 * lines `lines`, the stop's cut at `cut` and its end at `end`, ids drawn from `seed`.
 */
async function scratchObserver(
	options: {
		lines?: ReplayLine[];
		cut?: number;
		end?: number;
		seed?: number;
		diagnose?: boolean;
		way?: "partial" | "full";
	} = {},
): Promise<{ observer: ReplayObserver; eventsFile: string; processDir: string }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-observer-"));
	scratch.push(dir);
	const processDir = path.join(dir, "partial");
	await fs.mkdir(processDir);
	const linesFile = path.join(dir, "lines.jsonl");
	await Bun.write(linesFile, (options.lines ?? []).map(line => `${JSON.stringify(line)}\n`).join(""));
	const eventsFile = path.join(processDir, "events.jsonl");
	const input = {
		process: 1,
		stop: 1,
		way: options.way ?? "partial",
		runDir: dir,
		processDir,
		eventsFile,
		writesFile: path.join(processDir, "writes.jsonl"),
		partLayoutFile: null,
		fixedIdSeed: options.seed ?? 7,
		control: "",
		diagnose: options.diagnose ?? false,
	} as unknown as ReplayProcessInput;
	const manifest = {
		linesFile,
		scope: SCOPE,
		sessionId: "replayed-session",
		stops: [{ k: 1, end: options.end ?? 0, entryIndex: 0, cut: { start: options.cut ?? 0 } }],
	} as unknown as ReplayManifest;
	return { observer: new ReplayObserver(input, manifest), eventsFile, processDir };
}

async function readEvents(file: string): Promise<ReplayEvent[]> {
	return Bun.JSONL.parse(await Bun.file(file).text()) as ReplayEvent[];
}

/** A session manager that holds the history of `record` until a load reads it, or none. */
function fakeManager(record: { compactionId: string; cutId: string; builtAt: number } | null) {
	let held = record;
	return {
		__replaySnapshot: () => ({
			history: held && {
				compactionId: held.compactionId,
				cutEntry: { id: held.cutId },
				record: { builtAt: held.builtAt },
				cutOffset: 0,
			},
			claim: null,
			confirmed: false,
			lost: false,
			path: null,
		}),
		getSessionId: () => "another-session",
		getSessionFile: () => undefined,
		getStorage: () => ({}),
		isHistoryLoaded: () => held === null,
		readHistory: () => {
			held = null;
		},
	};
}

/** A Hindsight session state retaining under `scope`, whose client sends its bank configuration read through `send`. */
function fakeMemory(scope: string, send: () => void) {
	return {
		__replayIdle: () => true,
		__replayScope: () => scope,
		client: {
			getBankConfig: async () => {
				send();
			},
		},
		bankId: "bank",
		config: { autoRetain: true, retainMode: "append", retainEveryNTurns: 1, retainOverlapTurns: 0 },
		retainQueue: { __replayIdle: () => true },
	};
}

// The accounting fails an operation whose parent no event began (`storage-operation-missing`), so a fence's load,
// which a reader's typed error starts where no operation runs, must begin with no parent.
it("begins a load a typed error causes outside every operation with no parent, and inside one within it", async () => {
	const { observer, eventsFile } = await scratchObserver();
	observer.setErrorType(Fence);
	const manager = fakeManager(null);
	const load = (message: string) => {
		const error = observer.thrown(new Fence(message), "test");
		return observer.caused(error, () =>
			observer.call(manager, "SessionManager.loadHistory", [error], () => undefined),
		);
	};
	observer.context.exit(() => load("outside"));
	observer.call(manager, "SessionManager.withHistory", [], () => load("inside"));
	const events = await readEvents(eventsFile);
	const begun = (name: string) =>
		events.filter(
			(event): event is OperationEvent =>
				event.kind === "operation" && event.point === "begin" && event.name === name,
		);
	const within = begun("SessionManager.withHistory")[0]!.operation;
	expect(begun("SessionManager.loadHistory").map(event => [event.parentOperation, event.causeErrorId])).toEqual([
		[undefined, 1],
		[within, 2],
	]);
});

// The verdict requires each request's target file to digest to its `pathDigest` (`request-target-digest-mismatch`).
it("snapshots each request's own target, its query included, under the digest of those bytes", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const targets = ["/v1beta/models?pageSize=1000", "/v1/models"];
	for (const target of targets)
		observer.request("model", "models", new Uint8Array(), "GET", new URL(`http://gateway.invalid${target}`));
	const sent = (await readEvents(eventsFile)).filter(
		(event): event is RequestEvent => event.kind === "request" && event.point === "sent",
	);
	const digestOf = async (file: string) =>
		new Bun.CryptoHasher("sha256").update(await Bun.file(file).bytes()).digest("hex");
	expect(await Promise.all(sent.map(event => Bun.file(event.targetFile!).text()))).toEqual(targets);
	for (const event of sent) expect(await digestOf(event.targetFile!)).toBe(event.pathDigest!);
	// A request that named the other request's target file would not match its own digest.
	expect(await digestOf(sent[0]!.targetFile!)).not.toBe(sent[1]!.pathDigest);
});

// The check: the proxy's records hold path, part identity, offset, length, digest and fetch count, never session bytes.
it("keeps a returned column's value only for numbers, booleans, nulls and the path", () => {
	const field = (name: string, typeOid: number, value: DataRowField["value"]): DataRowField => ({
		name,
		typeOid,
		format: typeof value === "string" ? 0 : 1,
		wireBytes: 0,
		value,
	});
	const title = "a title the session gave";
	const content = Buffer.from("a line of the transcript\n");
	expect(
		[
			field("path", 25, "/sessions/one.jsonl"),
			field("start_offset", 20, "4096"),
			field("byte_len", 20, 77n),
			field("kind", 23, 0),
			field("title", 25, title),
			field("sha256", 25, "ab".repeat(32)),
			field("first_id", 17, Buffer.from("01ab", "hex")),
			field("content", 17, content),
			field("title_source", 25, null),
		].map(wireField),
	).toEqual([
		{
			name: "path",
			typeOid: 25,
			format: 0,
			wireBytes: 0,
			payload: false,
			bytes: null,
			digest: null,
			value: "/sessions/one.jsonl",
		},
		{
			name: "start_offset",
			typeOid: 20,
			format: 0,
			wireBytes: 0,
			payload: false,
			bytes: null,
			digest: null,
			value: "4096",
		},
		{
			name: "byte_len",
			typeOid: 20,
			format: 1,
			wireBytes: 0,
			payload: false,
			bytes: null,
			digest: null,
			value: "77",
		},
		{ name: "kind", typeOid: 23, format: 1, wireBytes: 0, payload: false, bytes: null, digest: null, value: 0 },
		{
			name: "title",
			typeOid: 25,
			format: 0,
			wireBytes: 0,
			payload: false,
			bytes: title.length,
			digest: digest(title),
			value: null,
		},
		{
			name: "sha256",
			typeOid: 25,
			format: 0,
			wireBytes: 0,
			payload: false,
			bytes: 64,
			digest: digest("ab".repeat(32)),
			value: null,
		},
		{
			name: "first_id",
			typeOid: 17,
			format: 1,
			wireBytes: 0,
			payload: false,
			bytes: 2,
			digest: digest(Buffer.from("01ab", "hex")),
			value: null,
		},
		{
			name: "content",
			typeOid: 17,
			format: 1,
			wireBytes: 0,
			payload: true,
			bytes: content.length,
			digest: digest(content),
			value: null,
		},
		{
			name: "title_source",
			typeOid: 25,
			format: 1,
			wireBytes: 0,
			payload: false,
			bytes: null,
			digest: null,
			value: null,
		},
	]);
});

/** A PostgreSQL client whose connection answers each statement with `rows`, keyed by its text. */
function cannedClient(rows: Record<string, unknown[]>): SqlSessionStorageClient {
	return {
		options: { adapter: "postgres" },
		unsafe: () => Promise.reject(new Error("unreserved")),
		transaction: () => Promise.reject(new Error("unreserved")),
		reserve: async () => ({
			unsafe: async (query: string) => {
				const answer = Object.entries(rows).find(([text]) => query.endsWith(text));
				if (!answer) throw new Error(`unexpected statement ${query}`);
				return [...answer[1]] as SqlSessionStorageResult;
			},
			release: () => undefined,
			close: async () => undefined,
		}),
	};
}

/** The counting proxy's receipts of reservation `reservation`'s statement `ordinal`: its rows, then its end. */
async function writeReceipts(
	processDir: string,
	ordinal: number,
	rows: DataRowField[][],
	reservation = 1,
): Promise<void> {
	const identity = { connection: reservation, execution: ordinal, reservation, ordinal, backendPid: 40 };
	const receipts = [
		{ point: "statement", ...identity },
		...rows.map((fields, row) => ({ point: "row", ...identity, row, fields: fields.map(wireField) })),
		{ point: "end", ...identity },
	];
	await Bun.write(
		path.join(processDir, "wire", `${reservation}-${ordinal}.jsonl`),
		receipts.map(receipt => `${JSON.stringify(receipt)}\n`).join(""),
	);
}

// PostgreSQL ends a transaction left idle past its timeout, so its COMMIT gets no answer, and a COMMIT answers ROLLBACK
// where the transaction had aborted: neither stored its parts. A later append that commits other bytes at the same start
// is no rewrite, and a read must find the committed part. Rewriting a committed part still fails the run.
it("counts an appended part as stored only once its transaction commits, and still refuses a committed part's rewrite", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver();
	const file = "/sessions/one.jsonl";
	const insert = "INSERT INTO omp_session_files_parts (path, start_offset, content, title) VALUES ($1, $2, $3, $4)";
	const read = "SELECT start_offset, content FROM omp_session_files_parts WHERE path = $1 ORDER BY start_offset";
	observer.sqlParameters(insert, ["path", "offset", "content", "title"], undefined);
	observer.sqlParameters(read, ["path"], undefined);
	const lost = '{"type":"message","text":"lost with its connection"}\n';
	const rolledBack = '{"type":"message","text":"rolled back"}\n';
	const committed = '{"type":"message","text":"committed"}\n';
	const rewritten = '{"type":"message","text":"rewritten after its commit"}\n';
	const commits: (() => Promise<SqlSessionStorageResult>)[] = [
		() => Promise.reject(new Error("terminating connection due to idle-in-transaction timeout")),
		async () => Object.assign([], { command: "ROLLBACK" }),
		async () => Object.assign([], { command: "COMMIT" }),
		async () => Object.assign([], { command: "COMMIT" }),
		async () => Object.assign([], { command: "COMMIT" }),
	];
	let reservations = 0;
	const client = observer.client({
		options: { adapter: "postgres" },
		unsafe: () => Promise.reject(new Error("unreserved")),
		transaction: () => Promise.reject(new Error("unreserved")),
		reserve: async () => {
			const commit = commits[reservations++]!;
			return {
				unsafe: async (query: string) =>
					query === "COMMIT"
						? commit()
						: ((query.endsWith(read)
								? [{ start_offset: 4096, content: committed }]
								: []) as SqlSessionStorageResult),
				release: () => undefined,
				close: async () => undefined,
			};
		},
	});
	for (const reservation of [1, 2, 3, 5])
		for (const ordinal of [1, 2, 3]) await writeReceipts(processDir, ordinal, [], reservation);
	await writeReceipts(processDir, 1, [], 4);
	await writeReceipts(
		processDir,
		2,
		[
			[
				{ name: "start_offset", typeOid: 20, format: 1, wireBytes: 8, value: BigInt(4096) },
				{ name: "content", typeOid: 25, format: 0, wireBytes: Buffer.byteLength(committed), value: committed },
			],
		],
		4,
	);
	const append = async (content: string) => {
		const connection = await client.reserve!();
		await connection.unsafe("BEGIN");
		await expect(connection.unsafe(insert, [file, 4096, content, "a title"])).resolves.toEqual([]);
		return connection;
	};
	const first = await append(lost);
	await expect(first.unsafe("COMMIT")).rejects.toThrow("idle-in-transaction timeout");
	await first.close();
	const second = await append(rolledBack);
	await expect(second.unsafe("COMMIT")).resolves.toHaveProperty("command", "ROLLBACK");
	await second.release();
	const third = await append(committed);
	await expect(third.unsafe("COMMIT")).resolves.toHaveProperty("command", "COMMIT");
	await third.release();
	const reader = await client.reserve!();
	await reader.unsafe("BEGIN");
	await reader.unsafe(read, [file]);
	const row = (await readEvents(eventsFile)).find(
		(event): event is DatabaseEvent =>
			event.kind === "database" && event.queryKind === "readParts" && event.point === "row",
	);
	expect([row?.partStart, row?.partStoredBytes]).toEqual([4096, Buffer.byteLength(committed)]);
	const fifth = await append(rewritten);
	await expect(fifth.unsafe("COMMIT")).rejects.toThrow("replay-committed-part-rewritten");
});

// After PostgreSQL ends a connection (a transaction idle past its timeout), the store's next statement there fails in
// the client and never reaches the server, so no wire receipt names it. The store closes the connection on that error's
// code, so it must get the error itself. A missing receipt for an answered statement or for any other failure is still
// a harness fault.
it("gives the store the client's closed-connection error for a statement that never reached the server, and records it", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver();
	const file = "/sessions/one.jsonl";
	const insert = "INSERT INTO omp_session_files_parts (path, start_offset, content, title) VALUES ($1, $2, $3, $4)";
	observer.sqlParameters(insert, ["path", "offset", "content", "title"], undefined);
	const closed = Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
	const lost = Object.assign(new Error("the driver lost the statement"), { code: "ERR_POSTGRES_UNEXPECTED_MESSAGE" });
	const commits: (() => Promise<SqlSessionStorageResult>)[] = [
		() => Promise.reject(closed),
		async () => Object.assign([], { command: "COMMIT" }),
		() => Promise.reject(lost),
		async () => Object.assign([], { command: "COMMIT" }),
	];
	let reservations = 0;
	const client = observer.client({
		options: { adapter: "postgres" },
		unsafe: () => Promise.reject(new Error("unreserved")),
		transaction: () => Promise.reject(new Error("unreserved")),
		reserve: async () => {
			const commit = commits[reservations++]!;
			return {
				unsafe: async (query: string) => (query === "COMMIT" ? commit() : ([] as SqlSessionStorageResult)),
				release: () => undefined,
				close: async () => undefined,
			};
		},
	});
	for (const reservation of [1, 2, 3, 4])
		for (const ordinal of [1, 2]) await writeReceipts(processDir, ordinal, [], reservation);
	await writeReceipts(processDir, 3, [], 2);
	const append = async (content: string) => {
		const connection = await client.reserve!();
		await connection.unsafe("BEGIN");
		await connection.unsafe(insert, [file, 4096, content, "a title"]);
		return connection;
	};
	const first = await append('{"type":"message","text":"lost with its connection"}\n');
	await expect(first.unsafe("COMMIT")).rejects.toBe(closed);
	await first.close();
	const second = await append('{"type":"message","text":"committed"}\n');
	await expect(second.unsafe("COMMIT")).resolves.toHaveProperty("command", "COMMIT");
	await second.release();
	const third = await append('{"type":"message","text":"committed"}\n');
	await expect(third.unsafe("COMMIT")).rejects.toThrow("replay-wire-receipt-missing");
	const fourth = await append('{"type":"message","text":"committed"}\n');
	await expect(fourth.unsafe("COMMIT")).rejects.toThrow("replay-wire-receipt-missing");
	const events = await readEvents(eventsFile);
	const unsent = events.filter(
		(event): event is StatusEvent => event.kind === "status" && event.name === "sql-unsent",
	);
	expect(unsent.map(event => [event.ok, event.detail, event.digest])).toEqual([[false, "1-3", digest("COMMIT")]]);
	const insertReply = events.findLast(
		(event): event is DatabaseEvent => event.kind === "database" && event.reservation === 1 && event.ordinal === 2,
	)!;
	expect(unsent[0]!.sentMs).toBeGreaterThanOrEqual(insertReply.elapsedMs);
	expect(unsent[0]!.sentMs).toBeLessThanOrEqual(unsent[0]!.elapsedMs);
});

// When PostgreSQL ends a connection (25P03, a transaction idle past its timeout; 57P01, a terminated backend), Bun's
// reserved connection answers the store's next statement there with the server's FATAL, raised in the client, so no
// wire receipt names it. The store reads that error's SQLSTATE, so it must get the error itself. Any other server
// error without a receipt is still a harness fault.
it("gives the store the server's FATAL for a statement sent after the server ended its connection, and records it", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver();
	const serverError = (errno: string, severity: string, message: string) =>
		Object.assign(new Error(message), { code: "ERR_POSTGRES_SERVER_ERROR", errno, severity });
	const idle = serverError("25P03", "FATAL", "terminating connection due to idle-in-transaction timeout");
	const terminated = serverError("57P01", "FATAL", "terminating connection due to administrator command");
	const cancelled = serverError("57014", "ERROR", "canceling statement due to user request");
	const updates = [idle, terminated, cancelled];
	const update = "UPDATE omp_session_leases SET expires_at = now() + interval '30 seconds' WHERE path = $1";
	let reservations = 0;
	const client = observer.client({
		options: { adapter: "postgres" },
		unsafe: () => Promise.reject(new Error("unreserved")),
		transaction: () => Promise.reject(new Error("unreserved")),
		reserve: async () => {
			const refusal = updates[reservations++]!;
			return {
				unsafe: async (query: string) => {
					if (query === update) throw refusal;
					return [] as SqlSessionStorageResult;
				},
				release: () => undefined,
				close: async () => undefined,
			};
		},
	});
	for (const reservation of [1, 2, 3]) await writeReceipts(processDir, 1, [], reservation);
	const heartbeat = async () => {
		const connection = await client.reserve!();
		await connection.unsafe("BEGIN");
		return connection.unsafe(update, ["/sessions/one.jsonl"]);
	};
	await expect(heartbeat()).rejects.toBe(idle);
	await expect(heartbeat()).rejects.toBe(terminated);
	await expect(heartbeat()).rejects.toThrow("replay-wire-receipt-missing");
	const unsent = (await readEvents(eventsFile)).filter(
		(event): event is StatusEvent => event.kind === "status" && event.name === "sql-unsent",
	);
	expect(unsent.map(event => [event.ok, event.detail, event.digest])).toEqual([
		[false, "1-2", digest(update)],
		[false, "2-2", digest(update)],
	]);
});

// Of the server's errors, only a FATAL 25P03 or 57P01 counts as unsent. Without a receipt, a crash's FATAL (57P02) or a
// 25P03 that is not FATAL is still a harness fault; a 57P01 that has a receipt answered a statement that reached the
// server, so its receipt is consumed.
it("takes no other FATAL, no non-FATAL 25P03 and no statement with a wire receipt as unsent", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver();
	const serverError = (errno: string, severity: string, message: string) =>
		Object.assign(new Error(message), { code: "ERR_POSTGRES_SERVER_ERROR", errno, severity });
	const crashed = serverError("57P02", "FATAL", "terminating connection because of crash of another server process");
	const idle = serverError("25P03", "ERROR", "idle-in-transaction timeout");
	const terminated = serverError("57P01", "FATAL", "terminating connection due to administrator command");
	const updates = [crashed, idle, terminated];
	const update = "UPDATE omp_session_leases SET expires_at = now() + interval '30 seconds' WHERE path = $1";
	let reservations = 0;
	const client = observer.client({
		options: { adapter: "postgres" },
		unsafe: () => Promise.reject(new Error("unreserved")),
		transaction: () => Promise.reject(new Error("unreserved")),
		reserve: async () => {
			const refusal = updates[reservations++]!;
			return {
				unsafe: async (query: string) => {
					if (query === update) throw refusal;
					return [] as SqlSessionStorageResult;
				},
				release: () => undefined,
				close: async () => undefined,
			};
		},
	});
	for (const reservation of [1, 2, 3]) await writeReceipts(processDir, 1, [], reservation);
	await writeReceipts(processDir, 2, [], 3);
	const heartbeat = async () => {
		const connection = await client.reserve!();
		await connection.unsafe("BEGIN");
		return connection.unsafe(update, ["/sessions/one.jsonl"]);
	};
	await expect(heartbeat()).rejects.toThrow("replay-wire-receipt-missing");
	await expect(heartbeat()).rejects.toThrow("replay-wire-receipt-missing");
	await expect(heartbeat()).rejects.toBe(terminated);
	const unsent = (await readEvents(eventsFile)).filter(
		(event): event is StatusEvent => event.kind === "status" && event.name === "sql-unsent",
	);
	expect(unsent).toEqual([]);
});

// The store sends its PostgreSQL heartbeat as one simple query after its write opening, or, where the holder or a
// session id fails the check for writing it as a literal, in statements of their own. Either is a heartbeat claim
// point, which records whether the claim was still confirmed. An append's lease fence names the lease table too, and is
// none.
it("records a heartbeat claim point after a heartbeat in one query or in its own statements, and none after a fence", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver();
	observer.manager({
		__replaySnapshot: () => ({ history: null, claim: {}, confirmed: true, lost: false, path: null }),
		getSessionId: () => "replayed-session",
		getSessionFile: () => undefined,
		getStorage: () => ({}),
		isHistoryLoaded: () => true,
	});
	const client = observer.client({
		options: { adapter: "postgres" },
		unsafe: () => Promise.reject(new Error("unreserved")),
		transaction: () => Promise.reject(new Error("unreserved")),
		reserve: async () => ({
			unsafe: async () => [] as SqlSessionStorageResult,
			release: () => undefined,
			close: async () => undefined,
		}),
	});
	const leases = '"omp".omp_session_leases';
	const opening =
		"BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE; SET LOCAL search_path = pg_catalog, pg_temp; SAVEPOINT omp_session_work";
	const holder = "'7f3a9c'";
	const sid = "'0b6f8f1e-5d0a-4c55-9a43-6a1f3e2d9b10'";
	const update = (bound: string, sids: string) =>
		`UPDATE ${leases} SET heartbeat_at = (extract(epoch from clock_timestamp()) * 1000)::bigint ` +
		`WHERE holder = ${bound} AND session_id IN (${sids}) RETURNING session_id`;
	const transactions = [
		[`${opening}; SET LOCAL lock_timeout = 500; ${update(holder, sid)}; COMMIT`],
		[
			opening,
			"SET LOCAL lock_timeout = 500; SET LOCAL idle_in_transaction_session_timeout = 500",
			update("$1", "$2"),
			"COMMIT",
		],
		[`${opening}; SELECT holder FROM ${leases} WHERE session_id = ${sid} AND holder = ${holder} FOR SHARE`, "COMMIT"],
	];
	const heartbeats: number[] = [];
	for (const [index, statements] of transactions.entries()) {
		const connection = await client.reserve!();
		for (const [ordinal, statement] of statements.entries()) {
			await writeReceipts(processDir, ordinal + 1, [], index + 1);
			await connection.unsafe(statement);
		}
		await connection.release();
		heartbeats.push(
			(await readEvents(eventsFile)).filter(
				(event): event is ClaimEvent => event.kind === "claim" && event.point === "heartbeat" && event.confirmed,
			).length,
		);
	}
	expect(heartbeats).toEqual([1, 2, 2]);
});

// The check posts blob-table fetches by content digest, count and bytes outside the transcript-range assertion; a
// payload from a table the observer cannot place still fails the run.
it("posts a blob-table row by its content's digest and bytes, and refuses a payload of an unknown table", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver();
	const blob = Buffer.from("bytes of an image an entry references");
	const statements = {
		begin: "BEGIN",
		blobs: "SELECT sha256, content, byte_len FROM omp_session_files_blobs WHERE sha256 IN ($1)",
		unknown: "SELECT content FROM omp_session_files_shadow WHERE path = $1",
	};
	observer.sqlParameters(statements.blobs, ["h0"], undefined);
	observer.sqlParameters(statements.unknown, ["path"], undefined);
	await writeReceipts(processDir, 1, []);
	await writeReceipts(processDir, 2, [
		[
			{ name: "sha256", typeOid: 25, format: 0, wireBytes: 64, value: digest(blob) },
			{ name: "content", typeOid: 17, format: 1, wireBytes: blob.length, value: blob },
			{ name: "byte_len", typeOid: 20, format: 1, wireBytes: 8, value: BigInt(blob.length) },
		],
	]);
	await writeReceipts(processDir, 3, [[{ name: "content", typeOid: 25, format: 0, wireBytes: 6, value: "hidden" }]]);
	const connection = await observer.client(
		cannedClient({
			[statements.begin]: [],
			[statements.blobs]: [{ sha256: digest(blob), content: blob, byte_len: blob.length }],
			[statements.unknown]: [{ content: "hidden" }],
		}),
	).reserve!();
	await connection.unsafe(statements.begin);
	await connection.unsafe(statements.blobs, [digest(blob)]);
	await expect(connection.unsafe(statements.unknown, ["/sessions/one.jsonl"])).rejects.toThrow(
		"replay-wire-payload-unattributed",
	);
	const rows = (await readEvents(eventsFile)).filter(
		(event): event is DatabaseEvent => event.kind === "database" && event.point === "row",
	);
	expect(rows.map(row => [row.queryKind, row.source, row.blob, row.payloads])).toEqual([
		["readBlobs", "blob", { digest: digest(blob), bytes: blob.length }, undefined],
	]);
});

// The proxy's records include the statement's bound values: appended lines and titles are session text.
it("records a statement's bound values with no text but the bound path", async () => {
	const { observer, processDir } = await scratchObserver();
	const insert = "INSERT INTO omp_session_files_parts (path, start_offset, content, title) VALUES ($1, $2, $3, $4)";
	const line = '{"type":"message","text":"session text"}\n';
	observer.sqlParameters(insert, ["path", "offset", "content", "title"], undefined);
	await writeReceipts(processDir, 1, []);
	await writeReceipts(processDir, 2, []);
	const connection = await observer.client(cannedClient({ BEGIN: [], [insert]: [] })).reserve!();
	await connection.unsafe("BEGIN");
	await connection.unsafe(insert, ["/sessions/one.jsonl", 4096, line, "a title"]);
	const joins = (await Bun.file(path.join(processDir, "sql-joins.jsonl")).text())
		.trimEnd()
		.split("\n")
		.map(text => JSON.parse(text) as { valuesFile: string; sqlFile?: string });
	const recorded = await Bun.file(joins[1]!.valuesFile).json();
	expect(recorded).toEqual([
		"/sessions/one.jsonl",
		4096,
		{ bytes: Buffer.byteLength(line), digest: digest(line) },
		{ bytes: 7, digest: digest("a title") },
	]);
	expect(joins.every(join => join.sqlFile === undefined)).toBe(true);
});

it("posts each statement's send time, after the previous statement's reply and before its own", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver();
	const update = "UPDATE omp_session_files SET title = $1 WHERE path = $2";
	const replyMs = 40;
	const blockMs = 60;
	const client = observer.client({
		options: { adapter: "postgres" },
		unsafe: () => Promise.reject(new Error("unreserved")),
		transaction: () => Promise.reject(new Error("unreserved")),
		reserve: async () => ({
			unsafe: async (query: string) => {
				if (query === update) Bun.sleepSync(replyMs);
				return Object.assign([], { command: query === "COMMIT" ? "COMMIT" : "UPDATE" }) as SqlSessionStorageResult;
			},
			release: () => undefined,
			close: async () => undefined,
		}),
	});
	for (const ordinal of [1, 2, 3]) await writeReceipts(processDir, ordinal, []);
	const connection = await client.reserve!();
	await connection.unsafe("BEGIN");
	Bun.sleepSync(blockMs);
	await connection.unsafe(update, ["a title", "/sessions/one.jsonl"]);
	await connection.unsafe("COMMIT");
	const events = (await readEvents(eventsFile)).filter((event): event is DatabaseEvent => event.kind === "database");
	const statements = events.filter(event => event.point === "statement");
	const replies = events.filter(event => event.point === "end");
	const sent = statements.map(event => event.sentMs ?? Number.NaN);
	expect(
		statements.map((event, index) => ({
			ordinal: event.ordinal,
			beforeItsEvents: sent[index]! <= event.elapsedMs,
			afterPreviousReply: index === 0 || sent[index]! >= replies[index - 1]!.elapsedMs,
		})),
	).toEqual([
		{ ordinal: 1, beforeItsEvents: true, afterPreviousReply: true },
		{ ordinal: 2, beforeItsEvents: true, afterPreviousReply: true },
		{ ordinal: 3, beforeItsEvents: true, afterPreviousReply: true },
	]);
	expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(blockMs);
	expect(sent[1]! - replies[0]!.elapsedMs).toBeGreaterThanOrEqual(blockMs);
	expect(statements[1]!.elapsedMs - sent[1]!).toBeGreaterThanOrEqual(replyMs);
	expect(events.filter(event => event.point !== "statement" && event.sentMs !== undefined)).toEqual([]);
});

// accounting.ts fails a placed payload whose statement bound no offset (`database-projection-bounds-missing`): the
// observer must not fill the bounds from the range the storage call asked for.
it("records only the bounds a statement bound, not the range its storage call requested", async () => {
	const { observer, eventsFile, processDir } = await scratchObserver({ end: 64 });
	const range =
		"SELECT bytes FROM (SELECT 0 AS range_start, content AS bytes FROM omp_session_files WHERE path = $1) AS range_bytes ORDER BY range_start";
	const bytes = Buffer.from("abc");
	observer.sqlParameters(range, ["path"], undefined);
	await writeReceipts(processDir, 1, []);
	await writeReceipts(processDir, 2, [[{ name: "bytes", typeOid: 17, format: 1, wireBytes: 3, value: bytes }]]);
	const client = observer.client(cannedClient({ BEGIN: [], [range]: [{ bytes }] }));
	const storage = {
		async readBytesRange(file: string, _start: number, _bytes: number): Promise<Uint8Array> {
			const connection = await client.reserve!();
			await connection.unsafe("BEGIN");
			await connection.unsafe(range, [file]);
			return bytes;
		},
	};
	observer.storage(storage);
	await storage.readBytesRange("/sessions/one.jsonl", 5, 3);
	const row = (await readEvents(eventsFile)).find(
		(event): event is DatabaseEvent => event.kind === "database" && event.point === "row",
	);
	expect(row?.readId).toBe(1);
	expect([row?.bounds?.offset, row?.bounds?.take]).toEqual([undefined, undefined]);
});

// The check posts each getEntry fence with its caller and whether the id is absent from the session or older than
// the cut, decided from the export; fences.ts fails a fence that names an id without its location.
it("names each getEntry fence's id, its place in the export and the function that called getEntry", async () => {
	const lines = [
		{ id: "old00001", index: 1, start: 0, bytes: 10, digest: "" },
		{ id: "kept0001", index: 2, start: 10, bytes: 10, digest: "" },
		{ id: "after001", index: 3, start: 20, bytes: 10, digest: "" },
	];
	const { observer, eventsFile } = await scratchObserver({ lines, cut: 10, end: 20 });
	observer.setErrorType(Fence);
	function getEntry(id: string): undefined {
		observer.entryFence(id, () => {
			throw observer.thrown(
				new Fence("read an entry before the newest compaction's cut"),
				"session/session-manager.ts",
			);
		});
		return undefined;
	}
	function readerOfEntries(id: string): string {
		try {
			getEntry(id);
		} catch {}
		return id;
	}
	for (const id of ["old00001", "kept0001", "after001", "missing1"]) readerOfEntries(id);
	observer.thrown(new Fence("another fence"), "session/session-manager.ts");
	const thrown = (await readEvents(eventsFile)).filter((event): event is ThrowEvent => event.kind === "throw");
	expect(thrown.map(event => [event.entryId, event.entryLocation])).toEqual([
		["old00001", "before-cut"],
		["kept0001", "held"],
		["after001", "absent"],
		["missing1", "absent"],
		[undefined, undefined],
	]);
	for (const event of thrown.slice(0, 4))
		expect(event.caller).toBe("readerOfEntries (session/resume-replay/process-observer.test.ts)");
	expect(thrown[4]!.caller).toBe("session/session-manager.ts");
});

// A reader's typed error is thrown again where no read runs, before the fence's load answers it: the accounting refuses
// one error id that names two reducers (`throw-identity-conflict`).
it("names a typed error's reducer from the read that first threw it, also where it is thrown again outside that read", async () => {
	const { observer, eventsFile } = await scratchObserver();
	observer.setErrorType(Fence);
	const manager = fakeManager(null);
	const fence = new Fence("read a reducer before the history loaded");
	expect(() =>
		observer.call(manager, "SessionManager.readReducer", [{ id: "pi-legion.phase-stall" }, {}], () => {
			throw observer.thrown(fence, "session/session-reducers.ts");
		}),
	).toThrow(fence.message);
	observer.context.exit(() => {
		observer.thrown(fence, "session/session-manager.ts");
		observer.caused(fence, () => observer.call(manager, "SessionManager.loadHistory", [fence], () => undefined));
	});
	const events = await readEvents(eventsFile);
	expect(
		events.flatMap(event => (event.kind === "throw" ? [[event.caller, event.operation === 0, event.reducer]] : [])),
	).toEqual([
		["session/session-reducers.ts", false, "pi-legion.phase-stall"],
		["session/session-manager.ts", true, "pi-legion.phase-stall"],
	]);
	expect(attributeThrows(events, []).failures).toEqual([]);
});

// The verdict fails `admission-guard` and the accounting `guard-prefix-read` on an event that carries `guard`: every
// read the clock or digest guard starts must carry it, and no other.
it("marks every event of a read the clock or digest guard starts, and no other read", async () => {
	const { observer, eventsFile } = await scratchObserver();
	observer.setErrorType(Fence);
	const future = fakeManager({ compactionId: "c1", cutId: "k1", builtAt: Date.now() + 86_400_000 });
	const past = fakeManager({ compactionId: "c1", cutId: "k1", builtAt: 0 });
	const load = (manager: object, reason: unknown) =>
		observer.call(manager, "SessionManager.loadHistory", [reason], () => undefined);
	observer.guarded(future, () => load(future, "clock before record"));
	observer.guarded(past, () => load(past, "resume declarations or states changed"));
	const refusal = new Fence("rules or clock changed");
	observer.thrown(observer.guardRefused(future, refusal), "m");
	observer.caused(refusal, () => load(future, refusal.message));
	const fence = new Fence("an entry before the cut");
	observer.thrown(fence, "m");
	observer.caused(fence, () => load(future, fence.message));
	observer.call(future, "SessionManager.readReducerWindow", [], () => {
		observer.fallback({ kind: "admission", reason: "record admission changed" });
		return load(future, "reducer whole read");
	});
	observer.call(future, "SessionManager.readReducerWindow", [], () => {
		observer.fallback({ kind: "bound", reason: "past the record's bound" });
		return load(future, "bounded whole read");
	});
	const loads = (await readEvents(eventsFile)).filter(
		(event): event is LoadEvent => event.kind === "load" && event.point === "begin",
	);
	expect(loads.map(event => event.guard)).toEqual(["clock", "digest", "clock", undefined, "digest", undefined]);
});

// accounting.ts grants a memory read its permission from its begin event's reducer and query (`permissionFor`), so
// every reducer read, a caller's or one only the session's automatic maintenance awaits, must carry them.
it("names the reducer and keeps the query of every SessionManager reducer read", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const manager = fakeManager(null);
	const reducer = { id: "core.memory-transcript" };
	for (const method of SESSION_REDUCER_READS)
		observer.call(manager, `SessionManager.${method}`, [reducer, { scope: "scope" }], () => undefined);
	const begins = (await readEvents(eventsFile)).filter(
		(event): event is OperationEvent =>
			event.kind === "operation" && event.point === "begin" && event.name.startsWith("SessionManager."),
	);
	expect(begins.map(event => [event.name, event.reducer, event.queryFile !== undefined])).toEqual(
		SESSION_REDUCER_READS.map(method => [`SessionManager.${method}`, "core.memory-transcript", true]),
	);
});

// accounting.ts counts a partial way's full open only for a fence or a hook, or the tail rule at a stop that is not
// eligible: each full open names the product's own reason, and an open that began from the cut stays partial.
it("labels each open by the product's reason, and an open a load completed inside it as partial", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const refused = fakeManager(null);
	const other = fakeManager(null);
	const adopted = fakeManager({ compactionId: "c9", cutId: "k9", builtAt: 0 });
	const opens = [
		async () => {
			observer.openRefused("tail-rule");
			return refused;
		},
		async () => other,
		async () => {
			await observer.call(adopted, "SessionManager.loadHistory", ["extension hook without a reducer"], () =>
				adopted.readHistory(),
			);
			return adopted;
		},
	];
	const type = { open: async (...args: unknown[]) => opens[Number(args[0])]!() };
	observer.instrumentOpen(type);
	for (const index of [0, 1, 2]) await type.open(index);
	const events = (await readEvents(eventsFile)).filter((event): event is OpenEvent => event.kind === "open");
	expect(events.map(event => [event.path, event.cause, event.recordId, event.cutId])).toEqual([
		["full", "tail-rule", null, null],
		["full", "other", null, null],
		["partial", "record", "c9", "k9"],
	]);
});

// The check fails a stop at which Hindsight logs a failed retain; the verdict fails a `retain-failed` status.
it("posts each Hindsight warning that a retain or the retain outbox failed, and no other", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const messages = [
		"Hindsight: auto-retain failed",
		"Hindsight retain delivery failed",
		"Hindsight: retain refused by bank; passing over window",
		"Hindsight outbox drain failed",
		"Hindsight: recall failed",
		"Hindsight: retain operation id in use; sending the document whole next",
	];
	expect(messages.map(message => observer.hindsightWarning(message))).toEqual(messages);
	const posted = (await readEvents(eventsFile)).filter(
		(event): event is StatusEvent => event.kind === "status" && event.name === "retain-failed",
	);
	expect(posted.map(event => [event.ok, event.digest])).toEqual(
		messages.slice(0, 4).map(text => [false, digest(text)]),
	);
});

// Row 53: a refused request or connection fails the run, so a route no stand-in answers must leave a refused request.
it("records a request no stand-in route answers as refused, and the stand-ins' unregistered-route 404 among them", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
	expect([
		serviceAnswer(404, json({ error: "unregistered-fixture-route" })),
		serviceAnswer(404, json({ error: "no such ask" })),
		serviceAnswer(200, json({ asks: [] })),
		serviceAnswer(500, new Uint8Array()),
	]).toEqual(["refused", "answered", "answered", "failed"]);
	observer.request("hindsight", "unregistered", new Uint8Array(), "DELETE", HINDSIGHT).refused();
	const errors = (await readEvents(eventsFile)).filter(
		(event): event is RequestEvent => event.kind === "request" && event.point === "error",
	);
	expect(errors.map(event => [event.service, event.method, event.refused, event.pathDigest])).toEqual([
		["hindsight", "DELETE", true, digest(HINDSIGHT.pathname)],
	]);
});

// The check: the run's error text carries digests, paths and counts, never session content, unless the development
// switch keeps it.
it("keeps an error's text out of the process directory unless the run diagnoses", async () => {
	const text = 'Cannot parse the line {"text":"session words"}';
	for (const diagnose of [false, true]) {
		const { observer, processDir } = await scratchObserver({ diagnose });
		observer.setErrorType(Fence);
		observer.thrown(new Fence(text), "session/session-manager.ts");
		expect(() =>
			observer.call(fakeManager(null), "SessionManager.flush", [], () => {
				throw new Error(text);
			}),
		).toThrow(text);
		const records = await Promise.all(
			["thrown.jsonl", "operation-errors.jsonl"].map(
				async name => JSON.parse(await Bun.file(path.join(processDir, name)).text()) as Record<string, unknown>,
			),
		);
		for (const record of records) {
			expect(record.messageDigest).toBe(digest(text));
			expect(record.message).toBe(diagnose ? text : undefined);
			expect(JSON.stringify(record).includes("session words")).toBe(diagnose);
		}
	}
});

// The verdict's bank-probe check: one bank configuration read, sent by the real Hindsight client, answered in the
// process, with no connection opened. Each of those fields must come from what happened, not from a label.
it("measures the bank probe, its client, its in-process answer and any connection to its address", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const send = (kind: string, url: URL, attempt?: string) => {
		const receipt = observer.request("hindsight", kind, new Uint8Array(), "GET", url);
		if (attempt) observer.connectionAttempt(attempt);
		receipt.received(true);
		receipt.answered(true);
	};
	observer.memory(fakeMemory(SCOPE, () => observer.hindsightFetch(() => send("bank-config", HINDSIGHT))));
	observer.hindsightFetch(() => send("bank-config", HINDSIGHT));
	send("bank-config", HINDSIGHT);
	observer.hindsightFetch(() => send("recall", HINDSIGHT, HINDSIGHT.origin));
	observer.hindsightFetch(() => send("recall", HINDSIGHT, "elsewhere.invalid:443"));
	const service = observer.request("dispatch", "http", new Uint8Array(), "GET", new URL("http://127.0.0.1:9/answers"));
	service.received(false);
	service.answered(false);
	const answered = (await readEvents(eventsFile)).filter(
		(event): event is RequestEvent => event.kind === "request" && event.point === "answered",
	);
	expect(answered.map(event => [event.probe, event.client, event.answeredInProcess, event.connectionOpened])).toEqual([
		[true, "real-hindsight", true, false],
		[false, "real-hindsight", true, false],
		[false, undefined, true, false],
		[false, "real-hindsight", true, true],
		[false, "real-hindsight", true, false],
		[false, undefined, false, true],
	]);
});

// The verdict's scope check requires each scope status to count one scope: the count is of the scopes Hindsight used.
it("counts the distinct scopes this process's Hindsight retained under", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const recorded = fakeMemory(SCOPE, () => undefined);
	const other = fakeMemory(JSON.stringify(["hindsight", "https://other.invalid", "bank", []]), () => undefined);
	observer.memory(recorded);
	observer.call(recorded, "HindsightSessionState.maybeRetainOnAgentEnd", [], () => undefined);
	observer.call(other, "HindsightSessionState.maybeRetainOnAgentEnd", [], () => undefined);
	observer.call(recorded, "HindsightSessionState.maybeRetainOnAgentEnd", [], () => undefined);
	const scopes = (await readEvents(eventsFile)).filter(
		(event): event is StatusEvent => event.kind === "status" && event.name === "scope",
	);
	expect(scopes.map(event => [event.ok, event.count])).toEqual([
		[true, 1],
		[true, 1],
		[false, 2],
		[true, 2],
	]);
});

// Control `hindsight-stream-from-zero` changes Hindsight's append stream only, not a recall's.
it("streams from byte 0 under its control only the stream of an append query's plan", async () => {
	const { observer } = await scratchObserver();
	const append = { firstId: "a" };
	const recall = { firstId: "r" };
	expect(observer.appendStream(append, { append: { everyNTurns: 1 } })).toBe(append);
	expect(observer.appendStream(recall, {})).toBe(recall);
	expect([observer.fromZero(append), observer.fromZero(recall)]).toEqual([true, false]);
});

// Both ways of a stop must draw the same ids: a v7 id the product draws reaches requests and written entries.
it("draws Bun.randomUUIDv7 from the run's seed, the same in both ways, past the stored id filter", async () => {
	const at = Date.UTC(2026, 11, 20, 12);
	const draws = (observer: ReplayObserver) => [
		observer.uuidV7(undefined, at),
		observer.uuidV7("hex", new Date(at)),
		observer.uuidV7("base64url", at),
	];
	const partial = draws((await scratchObserver({ seed: 11 })).observer);
	expect(draws((await scratchObserver({ seed: 11 })).observer)).toEqual(partial);
	expect(draws((await scratchObserver({ seed: 12 })).observer)).not.toEqual(partial);
	const [first, second, third] = partial.map(String);
	expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7000-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	expect(second).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7001-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	expect(Number.parseInt(first!.replaceAll("-", "").slice(0, 12), 16)).toBe(at);
	expect(Buffer.from(third!, "base64url").toString("hex").slice(12, 16)).toBe("7002");
	const filtered = (await scratchObserver({ seed: 11 })).observer;
	filtered.heldId = id => id === first || id === first!.slice(-8);
	const redrawn = String(filtered.uuidV7(undefined, at));
	expect(redrawn).not.toBe(first);
	expect(redrawn.slice(0, 19)).toBe(first!.slice(0, 19));
	expect(Buffer.isBuffer(filtered.uuidV7("buffer", at))).toBe(true);
});

/** The `buildResumeRecordCandidate` operation events of `events`, by point, operation and error id. */
function candidateEvents(events: readonly ReplayEvent[]): [string, number, number | undefined][] {
	return events.flatMap(event =>
		event.kind === "operation" && event.name === "buildResumeRecordCandidate"
			? [[event.point, event.operation, event.errorId] as [string, number, number | undefined]]
			: [],
	);
}

// The full way's manager runs a record's build as steps across turns of the event loop, and its caller, and other
// work, run between them: the build's events belong to its own operation, and nothing else does.
it("runs a record build's steps under its own operation across turns, and leaves its caller's context alone", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const record = { builtAt: 1 } as unknown as ResumeRecord;
	const source = { entries: [] };
	const steps: (number | undefined)[] = [];
	const between: unknown[] = [];
	function* build(): Generator<void, ResumeRecord, undefined> {
		for (let index = 0; index < 3; index++) {
			steps.push(observer.context.getStore()?.operation);
			yield;
		}
		return yield* observer.candidate(record, source, undefined);
	}
	let caller: number | undefined;
	let after: number | undefined;
	await observer.call({}, "SessionManager.appendCompactionBuilt", [], async () => {
		caller = observer.context.getStore()?.operation;
		const run = observer.candidateSteps(source, build());
		while (!run.next().done) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(() => {
				between.push(
					observer.call({}, "SessionManager.getBranch", [], () => observer.context.getStore()?.parentOperation),
				);
				resolve();
			});
			await promise;
		}
		after = observer.context.getStore()?.operation;
	});
	const events = await readEvents(eventsFile);
	const begin = events.find(
		(event): event is OperationEvent =>
			event.kind === "operation" && event.name === "buildResumeRecordCandidate" && event.point === "begin",
	);
	const operation = begin?.operation;
	expect(begin?.parentOperation).toBe(caller);
	expect(candidateEvents(events).map(([point, of]) => [point, of === operation])).toEqual([
		["begin", true],
		["end", true],
	]);
	expect({ steps, between, after }).toEqual({
		steps: [operation, operation, operation],
		between: [caller, caller, caller],
		after: caller,
	});
});

// A reducer that refuses its state on the previous record as not exact makes the build start again from every entry,
// inside its own steps: still the one build, which ends once.
it("keeps a build that starts again from every entry within its steps one operation", async () => {
	const { observer, eventsFile } = await scratchObserver();
	const record = { builtAt: 1 } as unknown as ResumeRecord;
	const source = { entries: [] };
	function* again(): Generator<void, ResumeRecord, undefined> {
		yield;
		return yield* observer.candidate(record, source, undefined);
	}
	function* build(): Generator<void, ResumeRecord, undefined> {
		yield;
		return yield* observer.candidateSteps(source, again());
	}
	expect(runToCompletion(observer.candidateSteps(source, build()))).toBe(record);
	const events = candidateEvents(await readEvents(eventsFile));
	const first = events[0]?.[1];
	expect(events.map(([point, operation]) => [point, operation === first])).toEqual([
		["begin", true],
		["end", true],
	]);
});

// The compaction proofs read a reducer's refusal inside a build as the build's own error. A build past its cap or a
// carry rule's throw leaves the record out, which fails no way, so it ends nothing.
it("ends a build with the history refusal it throws, and leaves any other throw unrecorded", async () => {
	const { observer, eventsFile } = await scratchObserver();
	observer.setErrorType(Fence);
	function* refused(): Generator<void, ResumeRecord, undefined> {
		yield;
		throw observer.thrown(new Fence("build a resume record without a usable previous record"), "resume-record.ts");
	}
	function* pastCap(): Generator<void, ResumeRecord, undefined> {
		yield;
		throw new Error("past its cap");
	}
	expect(() => runToCompletion(observer.candidateSteps({}, refused()))).toThrow(Fence);
	expect(() => runToCompletion(observer.candidateSteps({}, pastCap()))).toThrow("past its cap");
	const events = await readEvents(eventsFile);
	const thrown = events.find((event): event is ThrowEvent => event.kind === "throw");
	const builds = candidateEvents(events);
	const first = builds[0]?.[1];
	expect(builds.map(([point, operation, errorId]) => [point, operation === first, errorId])).toEqual([
		["begin", true, undefined],
		["error", true, thrown?.errorId],
		["begin", false, undefined],
	]);
	expect(thrown?.errorId).toBeNumber();
});

it("files a compaction's record in its own build's file, and a superseded build's as no record", async () => {
	const { observer, eventsFile } = await scratchObserver({ way: "full" });
	const maintenance = { __replaySnapshot: () => ({ model: null, settings: null, window: 0 }) };
	await observer.call(maintenance, "SessionMaintenance.runAutoCompaction", ["threshold"], () => {
		let attached: ResumeRecord | undefined;
		for (const builtAt of [1, 2]) {
			const source = {
				entries: [],
				holdsEveryEntry: true,
				sessionId: "replayed-session",
				compaction: { id: "compact1" },
			};
			const steps = function* (): Generator<void, ResumeRecord, undefined> {
				yield;
				return yield* observer.candidate(
					{ builtAt, sessionId: source.sessionId } as unknown as ResumeRecord,
					source,
					undefined,
				);
			};
			attached = runToCompletion(observer.candidateSteps(source, steps()));
		}
		const entry = { type: "compaction", id: "compact1", resume: attached } as unknown as SessionEntry;
		observer.attachCandidateRecord({ id: "compact1" }, attached!);
		observer.recorded({ getSessionId: () => "replayed-session" }, entry);
		observer.written(JSON.parse(JSON.stringify(entry)), JSON.stringify(entry));
		const later = function* (): Generator<void, undefined, undefined> {
			yield;
		};
		observer.candidateSteps({ sessionId: "replayed-session", compaction: { id: "compact1" } }, later()).next();
		observer.finishCandidateRecords();
	});
	const events = await readEvents(eventsFile);
	const reserved: string[] = [];
	for (const event of events) {
		if (event.kind !== "operation" || event.reason !== "full-fold" || !event.snapshotFile) continue;
		const provenance: unknown = JSON.parse(await Bun.file(event.snapshotFile).text());
		if (provenance && typeof provenance === "object" && "recordFile" in provenance)
			reserved.push(String(provenance.recordFile));
	}
	const held: (string | null)[] = [];
	for (const file of reserved) held.push((await Bun.file(file).exists()) ? await Bun.file(file).text() : null);
	const written = events.find(
		(event): event is CompactionEvent => event.kind === "compaction" && event.point === "written",
	);
	expect({ held, written: written?.recordFile }).toEqual({
		held: ["null", JSON.stringify({ builtAt: 2, sessionId: "replayed-session" })],
		written: reserved[1],
	});
});

it("keeps timers moving while filing a full-fold source, with the exact bytes, count and hash", async () => {
	const { observer, eventsFile } = await scratchObserver({ way: "full" });
	const entries: SessionEntry[] = Array.from({ length: 2048 }, (_, index) => ({
		type: "custom" as const,
		id: index.toString(16).padStart(8, "0"),
		parentId: null,
		timestamp: "2026-12-20T12:00:00.000Z",
		customType: "evidence-test",
		data: { text: "x".repeat(16_384) },
	}));
	const expected = new Bun.CryptoHasher("sha256");
	let expectedBytes = 0;
	for (const entry of entries) {
		const line = `${JSON.stringify(entry)}\n`;
		expected.update(line);
		expectedBytes += Buffer.byteLength(line);
	}
	const source = { entries, holdsEveryEntry: true, sessionId: "replayed-session", compaction: { id: "evidence" } };
	let ticks = 0;
	let ticksAfterFiling = 0;
	const timer = setInterval(() => ticks++, 1);
	try {
		await observer.call({}, "SessionManager.appendCompactionBuilt", [], async () => {
			function* build(): Generator<void, ResumeRecord, undefined> {
				const record = yield* observer.candidate(
					{ builtAt: 1, sessionId: source.sessionId } as unknown as ResumeRecord,
					source,
					undefined,
				);
				ticksAfterFiling = ticks;
				return record;
			}
			await runInSlices(observer.candidateSteps(source, build()));
		});
	} finally {
		clearInterval(timer);
	}
	expect(ticksAfterFiling).toBeGreaterThan(0);
	const events = await readEvents(eventsFile);
	const ended = events.find(
		(event): event is OperationEvent => event.kind === "operation" && event.reason === "full-fold",
	);
	const proof = await Bun.file(ended!.snapshotFile!).json();
	const bytes = await Bun.file(proof.sourceFile).bytes();
	const expectedHash = expected.digest("hex");
	expect({
		count: proof.inputEntryCount,
		bytes: bytes.byteLength,
		hash: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
		recordedHash: proof.sourceSha256,
	}).toEqual({
		count: 2048,
		bytes: expectedBytes,
		hash: expectedHash,
		recordedHash: expectedHash,
	});
	const evidence = events.filter(
		(event): event is OperationEvent => event.kind === "operation" && event.name === "replay.full-fold-evidence",
	);
	expect(evidence.map(event => event.point)).toEqual(["begin", "end"]);
	const timing = await Bun.file(evidence[1]!.snapshotFile!).json();
	expect(timing.wallMs).toBeGreaterThanOrEqual(timing.activeMs);
	expect(timing.activeMs).toBeGreaterThan(0);
});

it("does not publish a full-fold oracle when filing is abandoned between source entries", async () => {
	const { observer, eventsFile } = await scratchObserver({ way: "full" });
	const source = {
		entries: [
			{ type: "custom", id: "before01", customType: "evidence-test", data: {} },
			{ type: "custom", id: "before02", customType: "evidence-test", data: {} },
		] as SessionEntry[],
		holdsEveryEntry: true,
		sessionId: "replayed-session",
		compaction: { id: "abandoned" },
	};
	function* product(): Generator<void, ResumeRecord, undefined> {
		yield;
		return yield* observer.candidate(
			{ builtAt: 1, sessionId: source.sessionId } as unknown as ResumeRecord,
			source,
			undefined,
		);
	}
	const abandoned = observer.candidateSteps(source, product());
	abandoned.next();
	abandoned.next();
	const events = await readEvents(eventsFile);
	expect(events.filter(event => event.kind === "operation" && event.point === "end")).toEqual([]);
	const nextSource = {
		entries: [],
		holdsEveryEntry: true,
		sessionId: "replayed-session",
		compaction: { id: "complete" },
	};
	function* nextBuild(): Generator<void, ResumeRecord, undefined> {
		yield;
		return yield* observer.candidate(
			{ builtAt: 2, sessionId: nextSource.sessionId } as unknown as ResumeRecord,
			nextSource,
			undefined,
		);
	}
	runToCompletion(observer.candidateSteps(nextSource, nextBuild()));
	const completed = (await readEvents(eventsFile)).filter(
		(event): event is OperationEvent => event.kind === "operation" && event.reason === "full-fold",
	);
	expect(completed).toHaveLength(1);
	const proof = await Bun.file(completed[0]!.snapshotFile!).json();
	expect(await Bun.file(proof.sourceFile).text()).toBe("");
	expect(proof.inputEntryCount).toBe(0);
});

it.each([
	["compactA", "compactB"],
	["compactB", "compactA"],
] as const)(
	"keeps completed builds A and B with their own files and sources when %s writes before %s",
	async (first, second) => {
		const { observer, eventsFile } = await scratchObserver({ way: "full" });
		const maintenance = { __replaySnapshot: () => ({ model: null, settings: null, window: 0 }) };
		const entries = new Map<string, SessionEntry>();
		await observer.call(maintenance, "SessionMaintenance.runAutoCompaction", ["threshold"], () => {
			for (const id of ["compactA", "compactB"]) {
				const source = {
					sessionId: "replayed-session",
					compaction: { id },
					holdsEveryEntry: true,
					entries: [
						{ type: "custom", id: `${id}-source`, customType: "reservation-test", data: { owner: id } },
					] as SessionEntry[],
				};
				const record = {
					sessionId: source.sessionId,
					builtAt: id === "compactA" ? 1 : 2,
				} as unknown as ResumeRecord;
				function* build(): Generator<void, ResumeRecord, undefined> {
					yield;
					return yield* observer.candidate(record, source, undefined);
				}
				runToCompletion(observer.candidateSteps(source, build()));
				const held = { ...record };
				observer.prepareCandidateRecord({ resume: held }, record);
				const entry = { type: "compaction", id, resume: held } as unknown as SessionEntry;
				observer.attachPreparedCandidateRecord({ id }, held);
				observer.recorded({ getSessionId: () => source.sessionId }, entry);
				entries.set(id, entry);
			}
			for (const id of [first, second]) {
				const entry = entries.get(id)!;
				observer.written(JSON.parse(JSON.stringify(entry)), JSON.stringify(entry));
			}
		});
		observer.finishCandidateRecords();
		const events = await readEvents(eventsFile);
		const builds = events.filter(
			(event): event is OperationEvent => event.kind === "operation" && event.reason === "full-fold",
		);
		const associations = [];
		for (const event of events) {
			if (event.kind !== "compaction" || event.point !== "written" || !event.entryFile) continue;
			const entry = await Bun.file(event.entryFile).json();
			const expected = builds[entry.id === "compactA" ? 0 : 1]!;
			const provenance = await Bun.file(expected.snapshotFile!).json();
			const record = await Bun.file(provenance.recordFile).json();
			const source = Bun.JSONL.parse(await Bun.file(provenance.sourceFile).text());
			associations.push({
				id: entry.id,
				fileMatches:
					event.recordFile === provenance.recordFile && event.fullFoldRecordFile === provenance.recordFile,
				record,
				source,
			});
		}
		expect(associations).toEqual(
			[first, second].map(id => ({
				id,
				fileMatches: true,
				record: { sessionId: "replayed-session", builtAt: id === "compactA" ? 1 : 2 },
				source: [{ type: "custom", id: `${id}-source`, customType: "reservation-test", data: { owner: id } }],
			})),
		);
	},
);

it("separates equal compaction ids in different sessions and finalizes only unfilled attempts", async () => {
	const { observer, eventsFile } = await scratchObserver({ way: "full" });
	const maintenance = { __replaySnapshot: () => ({ model: null, settings: null, window: 0 }) };
	const entries: SessionEntry[] = [];
	await observer.call(maintenance, "SessionMaintenance.runAutoCompaction", ["threshold"], () => {
		for (const [sessionId, state] of [
			["sessionA", "written"],
			["sessionB", "written"],
			["sessionC", "completed"],
			["sessionD", "attached"],
			["sessionE", "recorded"],
		] as const) {
			const source = {
				sessionId,
				compaction: { id: "shared01" },
				holdsEveryEntry: true,
				entries: [],
			};
			const record = { sessionId, builtAt: 1 } as unknown as ResumeRecord;
			function* build(): Generator<void, ResumeRecord, undefined> {
				yield;
				return yield* observer.candidate(record, source, undefined);
			}
			runToCompletion(observer.candidateSteps(source, build()));
			if (state === "completed") continue;
			observer.attachCandidateRecord(source.compaction, record);
			if (state === "attached") continue;
			const entry = { type: "compaction", id: source.compaction.id, resume: record } as unknown as SessionEntry;
			observer.recorded({ getSessionId: () => sessionId }, entry);
			if (state === "written") entries.push(entry);
		}
		for (const entry of entries) observer.written(JSON.parse(JSON.stringify(entry)), JSON.stringify(entry));
	});
	observer.finishCandidateRecords();
	observer.finishCandidateRecords();
	const held = [];
	for (const event of await readEvents(eventsFile)) {
		if (event.kind !== "operation" || event.reason !== "full-fold" || !event.snapshotFile) continue;
		const provenance = await Bun.file(event.snapshotFile).json();
		held.push(await Bun.file(provenance.recordFile).json());
	}
	expect(held).toEqual([
		{ sessionId: "sessionA", builtAt: 1 },
		{ sessionId: "sessionB", builtAt: 1 },
		null,
		null,
		null,
	]);
});

it("names an unrecorded full-way compaction id before another compaction can shift the fixed ordinal", async () => {
	const { observer, eventsFile } = await scratchObserver({ way: "full" });
	observer.heldId = () => false;
	const first = observer.entryId({ type: "compaction", id: "discarded" }, new Set<string>());
	const second = observer.entryId({ type: "compaction", id: "next" }, new Set<string>());
	expect([first.id, second.id]).toEqual(["d4bc636d", "d4c67f60"]);
	observer.recorded({ getSessionId: () => "replayed-session" }, { type: "compaction", id: second.id } as SessionEntry);
	observer.finishCandidateRecords();
	const events = await readEvents(eventsFile);
	expect(events.filter(event => event.kind === "status" && event.name === "compaction-attempt-unrecorded")).toEqual([
		expect.objectContaining({ ok: false, detail: first.id }),
	]);
});

it("keeps an ended candidate's reserved record readable before it is written or finalized", async () => {
	const { observer, eventsFile } = await scratchObserver({ way: "full" });
	const source = { entries: [], sessionId: "replayed-session", compaction: { id: "unwritten" } };
	function* build(): Generator<void, ResumeRecord, undefined> {
		return yield* observer.candidate(
			{ sessionId: source.sessionId, builtAt: 1 } as unknown as ResumeRecord,
			source,
			undefined,
		);
	}
	runToCompletion(observer.candidateSteps(source, build()));
	const ended = (await readEvents(eventsFile)).find(
		(event): event is OperationEvent => event.kind === "operation" && event.reason === "full-fold",
	)!;
	const proof = await Bun.file(ended.snapshotFile!).json();
	const file = Bun.file(proof.recordFile);
	expect(await file.exists()).toBe(true);
	expect(await file.json()).toBeNull();
});

it.each(["settings callback", "settings getter", "payload getter"] as const)(
	"names a forbidden %s without running it in the final compaction section",
	async kind => {
		const { observer, eventsFile } = await scratchObserver();
		let calls = 0;
		const read = () => {
			calls++;
			return 7;
		};
		const settings = observer.compactionSettings("test.final", () => ({
			get value() {
				return read();
			},
		}));
		const payload = observer.compactionPayload({
			preserveData: {
				get value() {
					return read();
				},
			},
		});
		const invoke = () =>
			kind === "settings callback"
				? observer.compactionSettings("test.final", read)
				: kind === "settings getter"
					? settings.value
					: preserved.value;
		const label =
			kind === "settings callback"
				? "settings:test.final"
				: kind === "settings getter"
					? "settings:test.final.value"
					: "payload.preserveData.value";
		const preserved = payload.preserveData;
		observer.compactionFinalSection(true);
		try {
			expect(invoke).toThrow(`replay-compaction-final-section-callback:${label}`);
		} finally {
			observer.compactionFinalSection(false);
		}
		expect(calls).toBe(0);
		expect((await readEvents(eventsFile)).filter(event => event.kind === "status")).toEqual([
			expect.objectContaining({ name: "compaction-final-section-callback", ok: false, detail: label }),
		]);
		expect(invoke()).toBe(7);
		expect(calls).toBe(1);
	},
);

it("keeps a frozen payload's nested getter guarded without changing its receiver or JSON", async () => {
	const { observer } = await scratchObserver();
	const value = Object.freeze({
		preserveData: Object.freeze({
			marker: "original",
			get nested() {
				return { marker: this.marker, when: new Date("2026-12-20T12:00:00Z"), items: [1, 2] };
			},
		}),
	});
	const wrapped = observer.compactionPayload(value);
	expect(JSON.stringify(wrapped)).toBe(
		'{"preserveData":{"marker":"original","nested":{"marker":"original","when":"2026-12-20T12:00:00.000Z","items":[1,2]}}}',
	);
	const preserved = wrapped.preserveData;
	observer.compactionFinalSection(true);
	try {
		expect(() => preserved.nested).toThrow("replay-compaction-final-section-callback:payload.preserveData.nested");
	} finally {
		observer.compactionFinalSection(false);
	}
});

it("keeps guarded entry data cloneable with its original identity, types and JSON", async () => {
	const { observer } = await scratchObserver();
	let reads = 0;
	const nested = {
		marker: "original",
		get value() {
			reads++;
			return this.marker;
		},
	};
	const data = { nested, when: new Date("2026-12-20T12:00:00Z"), items: [1, 2] };
	const originalGetter = Object.getOwnPropertyDescriptor(nested, "value")!.get;
	const entry = { type: "custom", customType: "test.cloneable", data };
	const guarded = observer.compactionJournalEntry(entry);
	expect(guarded.data.nested.value).toBe("original");
	reads = 0;
	let cloned: typeof data | undefined;
	expect(() => {
		cloned = structuredCloneDeep(entry.data);
	}).not.toThrow();
	expect(JSON.stringify(cloned)).toBe(
		'{"nested":{"marker":"original","value":"original"},"when":"2026-12-20T12:00:00.000Z","items":[1,2]}',
	);
	expect(entry.data).toBe(data);
	expect(entry.data.nested).toBe(nested);
	expect(Object.getOwnPropertyDescriptor(nested, "value")!.get).toBe(originalGetter);
	expect(cloned!.when instanceof Date).toBe(true);
	expect(Array.isArray(cloned!.items)).toBe(true);
	expect(reads).toBe(1);
	const guardedNested = guarded.data.nested;
	observer.compactionFinalSection(true);
	try {
		expect(() => guardedNested.value).toThrow(
			"replay-compaction-final-section-callback:entry-data:test.cloneable.nested.value",
		);
	} finally {
		observer.compactionFinalSection(false);
	}
	expect(reads).toBe(1);
});

it("serializes private carried data but refuses an exposed fold identity before reading its getter", async () => {
	const { observer } = await scratchObserver();
	let reads = 0;
	const exposed = {
		get text() {
			reads++;
			return "application";
		},
	};
	observer.compactionExposed(exposed);
	const exposedPlain = observer.compactionExposed({ text: "retained plain value" });
	const privateData = [{ entry: { data: { text: "journal", nested: [1, 2] } } }];
	observer.compactionFinalSection(true);
	try {
		expect(JSON.stringify(observer.compactionSerialization(privateData, "carried"))).toBe(
			'[{"entry":{"data":{"text":"journal","nested":[1,2]}}}]',
		);
		expect(() => JSON.stringify(observer.compactionSerialization(exposedPlain, "carried"))).toThrow(
			"replay-compaction-final-section-callback:exposed:carried",
		);
		expect(() => JSON.stringify(observer.compactionSerialization([{ entry: { data: exposed } }], "carried"))).toThrow(
			"replay-compaction-final-section-callback:exposed:carried",
		);
		expect(reads).toBe(0);
	} finally {
		observer.compactionFinalSection(false);
	}
	expect(JSON.stringify(observer.compactionSerialization(exposed, "carried"))).toBe('{"text":"application"}');
	expect(reads).toBe(1);
});

it.each(["unprepared wrapper", "wrong compaction", "superseded attempt"] as const)(
	"rejects a prepared candidate with an %s",
	async mismatch => {
		const { observer } = await scratchObserver({ way: "full" });
		const source = { sessionId: "replayed-session", compaction: { id: "owner" }, entries: [] };
		const record = { sessionId: source.sessionId, builtAt: 1 } as unknown as ResumeRecord;
		function* build(value: ResumeRecord): Generator<void, ResumeRecord, undefined> {
			return yield* observer.candidate(value, source, undefined);
		}
		runToCompletion(observer.candidateSteps(source, build(record)));
		const held = { ...record };
		if (mismatch !== "unprepared wrapper") observer.prepareCandidateRecord({ resume: held }, record);
		if (mismatch === "superseded attempt")
			runToCompletion(observer.candidateSteps(source, build({ ...record, builtAt: 2 })));
		expect(() =>
			observer.attachPreparedCandidateRecord({ id: mismatch === "wrong compaction" ? "other" : "owner" }, held),
		).toThrow(
			mismatch === "unprepared wrapper"
				? "replay-candidate-preparation-missing"
				: "replay-candidate-compaction-identity-mismatch",
		);
	},
);
