import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SqlSessionStorageClient, SqlSessionStorageResult } from "../../../src/session/sql-session-storage";
import type { DataRowField } from "../../helpers/postgres-counting-proxy";
import type {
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
import { digest, ReplayObserver, serviceAnswer, wireField } from "./process-observer";

const SCOPE = JSON.stringify(["hindsight", "https://hindsight.invalid", "bank", ["project:legion"]]);
const HINDSIGHT = new URL("https://hindsight.invalid/v1/default/banks/bank/config");

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

class Fence extends Error {}

/**
 * An observer of stop 1's partial way in a scratch run directory: the exported lines `lines`, the stop's cut at `cut`
 * and its end at `end`, ids drawn from `seed`.
 */
async function scratchObserver(
	options: { lines?: ReplayLine[]; cut?: number; end?: number; seed?: number; diagnose?: boolean } = {},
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
		way: "partial",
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

/** The counting proxy's receipts of reservation 1's statement `ordinal`: its rows, then its end. */
async function writeReceipts(processDir: string, ordinal: number, rows: DataRowField[][]): Promise<void> {
	const identity = { connection: 1, execution: ordinal, reservation: 1, ordinal, backendPid: 40 };
	const receipts = [
		{ point: "statement", ...identity },
		...rows.map((fields, row) => ({ point: "row", ...identity, row, fields: fields.map(wireField) })),
		{ point: "end", ...identity },
	];
	await Bun.write(
		path.join(processDir, "wire", `1-${ordinal}.jsonl`),
		receipts.map(receipt => `${JSON.stringify(receipt)}\n`).join(""),
	);
}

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
