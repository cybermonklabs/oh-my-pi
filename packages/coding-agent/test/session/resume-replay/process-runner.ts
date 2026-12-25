import * as fs from "node:fs";
import * as path from "node:path";
import { ptree, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import type { Model } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Settings } from "../../../src/config/settings";
import { resolveExtensionDirectory } from "../../../src/extensibility/extensions/directory-resolution";
import { memoryTranscriptReducer } from "../../../src/hindsight/memory-transcript";
import { RpcClient, type RpcAgentProcess } from "../../../src/modes/rpc/rpc-client";
import {
	canUseRemoteCompaction,
	resolveCompactionMethodOrder,
	resolveMethodSettings,
} from "../../../src/session/compaction-methods";
import { resolveModelCompactionSettings } from "../../../src/session/model-compaction-threshold";
import type { ResumeRecord } from "../../../src/session/session-entries";
import { decodeReducerState } from "../../../src/session/session-reducers";
import { SqlSessionStorage } from "../../../src/session/sql-session-storage";
import {
	startCountingProxy,
	type CountingProxy,
	type DataRowRecord,
	type StatementRecord,
} from "../../helpers/postgres-counting-proxy";
import { referenceView } from "./compare";
import { compactionPlan, type ReplayCompactionRun, verifyCompaction } from "./compaction";
import type {
	ReplayCommand,
	ReplayCompactionPlan,
	ReplayCompactionProof,
	ReplayEvent,
	ReplayFailure,
	ReplayManifest,
	ReplayPartLayout,
	ReplayProcessInput,
	ReplayProcessResult,
	ReplayStop,
	RequestEvent,
} from "./contracts";
import { type ReplayRoleModels, replayCliSettings, replayPresentedModel, replayStopModels } from "./models-routing";
import { REPLAY_MODEL_BASE_URL, replayModelKey } from "./network-guard";
import { scanReplayFile } from "./prefix-storage";
import { digest, wireField } from "./process-observer";
import { endedReplayLines, publishReplayFile } from "./publish";
import { confined, isolatedEnv, replayErrorRecord, type ReplayServices, roleEnvironment } from "./services";
import type { ReplayVerdictRun } from "./verdict";

interface ProxyObservation {
	point: "statement" | "row" | "end" | "error";
	statement: StatementRecord;
	row?: DataRowRecord;
}

export function recordWireReceipt(
	root: string,
	point: ProxyObservation["point"],
	statement: StatementRecord,
	row?: DataRowRecord,
): void {
	const file = path.join(root, "wire", `${statement.reservation}-${statement.ordinal}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const receipt = {
		point,
		connection: statement.connection,
		execution: statement.execution,
		reservation: statement.reservation,
		ordinal: statement.ordinal,
		backendPid: statement.backendPid,
		row: row?.row,
		fields: row?.fields.map(wireField),
	};
	fs.appendFileSync(file, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
}

function parseReplayEvents(text: string): ReplayEvent[] {
	return text
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as ReplayEvent);
}

/** The events a way's child appended to `file`: every line must end and parse, so a cut line fails the read. */
export function readReplayEvents(file: string): ReplayEvent[] {
	if (!fs.existsSync(file)) return [];
	const text = fs.readFileSync(file, "utf8");
	if (text && !text.endsWith("\n")) throw new Error("replay-events-line-cut");
	return parseReplayEvents(text);
}

/**
 * The events in the lines a way's child ended in `file`, and whether the file ends inside a line, which this read
 * leaves out: for a read while the child can still be appending, or after the runner stopped or killed it.
 */
export function readEndedReplayEvents(file: string): { events: ReplayEvent[]; cut: boolean } {
	if (!fs.existsSync(file)) return { events: [], cut: false };
	const text = fs.readFileSync(file, "utf8");
	const ended = endedReplayLines(text);
	return { events: parseReplayEvents(ended), cut: ended.length !== text.length };
}

/**
 * The events of a way whose child is gone. A child that exited on its own after a complete way ended every line, so
 * that read is strict. A way that failed can have had its child stopped or killed inside an append (`client.stop()`
 * after the failure, an RSS watch's kill), so that read takes the ended lines and tells whether the last one was cut.
 */
export function readWayEvents(file: string, completed: boolean): { events: ReplayEvent[]; cut: boolean } {
	return completed ? { events: readReplayEvents(file), cut: false } : readEndedReplayEvents(file);
}

async function copyPrefix(manifest: ReplayManifest, stop: ReplayStop, file: string, full: boolean): Promise<void> {
	const fd = fs.openSync(file, "w", 0o600);
	try {
		if (full) {
			const view = referenceView(
				manifest.work.path,
				stop.end,
				manifest.stops.map(item => ({ start: item.compaction.start, bytes: item.compaction.bytes })),
			);
			const source = fs.openSync(manifest.work.path, "r");
			try {
				for (let start = 0; start < stop.end; start += 1024 * 1024) {
					const bytes = Buffer.alloc(Math.min(1024 * 1024, stop.end - start));
					if (fs.readSync(source, bytes, 0, bytes.length, start) !== bytes.length)
						throw new Error("replay-prefix-incomplete");
					fs.writeSync(fd, bytes);
				}
			} finally {
				fs.closeSync(source);
			}
			for (const compaction of manifest.stops) {
				if (compaction.compaction.start + compaction.compaction.bytes > stop.end) continue;
				const bytes = await view.readBytesRange!(
					manifest.work.path,
					compaction.compaction.start,
					compaction.compaction.bytes,
				);
				fs.writeSync(fd, bytes, 0, bytes.length, compaction.compaction.start);
			}
			view.release();
		} else {
			const source = fs.openSync(manifest.work.path, "r");
			try {
				for (let start = 0; start < stop.end; start += 1024 * 1024) {
					const bytes = Buffer.alloc(Math.min(1024 * 1024, stop.end - start));
					if (fs.readSync(source, bytes, 0, bytes.length, start) !== bytes.length)
						throw new Error("replay-prefix-incomplete");
					fs.writeSync(fd, bytes);
				}
			} finally {
				fs.closeSync(source);
			}
		}
	} finally {
		fs.closeSync(fd);
	}
}

const HANDSHAKE_TIMEOUT_MS = 60_000;

async function waitReceipt(file: string, child: RpcAgentProcess, timeoutMs: number): Promise<void> {
	const until = performance.now() + timeoutMs;
	let exited = false;
	void child.exited.then(
		() => {
			exited = true;
		},
		() => {
			exited = true;
		},
	);
	while (!fs.existsSync(file)) {
		if (exited) throw new Error("replay-rpc-ended-before-receipt");
		if (fs.existsSync(file.replace(/\.done$/, ".failed"))) throw new Error("replay-rpc-control-failed");
		if (performance.now() >= until) throw new Error("replay-rpc-receipt-timeout");
		await Bun.sleep(20);
	}
}

/** Gives the child its next command: the child's preload polls `control.json` every 10 ms and parses what it reads. */
export async function writeReplayCommand(processDir: string, command: ReplayCommand): Promise<void> {
	publishReplayFile(path.join(processDir, "control.json"), JSON.stringify(command));
}

/**
 * The path the child resumes: its file on file storage, its key on PostgreSQL. Oh My Pi names a session's file
 * `<header time>_<id>.jsonl` (`fileSafeTimestamp` in session-manager.ts), and pi-legion takes the session id only from
 * that name, so the time is the work copy's session header's.
 */
export function replaySessionFile(processDir: string, manifest: Pick<ReplayManifest, "sessionId" | "work">): string {
	for (const { entry } of scanReplayFile(manifest.work.path)) {
		if (entry.type === "title") continue;
		if (entry.type !== "session" || entry.id !== manifest.sessionId || typeof entry.timestamp !== "string") break;
		return path.join(processDir, "sessions", `${entry.timestamp.replace(/[:.]/g, "-")}_${manifest.sessionId}.jsonl`);
	}
	throw new Error("replay-session-header-invalid");
}

const PLUGIN_ROOT_OPTIONS = { indexNames: [], isScanFile: () => false };

/**
 * The package root of a plugin entry, which Legion's launch names with `--extension` (`/opt/legion/pi-envoy`): the
 * nearest directory above `entry` whose package.json declares exactly that entry as its extension, so the root loads
 * the module the records were built under and nothing else.
 */
export function replayPluginRoot(entry: string): string {
	const module = path.resolve(entry);
	for (let dir = path.dirname(module); dir !== path.dirname(dir); dir = path.dirname(dir)) {
		const resolution = resolveExtensionDirectory(dir, PLUGIN_ROOT_OPTIONS);
		if (!resolution.declared) continue;
		if (resolution.files.length === 1 && resolution.files[0] === module) return dir;
		break;
	}
	throw new Error("replay-plugin-root-missing");
}

/** `value`'s bytes as the resume-record writer measures them against its cap (`recordWithinCap`). */
function writerBytes(value: unknown): number {
	return value === undefined ? 0 : Buffer.byteLength(stringifyDeepJson(value) ?? "", "utf8");
}

/** The sizes of the compaction record `recordFile` holds (the observer's snapshot of the written `resume`). */
export function replayCompactionRecordSizes(
	recordFile: string,
): NonNullable<ReplayProcessResult["compactionRecordSizes"]> {
	const record = JSON.parse(fs.readFileSync(recordFile, "utf8")) as ResumeRecord | null;
	if (!record) return { recordBytes: 0, idSetBytes: 0, cardTimesBytes: 0 };
	return {
		recordBytes: writerBytes(record),
		idSetBytes: writerBytes(record.ids),
		cardTimesBytes: writerBytes(record.reducers.states["pi-envoy.card-times"]),
	};
}

/** The copy of a way's stored session bytes the runner keeps after its process exits, until the proof has read it. */
export function replayStoredCopy(processDir: string): string {
	return path.join(processDir, "stored-session.jsonl");
}

/**
 * The RSS past which a replay child, or the runner itself, stops the way ({@link watchReplayRss}), in MiB:
 * OMP_TEST_REPLAY_RSS_LIMIT_MIB (run.sh passes it through), or common.ts's default of 6000. It sits below the pod's
 * memory guard, so the harness fails with a named error instead of the pod killing a process.
 */
export function replayRssLimitMiB(): number {
	const value = process.env.OMP_TEST_REPLAY_RSS_LIMIT_MIB;
	const limit = value === undefined || value === "" ? 6000 : Number(value);
	if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("replay-rss-limit-invalid");
	return limit;
}

/** What {@link watchReplayRss} saw of a process's resident set. */
export interface ReplayRssWatch {
	/** The largest resident set sampled, in bytes; 0 before the first sample. */
	readonly peakBytes: number;
	/** The first sample past the limit, in bytes, where one passed it: `stop` was then called. */
	readonly overLimitBytes: number | null;
	close(): void;
}

/**
 * Samples the resident set of process `pid` (a replay child, or this process) from /proc every 250 ms until closed:
 * this sandbox (gVisor) has no VmHWM, and its wait4 maxRSS is not the child's own (a `true` child reports about
 * 150 MB). With the RSS each event records, the peak gives the child's to within one sample. The first sample past
 * `limitBytes` calls `stop`, once. The timer runs in this process, so it stops a child whose own event loop a
 * synchronous read or fold holds; on this process it samples only between its own synchronous steps. The timer keeps
 * no process alive.
 */
export function watchReplayRss(pid: number, limitBytes: number, stop: () => void): ReplayRssWatch {
	const statusFile = `/proc/${pid}/status`;
	const watch: { peakBytes: number; overLimitBytes: number | null; close(): void } = {
		peakBytes: 0,
		overLimitBytes: null,
		close: () => clearInterval(timer),
	};
	const timer = setInterval(() => {
		let status: string;
		try {
			status = fs.readFileSync(statusFile, "utf8");
		} catch {
			return; // The process exited between two ticks.
		}
		const kib = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
		if (!kib) return;
		const rss = Number(kib) * 1024;
		watch.peakBytes = Math.max(watch.peakBytes, rss);
		if (rss <= limitBytes || watch.overLimitBytes !== null) return;
		watch.overLimitBytes = rss;
		stop();
	}, 250);
	timer.unref();
	return watch;
}

/**
 * OMP_TEST_REPLAY_JJ_DIR, a directory of the run's own that run.sh makes to hold only a link to the image's `jj`:
 * pi-legion's claim start spawns `jj config path --user` at each open, so the child's PATH holds it, and the directory
 * the image keeps `jj` in would also hand the child every other program there.
 */
export function replayJjDirectory(): string {
	const dir = process.env.OMP_TEST_REPLAY_JJ_DIR;
	if (!dir || !path.isAbsolute(dir)) throw new Error("replay-jj-dir-required");
	try {
		fs.accessSync(path.join(dir, "jj"), fs.constants.X_OK);
	} catch {
		throw new Error("replay-jj-missing");
	}
	return dir;
}

/** Stored session bytes read in ranges: the session file on file storage, its stored copy on PostgreSQL. */
interface StoredSession {
	readonly size: number;
	slice(start: number, end: number): StoredSession;
	text(): Promise<string>;
	stream(): ReadableStream<Uint8Array>;
}

async function blobSha256(blob: { stream(): ReadableStream<Uint8Array> }): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of blob.stream()) hasher.update(chunk);
	return hasher.digest("hex");
}

/** The end, in bytes, of the fixed title slot line at offset 0, or 0 when the file opens with another record. */
async function titleSlotEnd(file: string): Promise<number> {
	const head = await Bun.file(file).slice(0, 4096).bytes();
	// A byte offset: a recorded title can hold multibyte characters ("·"), so its string index is shorter.
	const newline = head.indexOf(10);
	if (newline === -1) return 0;
	try {
		const slot = JSON.parse(new TextDecoder().decode(head.subarray(0, newline))) as { type?: unknown };
		return slot.type === "title" ? newline + 1 : 0;
	} catch {
		return 0;
	}
}

/**
 * A child's stderr as the run keeps it: the text under `diagnose` (`<name>.log`), which can quote session content;
 * otherwise only its length and digest (`<name>.json`).
 */
export async function keepReplayStderr(
	stream: ReadableStream<Uint8Array>,
	processDir: string,
	name: string,
	diagnose: boolean,
): Promise<void> {
	const bytes = await new Response(stream).bytes();
	if (diagnose) fs.writeFileSync(path.join(processDir, `${name}.log`), bytes, { mode: 0o600 });
	else
		fs.writeFileSync(
			path.join(processDir, `${name}.json`),
			JSON.stringify({ bytes: bytes.length, sha256: digest(bytes) }),
			{ mode: 0o600 },
		);
}

/**
 * The session's stored bytes as the store holds them, read on a direct connection after the child exited and
 * streamed to `copy`: the stored view's chunks, its start record left out as the product's own readers do. Held in
 * memory, a recorded session (several hundred MB) took more than the pod's guard allows next to the next way.
 */
async function storedSqlSession(dsn: string, sessionFile: string, copy: string): Promise<StoredSession> {
	const client = new SQL(dsn, { max: 1 });
	try {
		const storage = await SqlSessionStorage.create({ client, claims: false });
		await storage.refresh();
		const sink = Bun.file(copy).writer();
		for await (const chunk of storage.readChunks(sessionFile, 0, "stored"))
			if (chunk instanceof Uint8Array) sink.write(chunk);
		await sink.end();
		fs.chmodSync(copy, 0o600);
		return Bun.file(copy);
	} finally {
		await client.end();
	}
}

type ExplainSummary = NonNullable<ReplayProcessResult["explain"]>;

/**
 * How a recorded statement is explained: a plain read runs under EXPLAIN ANALYZE; a write, a locking read, or a
 * read whose bound values the proxy did not keep whole (a binary value of no declared fixed-width scalar type, such
 * as bytea content, or a cut text value) is only planned; anything else (BEGIN, SET LOCAL, COMMIT, a
 * multi-statement simple query) has no plan.
 */
function explainMode(statement: StatementRecord, sql: string): { mode: "analyze" | "plan" | "skip"; reason?: string } {
	const body = sql.replace(/^(?:\s+|\/\*[\s\S]*?\*\/|--[^\n]*\n)*/, "");
	const bare = body.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
	if (/;\s*\S/.test(bare)) return { mode: "skip", reason: "multi-statement" };
	const keyword = /^[A-Za-z]+/.exec(body)?.[0]?.toUpperCase();
	if (keyword === "INSERT" || keyword === "UPDATE" || keyword === "DELETE" || keyword === "MERGE")
		return { mode: "plan", reason: "write" };
	if (keyword !== "SELECT" && keyword !== "WITH" && keyword !== "VALUES" && keyword !== "TABLE")
		return { mode: "skip", reason: "utility" };
	const locking = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)\b/i;
	if (locking.test(bare)) return { mode: "plan", reason: "locking" };
	if (/\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(bare)) return { mode: "plan", reason: "write" };
	const params = statement.params;
	if (
		params.length > 0 &&
		(statement.paramFormats?.length !== params.length || statement.paramBytes?.length !== params.length)
	)
		return { mode: "plan", reason: "parameters-unrecorded" };
	for (const [index, value] of params.entries()) {
		if (value === null) continue;
		if (statement.paramFormats![index] !== 0) {
			if (value.startsWith("<binary ")) return { mode: "plan", reason: "binds-binary" };
		} else if (Buffer.byteLength(value) !== statement.paramBytes![index])
			return { mode: "plan", reason: "binds-long-value" };
	}
	return { mode: "analyze" };
}

/**
 * The EXPLAIN evidence of every statement the counting proxy recorded for the child, written to `explain.jsonl` in
 * the process directory with each plan in its own confined file. It runs on a direct connection after the child
 * exited and before the stop database is dropped, so a plan sees the rows the run left. Identical statements with
 * identical bound values are explained once and counted. Reads run under `BEGIN READ ONLY` and are rolled back; no
 * write is executed again (EXPLAIN GENERIC_PLAN plans a statement without its values). Plans name bound paths and
 * offsets, never a binary value.
 */
async function explainStatements(
	dsn: string,
	statements: readonly StatementRecord[],
	events: readonly ReplayEvent[],
	processDir: string,
	diagnose: boolean,
): Promise<ExplainSummary> {
	const kinds = new Map<string, string>();
	for (const event of events)
		if (event.kind === "database" && event.point === "statement")
			kinds.set(`${event.connection}:${event.execution}`, event.queryKind);
	const groups = new Map<string, { statement: StatementRecord; sql: string; count: number }>();
	for (const statement of statements) {
		const sql = statement.sql.replace(/^\/\*\s*replay-reservation:\d+\s*\*\/\s*/, "");
		const key = JSON.stringify([
			sql,
			statement.params,
			statement.paramTypes ?? [],
			statement.paramFormats ?? [],
			statement.paramBytes ?? [],
		]);
		const group = groups.get(key);
		if (group) group.count++;
		else groups.set(key, { statement, sql, count: 1 });
	}
	const file = path.join(processDir, "explain.jsonl");
	const planDir = path.join(processDir, "explain");
	fs.mkdirSync(planDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, "", { mode: 0o600 });
	const summary: ExplainSummary = {
		file,
		statements: statements.length,
		distinct: groups.size,
		analyzed: 0,
		planned: 0,
		skipped: 0,
		errors: 0,
	};
	const client = new SQL(dsn, { max: 1 });
	try {
		const connection = await client.reserve();
		try {
			const typeNames = new Map<number, string>([[0, "unknown"]]);
			let index = 0;
			for (const { statement, sql, count } of groups.values()) {
				const { mode, reason } = explainMode(statement, sql);
				const line: Record<string, unknown> = {
					sqlDigest: digest(sql),
					queryKind: kinds.get(`${statement.connection}:${statement.execution}`) ?? "unjoined",
					analyze: mode === "analyze",
					planFile: null,
					count,
				};
				if (reason) line.reason = reason;
				if (mode === "skip") summary.skipped++;
				else {
					// Every statement here goes as a simple query: under the extended protocol the server would take an
					// explained statement's `$n` for parameters of the EXPLAIN itself, and the client would cache
					// prepared statements of its own on the connection.
					let prepared = false;
					try {
						await connection.unsafe("BEGIN READ ONLY").simple();
						let rows: Record<string, unknown>[];
						if (mode === "analyze") {
							// A parameter its Parse declared no type for (0, or past the declared list) is `unknown`: inferred as then.
							const types: string[] = [];
							for (const [position] of statement.params.entries()) {
								const oid = statement.paramTypes?.[position] ?? 0;
								if (!typeNames.has(oid))
									typeNames.set(
										oid,
										(
											(await connection.unsafe(`SELECT format_type(${oid}, NULL) AS name`).simple()) as {
												name: string;
											}[]
										)[0]!.name,
									);
								types.push(typeNames.get(oid)!);
							}
							const values = statement.params.map(value =>
								value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`,
							);
							await connection
								.unsafe(`PREPARE replay_explain${types.length ? `(${types.join(", ")})` : ""} AS ${sql}`)
								.simple();
							prepared = true;
							rows = await connection
								.unsafe(
									`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE replay_explain${values.length ? `(${values.join(", ")})` : ""}`,
								)
								.simple();
						} else rows = await connection.unsafe(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${sql}`).simple();
						const plan = rows[0]?.["QUERY PLAN"];
						const planFile = path.join(planDir, `${++index}.json`);
						fs.writeFileSync(planFile, typeof plan === "string" ? plan : JSON.stringify(plan), { mode: 0o600 });
						line.planFile = planFile;
						if (mode === "analyze") summary.analyzed++;
						else summary.planned++;
					} catch (error) {
						summary.errors++;
						line.error =
							(error as { errno?: unknown }).errno ??
							(error instanceof Error ? digest(error.message) : "unknown");
						fs.appendFileSync(
							path.join(processDir, "explain-errors.jsonl"),
							`${JSON.stringify({ sqlDigest: line.sqlDigest, error: line.error, ...replayErrorRecord(error, diagnose) })}\n`,
							{ mode: 0o600 },
						);
					} finally {
						await connection.unsafe("ROLLBACK").simple();
						if (prepared) await connection.unsafe("DEALLOCATE replay_explain").simple();
					}
				}
				fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
			}
		} finally {
			connection.release();
		}
	} finally {
		await client.end();
	}
	return summary;
}

/** Where a way's stored session stops matching its resumed prefix and committed writes, by offsets and digests only. */
interface StoredBytesCheck {
	matched: boolean;
	reason?: "short" | "title-slot" | "prefix" | "write-start" | "write-bytes" | "unwritten-tail" | "unreadable";
	size: number;
	end: number;
	titleEnd: number;
	/** The committed write (0-based) the stored bytes stop matching at, its expected start and the stored offset. */
	write?: number;
	at?: number;
	expectedStart?: number;
	digest?: string;
}

/**
 * Whether `stored` is the resumed prefix followed by exactly the committed writes, in order. The title
 * slot may be rewritten in place, so it must only still be one title-slot line of the same length.
 */
async function storedBytesAccounted(
	stored: StoredSession,
	titleEnd: number,
	prefixSha256: string,
	end: number,
	writesFile: string,
): Promise<StoredBytesCheck> {
	const check: StoredBytesCheck = { matched: false, size: stored.size, end, titleEnd };
	try {
		if (stored.size < end) return { ...check, reason: "short" };
		if (titleEnd > 0) {
			const slot = await stored.slice(0, titleEnd).text();
			if (!slot.endsWith("\n") || (JSON.parse(slot) as { type?: unknown }).type !== "title")
				return { ...check, reason: "title-slot" };
		}
		const prefix = await blobSha256(stored.slice(titleEnd, end));
		if (prefix !== prefixSha256) return { ...check, reason: "prefix", digest: prefix };
		let at = end;
		for (const [index, line] of fs.readFileSync(writesFile, "utf8").split("\n").filter(Boolean).entries()) {
			const { stored: write } = JSON.parse(line) as { stored: { start: number; bytes: number; digest: string } };
			if (write.start !== at)
				return { ...check, reason: "write-start", write: index, at, expectedStart: write.start };
			const written = await blobSha256(stored.slice(at, at + write.bytes));
			if (written !== write.digest) return { ...check, reason: "write-bytes", write: index, at, digest: written };
			at += write.bytes;
		}
		return at === stored.size ? { ...check, matched: true } : { ...check, reason: "unwritten-tail", at };
	} catch {
		return { ...check, reason: "unreadable" };
	}
}

export async function runReplayProcess(input: ReplayProcessInput): Promise<ReplayProcessResult> {
	confined(input.runDir, input.processDir);
	fs.mkdirSync(input.processDir, { recursive: true, mode: 0o700 });
	const manifest = (await Bun.file(input.manifestFile).json()) as ReplayManifest;
	const stop = manifest.stops.find(item => item.k === input.stop);
	if (!stop) throw new Error("replay-stop-missing");
	const services = (await Bun.file(input.servicesFile).json()) as ReplayServices;
	const jjDir = replayJjDirectory();
	// The model sees the working directory, so both ways of a stop run in the same one; the ways run one
	// after the other, and each starts from an empty directory.
	const cwdRoot = path.join(input.runDir, "cwd");
	const cwd = path.join(cwdRoot, "legion");
	fs.rmSync(cwdRoot, { recursive: true, force: true });
	fs.mkdirSync(cwd, { recursive: true });
	const sessionFile = replaySessionFile(input.processDir, manifest);
	const sessionDir = path.dirname(sessionFile);
	fs.mkdirSync(sessionDir, { recursive: true });
	await copyPrefix(manifest, stop, sessionFile, input.way === "full");
	const titleEnd = await titleSlotEnd(sessionFile);
	const prefixSha256 = await blobSha256(Bun.file(sessionFile).slice(titleEnd, stop.end));
	let directDsn: string | undefined;
	const result: ReplayProcessResult = {
		process: input.process,
		stop: input.stop,
		way: input.way,
		completed: false,
		exitCode: null,
		signal: null,
		timedOut: false,
		eventsFile: input.eventsFile,
		writesFile: input.writesFile,
		compactionEntryFile: null,
		compactionRecordFile: null,
		fullFoldRecordFile: null,
		databaseDropped: input.backend === "file",
		services: null,
		compactionRecordSizes: null,
		diagnose: input.diagnose,
	};
	let proxy: CountingProxy | undefined;
	let admin: SQL | undefined;
	let child: RpcAgentProcess | undefined;
	let childWatch: ReplayRssWatch | undefined;
	let stderrWritten: Promise<void> | undefined;
	let actualDsnFile = input.dsnFile;
	const observations: ProxyObservation[] = [];
	const executed: StatementRecord[] = [];
	const failures: string[] = [];
	let layout: ReplayPartLayout = { version: 1, parts: [] };
	let client: RpcClient | undefined;
	const limitBytes = replayRssLimitMiB() * 1024 * 1024;
	// This process's own resident set, from the seed to the result: past the limit it stops the child, and the way
	// fails at its next step with this process's named failure.
	const parentWatch = watchReplayRss(process.pid, limitBytes, () => child?.kill(undefined, -1));
	const checkParent = (): void => {
		if (parentWatch.overLimitBytes !== null) throw new Error("replay-rss-limit-parent");
	};
	try {
		if (input.backend === "postgres") {
			if (
				!input.database ||
				!/^[a-z][a-z0-9_]{0,62}$/.test(input.database) ||
				!input.seedTemplate ||
				!/^[a-z][a-z0-9_]{0,62}$/.test(input.seedTemplate) ||
				!services.postgresAdminFile ||
				!services.postgresData
			)
				throw new Error("replay-run-owned-postgres-required");
			confined(input.runDir, services.postgresData);
			const adminDsn = (await Bun.file(services.postgresAdminFile).text()).trim();
			admin = new SQL(adminDsn, { max: 1 });
			await admin.unsafe(`CREATE DATABASE ${input.database} TEMPLATE ${input.seedTemplate}`);
			const destination = new URL(adminDsn);
			destination.pathname = `/${input.database}`;
			directDsn = destination.href;
			let measuring = false;
			proxy = await startCountingProxy({
				upstreamHost: destination.hostname,
				upstreamPort: Number(destination.port),
				strict: true,
				keepStatements: 0,
				onExecution: statement => {
					if (measuring) recordWireReceipt(input.processDir, "statement", statement);
				},
				onDataRow: row => {
					if (measuring)
						recordWireReceipt(
							input.processDir,
							"row",
							{ ...row, params: [...row.params], rows: row.row, completed: 0 },
							row,
						);
				},
				onStatement: statement => {
					if (!measuring) return;
					recordWireReceipt(input.processDir, statement.error ? "error" : "end", statement);
					executed.push(statement);
				},
				onProtocolError: failure => failures.push(failure.code),
			});
			destination.hostname = proxy.host;
			destination.port = String(proxy.port);
			destination.searchParams.set("sslmode", "disable");
			actualDsnFile = path.join(input.processDir, "proxy-dsn");
			await Bun.write(actualDsnFile, destination.href);
			fs.chmodSync(actualDsnFile, 0o600);
			const seedClient = new SQL(destination.href, { max: 1 });
			const storage = await SqlSessionStorage.create({ client: seedClient, claims: false });
			await storage.refresh();
			// Read afresh on each pass: the store copies a source it can read only once into an array of all its lines
			// before it spools them (session-body.ts SpoolSource), which held about five times the session's size.
			const seedLines: Iterable<string> = {
				*[Symbol.iterator]() {
					const fd = fs.openSync(sessionFile, "r");
					let pending = "";
					const decoder = new TextDecoder("utf-8", { fatal: true });
					try {
						const buffer = Buffer.alloc(1024 * 1024);
						for (;;) {
							const read = fs.readSync(fd, buffer);
							if (!read) break;
							pending += decoder.decode(buffer.subarray(0, read), { stream: true });
							let newline: number;
							while ((newline = pending.indexOf("\n")) !== -1) {
								yield pending.slice(0, newline + 1);
								pending = pending.slice(newline + 1);
							}
						}
						pending += decoder.decode();
						if (pending) throw new Error("replay-seed-incomplete-line");
					} finally {
						fs.closeSync(fd);
					}
				},
			};
			storage.writeLinesSync!(sessionFile, seedLines);
			await storage.drain();
			checkParent();
			// The layout's digests are taken by the server: fetching every part's content would hold the whole
			// session (several hundred MB, twice as JS strings) in this process while the next way seeds.
			const rows = (await seedClient.unsafe(
				"SELECT path, 0 AS start_offset, octet_length(content) AS bytes, encode(sha256(convert_to(content, 'UTF8')), 'hex') AS digest, 0 AS kind FROM omp_session_files WHERE path=$1 UNION ALL SELECT path, start_offset, octet_length(content), encode(sha256(convert_to(content, 'UTF8')), 'hex'), 1 FROM omp_session_files_parts WHERE path=$1 ORDER BY start_offset",
				[sessionFile],
			)) as { path: string; start_offset: number | string; bytes: number | string; digest: string; kind: number }[];
			layout = {
				version: 1,
				parts: rows.map(row => ({
					path: row.path,
					start: Number(row.start_offset),
					bytes: Number(row.bytes),
					digest: row.digest,
					source: row.kind === 0 ? "session-content" : "part",
				})),
			};
			await seedClient.end();
			observations.length = 0;
			proxy.reset();
			if (!input.partLayoutFile) input.partLayoutFile = path.join(input.processDir, "part-layout.json");
			await Bun.write(input.partLayoutFile, JSON.stringify(layout));
			measuring = true;
		}
		const effective = { ...input, dsnFile: actualDsnFile };
		const inputFile = path.join(input.processDir, "input.json");
		await Bun.write(inputFile, JSON.stringify(effective));
		const env: Record<string, string> = {
			...isolatedEnv(input.processDir),
			...roleEnvironment(stop.role, services, cwd),
			OMP_REPLAY_PROCESS_INPUT: inputFile,
			OMP_TEST_REPLAY_RUN_DIR: input.runDir,
			OMP_SESSION_STORAGE: input.backend === "file" ? "file" : "sql",
		};
		env.PATH = `${env.PATH}:${jjDir}`;
		checkParent();
		if (actualDsnFile) env.OMP_SESSION_SQL_DSN_FILE = actualDsnFile;
		const modelsConfig = await copyReplayModelsConfig(manifest, path.join(env.PI_CODING_AGENT_DIR!, "models.yml"));
		const cliSettings = await replayCliSettings(manifest.settingsFile, path.join(input.processDir, "settings.yml"));
		const cliRoleSettings = await replayCliSettings(
			manifest.roleSettingsFile,
			path.join(input.processDir, "role-settings.yml"),
		);
		// Legion's launch (manifest.go `agentArgv`) names each plugin's package root by `--extension`, the model by
		// `--model`, then the resume. The run adds its own session directory and settings layers, and passes no
		// `--append-system-prompt`: that file is the daemon's prompt for the recorded generation, which no export holds.
		const args = [
			...manifest.pluginEntries.flatMap(entry => ["--extension", replayPluginRoot(entry)]),
			"--resume",
			manifest.sessionId,
			"--resume-in-cwd",
			"--session-dir",
			sessionDir,
			"--config",
			cliSettings,
			"--config",
			cliRoleSettings,
		];
		if (input.compactionPlanFile) {
			const plan = (await Bun.file(input.compactionPlanFile).json()) as { settingsFile: string };
			args.push("--config", plan.settingsFile);
		}
		// Settings layers replace arrays, so the last layer carries the list in effect before it: that of the last
		// earlier `--config` layer (base settings, role, compaction plan) that sets one.
		let inherited: string[] = [];
		for (const [index, arg] of args.entries()) {
			if (arg !== "--config") continue;
			const layer = Bun.YAML.parse(await Bun.file(args[index + 1]!).text()) as {
				disabledProviders?: unknown;
			} | null;
			if (Array.isArray(layer?.disabledProviders)) inherited = layer.disabledProviders.map(String);
		}
		// The manifest's overlay spares every stop's recorded provider. In one stop's child, only that stop's
		// provider may read the shared models.dev catalog: another recorded provider can start the shared
		// request first, and the stand-in serves the catalog to the stop's own provider only. Every other provider the
		// routed models.yml declares is disabled as well, but those the child's model roles are assigned there.
		const otherRecorded = manifest.stops
			.map(item => item.model.provider)
			.filter(provider => provider !== stop.model.provider);
		const stopModels = await replayStopModels({
			bytes: modelsConfig,
			dir: fs.mkdtempSync(path.join(input.processDir, "stop-models-")),
			configFiles: args.filter((_, index) => args[index - 1] === "--config"),
			provider: stop.model.provider,
			disabled: [...new Set([...inherited, ...(manifest.replayOverlay?.disabledProviders ?? []), ...otherRecorded])],
		});
		const overlayFile = path.join(input.processDir, "replay-overlay.yml");
		await Bun.write(overlayFile, Bun.YAML.stringify({ disabledProviders: stopModels.disabledProviders }));
		args.push("--config", overlayFile);
		if (manifest.replayOverlay)
			env.PI_AI_CODEX_CLIENT_VERSION = manifest.replayOverlay.env.PI_AI_CODEX_CLIENT_VERSION;
		// The CLI's sources are transformed into the run's cache before the child's 30 s ready window starts.
		const warm = Bun.spawn(
			[process.execPath, "--no-env-file", "--no-install", path.join(import.meta.dir, "process-preload.ts")],
			{ cwd, env: { ...env, OMP_REPLAY_TRANSFORM_WARM: "1" }, stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		const warmLog = keepReplayStderr(warm.stderr, input.processDir, "transform-warm", input.diagnose);
		if ((await warm.exited) !== 0) {
			await warmLog;
			throw new Error("replay-transform-warm-failed");
		}
		const started = Promise.withResolvers<void>();
		client = new RpcClient({
			args,
			model: replayModelKey(stop.model),
			readyTimeoutMs: input.readyTimeoutMs,
			spawn(agentArgs) {
				// OMP_TEST_REPLAY_CPU_PROF=1 is a diagnosis switch: the child writes a CPU profile under its process directory on exit.
				const profile =
					globalThis.process.env.OMP_TEST_REPLAY_CPU_PROF === "1"
						? ["--cpu-prof", "--cpu-prof-md", `--cpu-prof-dir=${path.join(input.processDir, "prof")}`]
						: [];
				const process = ptree.spawn(
					[
						globalThis.process.execPath,
						...profile,
						"--no-env-file",
						"--no-install",
						"--preload",
						path.join(import.meta.dir, "process-preload.ts"),
						path.resolve(import.meta.dir, "../../../src/cli.ts"),
						...agentArgs,
					],
					{ cwd, env, stdin: "pipe", stderr: "full" },
				);
				child = process;
				const watch = watchReplayRss(process.proc.pid, limitBytes, () => process.kill(undefined, -1));
				childWatch = watch;
				void process.exited.finally(() => watch.close());
				const stderr = process.stderr;
				if (stderr) stderrWritten = keepReplayStderr(stderr, input.processDir, "stderr", input.diagnose);
				return {
					stdin: process.stdin,
					stdout: process.stdout,
					exited: process.exited,
					kill: process.kill.bind(process),
					peekStderr: () => "[confined replay stderr]",
				};
			},
		});
		client.onAvailableCommandsUpdate(() => started.resolve());
		// How long the child took to report ready, against the limit it had: the full way opens the whole session.
		const readyFile = path.join(input.processDir, "ready.json");
		const spawnedAt = performance.now();
		try {
			await client.start();
		} catch (error) {
			fs.writeFileSync(
				readyFile,
				JSON.stringify({
					ready: false,
					elapsedMs: performance.now() - spawnedAt,
					readyTimeoutMs: input.readyTimeoutMs,
				}),
				{ mode: 0o600 },
			);
			throw error;
		}
		fs.writeFileSync(
			readyFile,
			JSON.stringify({
				ready: true,
				elapsedMs: performance.now() - spawnedAt,
				readyTimeoutMs: input.readyTimeoutMs,
			}),
			{ mode: 0o600 },
		);
		if (!child) throw new Error("replay-rpc-child-missing");
		const state = await client.getState();
		if (state.sessionId !== manifest.sessionId || state.sessionFile !== sessionFile)
			throw new Error("replay-resumed-wrong-session");
		await started.promise;
		// The two handshakes are answered at once, so a minute catches a wedged child there. The turn and the settles
		// have what remains of the run's limit, as the open has: on the full way the turn's compaction builds its record
		// from every entry, which takes minutes on a session of a gigabyte, and a control that makes the memory reads
		// fetch every part again holds the memory settle past a minute on the partial way.
		const remaining = () => Math.max(1, Math.floor(input.readyTimeoutMs - (performance.now() - spawnedAt)));
		await waitReceipt(path.join(input.processDir, "memory-ready"), child, HANDSHAKE_TIMEOUT_MS);
		await writeReplayCommand(input.processDir, { id: 1, name: "turn" });
		await waitReceipt(path.join(input.processDir, "control-1.done"), child, HANDSHAKE_TIMEOUT_MS);
		await client.promptAndWait("Continue.", undefined, remaining());
		await client.waitForSettled(remaining());
		// Every routed provider sends to the one stand-in address, so the stop process records each completion's caller,
		// held to the model its cause may send (`assertReplayModelCompletions`). This reads the log while the child can
		// still extend it; `replayWayCompleted` reads it again once the child exited.
		assertReplayModelCompletions(
			readEndedReplayEvents(input.eventsFile).events,
			stop.model,
			stopModels.roles,
			input.runDir,
		);
		// The recorded provider's models.dev requests are answered in process and open no connection.
		const catalogs = readEndedReplayEvents(input.eventsFile).events.filter(
			event => event.kind === "request" && event.requestKind === "models-dev-catalog" && event.point === "received",
		);
		if (
			catalogs.some(
				event => event.kind !== "request" || event.answeredInProcess !== true || event.connectionOpened !== false,
			)
		)
			throw new Error("replay-models-dev-catalog-left-process");
		const servedSha256 = manifest.replayOverlay?.modelsDevCatalogs[replayModelKey(stop.model)] ?? null;
		await Bun.write(
			path.join(input.processDir, "models-dev-catalog.json"),
			JSON.stringify({ count: catalogs.length, sha256: catalogs.length ? servedSha256 : null }),
		);
		// Discovery must leave the model the turn ran on as recorded; only its address is the stand-in's.
		const active = (await client.getState()).model;
		if (replayModelChanges(active, stop.model).length > 0) {
			await Bun.write(path.join(input.processDir, "active-model.json"), JSON.stringify(active ?? null));
			throw new Error("replay-model-capabilities-changed");
		}
		await writeReplayCommand(input.processDir, { id: 2, name: "settle" });
		await waitReceipt(path.join(input.processDir, "control-2.done"), child, remaining());
		const stdin = child.stdin as { write(data: string): unknown; end(): unknown };
		stdin.end();
		result.exitCode = await child.exited;
		checkParent();
		// The compaction proof recomputes memory proofs over these bytes; the caller removes the copy once it is read.
		const storedCopy = replayStoredCopy(input.processDir);
		if (input.backend === "file") {
			fs.copyFileSync(sessionFile, storedCopy);
			fs.chmodSync(storedCopy, 0o600);
		}
		const stored =
			input.backend === "file" ? Bun.file(storedCopy) : await storedSqlSession(directDsn!, sessionFile, storedCopy);
		const storedCheck = await storedBytesAccounted(stored, titleEnd, prefixSha256, stop.end, input.writesFile);
		fs.writeFileSync(path.join(input.processDir, "stored-bytes.json"), JSON.stringify(storedCheck), { mode: 0o600 });
		result.storedBytes = storedCheck.matched ? "matched" : "unaccounted";
		result.completed = replayWayCompleted(
			{
				exitCode: result.exitCode,
				proxyFailures: failures.length,
				storedBytes: result.storedBytes,
				eventsFile: input.eventsFile,
				runDir: input.runDir,
			},
			stop.model,
			stopModels.roles,
		);
	} catch (error) {
		await Bun.write(
			path.join(input.processDir, "failure.json"),
			JSON.stringify({ code: "replay-process-failed", error: replayErrorRecord(error, input.diagnose) }),
		);
		if (client) await client.stop().catch(() => undefined);
		if (child) result.exitCode = await child.exited.catch(() => -1);
	} finally {
		await proxy?.close();
		if (failures.length)
			await Bun.write(path.join(input.processDir, "proxy-failures.json"), JSON.stringify(failures));
		const { events, cut } = readWayEvents(input.eventsFile, result.completed);
		if (cut) result.eventsLineCut = true;
		if (directDsn && admin && input.database) {
			// Evidence only: a failure to explain leaves the run's result as it was.
			try {
				result.explain = await explainStatements(directDsn, executed, events, input.processDir, input.diagnose);
			} catch (error) {
				fs.writeFileSync(
					path.join(input.processDir, "explain-failure.json"),
					JSON.stringify(replayErrorRecord(error, input.diagnose)),
					{ mode: 0o600 },
				);
			}
		}
		if (admin && input.database) {
			await admin.unsafe(`DROP DATABASE ${input.database} WITH (FORCE)`);
			result.databaseDropped = true;
		}
		await admin?.end();
		const wireDirectory = path.join(input.processDir, "wire");
		if (fs.existsSync(wireDirectory))
			for (const name of fs.readdirSync(wireDirectory)) {
				if (!name.endsWith(".jsonl")) continue;
				const file = path.join(wireDirectory, name);
				if (
					!fs.existsSync(`${file}.consumed`) ||
					fs.readFileSync(`${file}.consumed`, "utf8") !== digest(fs.readFileSync(file))
				)
					result.completed = false;
			}
		await Bun.write(input.eventsFile, events.map(event => JSON.stringify(event)).join("\n") + "\n");
		const written = events.find(event => event.kind === "compaction" && event.point === "written");
		if (written?.kind === "compaction") {
			result.compactionEntryFile = written.entryFile ?? null;
			result.compactionRecordFile = written.recordFile ?? null;
			result.fullFoldRecordFile = written.fullFoldRecordFile ?? null;
			// A missing record snapshot is the compaction proof's failure (`compaction-snapshot-missing`).
			if (result.compactionRecordFile && fs.existsSync(result.compactionRecordFile))
				result.compactionRecordSizes = replayCompactionRecordSizes(result.compactionRecordFile);
		}
		const peakRss = events.reduce((peak, event) => Math.max(peak, event.rssBytes), childWatch?.peakBytes ?? 0);
		result.peakRssBytes = peakRss > 0 ? peakRss : null;
		const clockFile = path.join(input.processDir, "clock.json");
		result.clockOriginEpochMs = fs.existsSync(clockFile)
			? (JSON.parse(fs.readFileSync(clockFile, "utf8")) as { originEpochMs: number }).originEpochMs
			: null;
		await stderrWritten?.catch(() => undefined);
		fs.writeFileSync(path.join(input.processDir, "events-summary.json"), JSON.stringify(eventsSummary(events)), {
			mode: 0o600,
		});
		// A way stopped past the limit gives no result, whatever its exit: its failure names the process and the limit.
		parentWatch.close();
		const parentOver = parentWatch.overLimitBytes;
		const childOver = childWatch?.overLimitBytes ?? null;
		result.rssLimit =
			parentOver !== null
				? { process: "parent", rssBytes: parentOver, limitBytes }
				: childOver !== null
					? { process: "child", rssBytes: childOver, limitBytes }
					: null;
		if (result.rssLimit) {
			result.completed = false;
			await Bun.write(
				path.join(input.processDir, "failure.json"),
				JSON.stringify({
					code: `replay-rss-limit-${result.rssLimit.process}`,
					rssMiB: Math.floor(result.rssLimit.rssBytes / 1048576),
					limitMiB: limitBytes / 1048576,
				}),
			);
		}
		await Bun.write(input.resultFile, JSON.stringify(result));
		await fs.promises.rm(sessionDir, { recursive: true, force: true });
		await fs.promises.rm(cwdRoot, { recursive: true, force: true });
	}
	return result;
}

/**
 * A digest-only account of a way's events, small enough to keep after its directory is removed: how many events of
 * each kind and name, every status with its outcome, the last 40 events by kind, phase, name and point, and the shape
 * of each model completion request (turn or startup, size, output budget, temperature, message and tool counts), which
 * tells the turn's own requests from the one-shots the process sends beside it. It holds no path, body or value.
 */
function eventsSummary(events: readonly ReplayEvent[]): Record<string, unknown> {
	const label = (event: ReplayEvent): string | null =>
		"name" in event && typeof event.name === "string"
			? event.name
			: "service" in event && typeof event.service === "string"
				? `${event.service}:${"requestKind" in event ? event.requestKind : ""}`
				: "method" in event && typeof event.method === "string"
					? event.method
					: null;
	const counts: Record<string, number> = {};
	for (const event of events) {
		const key = `${event.kind}:${label(event) ?? ""}`;
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return {
		events: events.length,
		counts,
		recordBuilds: events.flatMap(event => {
			if (event.kind !== "operation" || event.point !== "begin" || event.name !== "buildResumeRecordCandidate")
				return [];
			const end = events.find(
				item => item.kind === "operation" && item.operation === event.operation && item.point !== "begin",
			);
			const evidence = events.flatMap(item => {
				if (
					item.kind !== "operation" ||
					item.name !== "replay.full-fold-evidence" ||
					item.point !== "end" ||
					item.parentOperation !== event.operation ||
					!item.snapshotFile
				)
					return [];
				const timing = JSON.parse(fs.readFileSync(item.snapshotFile, "utf8")) as {
					wallMs: number;
					activeMs: number;
				};
				return [{ wallMs: timing.wallMs, activeMs: timing.activeMs }];
			});
			return [
				{
					operation: event.operation,
					instrumentedWallMs: end ? end.elapsedMs - event.elapsedMs : null,
					evidence,
				},
			];
		}),
		statuses: events.flatMap(event =>
			event.kind === "status"
				? [
						{
							order: event.order,
							name: event.name,
							ok: event.ok,
							detail: event.detail ?? null,
							digest: event.digest ?? null,
						},
					]
				: [],
		),
		modelRequests: events.flatMap(event => {
			if (
				event.kind !== "request" ||
				event.service !== "model" ||
				event.requestKind !== "completion" ||
				event.point !== "sent" ||
				!event.bodyFile
			)
				return [];
			const text = fs.readFileSync(event.bodyFile, "utf8");
			const body = JSON.parse(text) as Record<string, unknown>;
			const messages = body.messages ?? body.input;
			return [
				{
					order: event.order,
					turnOwned: event.turnOwned,
					bodyBytes: Buffer.byteLength(text),
					maxTokens: body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens ?? null,
					temperature: body.temperature ?? null,
					messages: Array.isArray(messages) ? messages.length : null,
					tools: Array.isArray(body.tools) ? body.tools.length : 0,
				},
			];
		}),
		last: events.slice(-40).map(event => ({
			order: event.order,
			kind: event.kind,
			phase: event.phase,
			name: label(event),
			point: "point" in event ? event.point : null,
		})),
	};
}

/** Every snapshot file a run's events name, with the full fold's nested source and record files. */
async function snapshotBytes(
	events: readonly ReplayEvent[],
	shared?: ReadonlyMap<string, Uint8Array>,
): Promise<Map<string, Uint8Array>> {
	const files = new Set<string>();
	for (const event of events) {
		if (event.kind === "operation" && event.snapshotFile) files.add(event.snapshotFile);
		if (event.kind === "write" && event.entryFile) files.add(event.entryFile);
		if (event.kind === "compaction")
			for (const file of [
				event.entryFile,
				event.recordFile,
				event.fullFoldRecordFile,
				event.modelFile,
				event.settingsFile,
				event.exceptionEvidenceFile,
			])
				if (file) files.add(file);
	}
	const snapshots = new Map(shared);
	for (const file of files) {
		const bytes = await Bun.file(file).bytes();
		snapshots.set(file, bytes);
		if (
			!file.endsWith(".json") ||
			!events.some(
				event => event.kind === "operation" && event.snapshotFile === file && event.reason === "full-fold",
			)
		)
			continue;
		const source = JSON.parse(new TextDecoder().decode(bytes)) as { sourceFile?: string; recordFile?: string };
		for (const nested of [source.sourceFile, source.recordFile])
			if (nested) snapshots.set(nested, await Bun.file(nested).bytes());
	}
	return snapshots;
}

/**
 * The capabilities in which the child's active model differs from the stop's recorded descriptor (empty where it is
 * the recorded model at the stand-in's address).
 */
export function replayModelChanges(active: Model | undefined, recorded: Model): string[] {
	if (!active) return ["model"];
	const changed: string[] = [];
	for (const key of ["provider", "id", "api", "contextWindow", "maxTokens", "reasoning"] as const)
		if (active[key] !== recorded[key]) changed.push(key);
	if (active.baseUrl !== REPLAY_MODEL_BASE_URL) changed.push("baseUrl");
	if (!Bun.deepEquals(active.input, recorded.input)) changed.push("input");
	if (!Bun.deepEquals(active.cost, recorded.cost)) changed.push("cost");
	return changed;
}

/**
 * Writes to `file` the routed models.yml the build checked (`manifest.modelsConfigFile`), once its bytes' sha256 is
 * the manifest's `modelsConfigDigest`, and returns those bytes.
 */
export async function copyReplayModelsConfig(
	manifest: Pick<ReplayManifest, "modelsConfigFile" | "modelsConfigDigest">,
	file: string,
): Promise<Uint8Array> {
	const bytes = await Bun.file(manifest.modelsConfigFile).bytes();
	if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== manifest.modelsConfigDigest)
		throw new Error("replay-models-config-digest-mismatch");
	await Bun.write(file, bytes);
	return bytes;
}

/**
 * Refuses the model completions among `events` that the stand-in received from any model but those the stop's child
 * may send. A turn-owned completion (sent once the turn began, and not by the skill-description compressor: among them
 * the turn's own and its compaction's) must be the stop's model, `served`, by provider and id. A completion the
 * compressor sent (`startedBy`) must be the smol role's assigned model, or the tiny role's where smol is assigned none,
 * as the compressor itself falls back. Any other completion sent before the turn is a background one some role
 * started, and must be a model some role is assigned (`roles`): nothing the stop process sees names which role started
 * it, so a role that sends another role's model passes; the check holds each such completion to the set of assigned
 * models, not to its own role's. The stop process records the model the head's transport dispatched each completion
 * for (`dispatched`), because the request alone does not name its provider; a completion without it is refused, and
 * so is one whose body names another model than that. A stop with no completion is refused too.
 */
export function assertReplayModelCompletions(
	events: readonly ReplayEvent[],
	served: Pick<Model, "provider" | "id">,
	roles: ReplayRoleModels,
	runDir: string,
): void {
	const completions = events.filter(
		(event): event is RequestEvent =>
			event.kind === "request" &&
			event.service === "model" &&
			event.requestKind === "completion" &&
			event.point === "sent",
	);
	if (completions.length === 0) throw new Error("replay-model-request-missing");
	for (const { dispatched, bodyFile, turnOwned, startedBy } of completions) {
		if (!dispatched) throw new Error("replay-model-request-caller-missing");
		const body = bodyFile
			? (JSON.parse(fs.readFileSync(confined(runDir, bodyFile), "utf8")) as { model?: unknown })
			: null;
		if (body?.model !== dispatched.model) throw new Error("replay-model-request-not-caller-model");
		if (turnOwned) {
			if (dispatched.provider !== served.provider || dispatched.model !== served.id)
				throw new Error("replay-model-request-not-stop-model");
		} else if (startedBy === "skill-description") {
			const assigned = roles.smol ?? roles.tiny;
			if (!assigned || assigned.provider !== dispatched.provider || assigned.id !== dispatched.model)
				throw new Error("replay-model-request-not-smol-model");
		} else if (
			!Object.values(roles).some(model => model.provider === dispatched.provider && model.id === dispatched.model)
		)
			throw new Error("replay-model-request-not-role-model");
	}
}

/**
 * Whether a way whose child has exited completed: it exited 0, its proxy saw no failure and its stored bytes are
 * accounted for, and then every model completion of its whole event log passes `assertReplayModelCompletions`, which
 * throws its refusal. The check after the turn reads the log while the child can still send requests (a compression
 * still pending, the settle, the drain after stdin closes); this one reads the log the child can no longer extend.
 */
export function replayWayCompleted(
	way: {
		exitCode: number | null;
		proxyFailures: number;
		storedBytes: ReplayProcessResult["storedBytes"];
		eventsFile: string;
		runDir: string;
	},
	served: Pick<Model, "provider" | "id">,
	roles: ReplayRoleModels,
): boolean {
	const completed = way.exitCode === 0 && way.proxyFailures === 0 && way.storedBytes === "matched";
	if (completed) assertReplayModelCompletions(readReplayEvents(way.eventsFile), served, roles, way.runDir);
	return completed;
}

export type ReplayCompactionChoice =
	| { plan: ReplayCompactionPlan; failure?: undefined }
	| { plan?: undefined; failure: ReplayFailure };

/**
 * The compaction plan for a stop: the first method the product would use for the model as the child
 * sees it. That method must be the one the stop's own compaction entry recorded, so the replay runs
 * the recorded method; any other answer is a failure, never a substitute plan.
 */
export async function replayCompactionPlan(
	manifest: ReplayManifest,
	settings: Settings,
	stop: ReplayStop,
): Promise<ReplayCompactionChoice> {
	const model = replayPresentedModel(stop.model);
	const policy = resolveModelCompactionSettings(settings, model);
	const method = resolveCompactionMethodOrder(policy.methodOrder).find(candidate =>
		candidate === "remote"
			? canUseRemoteCompaction(model, resolveMethodSettings(policy, candidate))
			: candidate === "snapcompact"
				? sendsImageInputOnWire(model)
				: true,
	);
	const entry = Bun.file(manifest.work.path).slice(
		stop.compaction.start,
		stop.compaction.start + stop.compaction.bytes,
	);
	const recorded = (JSON.parse(await entry.text()) as { method?: unknown }).method;
	if (!method || method !== recorded) return { failure: { code: "compaction-method-not-recorded", stop: stop.k } };
	return { plan: compactionPlan({ model, settings, settingsFile: manifest.roleSettingsFile, method }) };
}

export function failedCompactionProof(stop: number, failures: ReplayFailure[]): ReplayCompactionProof {
	return { stop, failures, entryFile: null, recordFile: null, entryDigest: null, recordDigest: null };
}

/**
 * The compaction proof of a comparison pair: the partial way's record checked against the full way's fold, and each
 * way's memory proofs against its stored copy (`replayStoredCopy`). The run-level control `stored-byte` changes one
 * byte of the partial way's copy, in the line before the cut, before the proof reads it. A way that did not complete
 * fails the proof unread: its child can have been stopped before it wrote a file its events name (the full fold's
 * record is named when the fold starts and written with the compaction entry). A completed way wrote every such file,
 * so one missing there is a harness fault, and its read throws.
 */
export async function proveReplayCompaction(input: {
	stop: ReplayStop;
	plan: ReplayCompactionPlan;
	settings: Settings;
	runDir: string;
	runs: readonly ReplayVerdictRun[];
	control?: "stored-byte";
}): Promise<ReplayCompactionProof> {
	const [partial, full] = input.runs;
	if (!partial || !full) throw new Error("replay-compaction-pair-missing");
	const incomplete = input.runs.filter(run => !run.result.completed);
	if (incomplete.length > 0)
		return failedCompactionProof(
			input.stop.k,
			incomplete.map(run => ({ code: "compaction-way-incomplete", stop: input.stop.k, way: run.result.way })),
		);
	const processDir = (run: ReplayVerdictRun): string => path.dirname(run.result.eventsFile);
	const processInput = JSON.parse(
		fs.readFileSync(path.join(processDir(partial), "input.json"), "utf8"),
	) as ReplayProcessInput;
	const manifest = JSON.parse(fs.readFileSync(processInput.manifestFile, "utf8")) as ReplayManifest;
	if (input.control === "stored-byte") {
		const record = partial.result.compactionRecordFile
			? (JSON.parse(fs.readFileSync(partial.result.compactionRecordFile, "utf8")) as ResumeRecord)
			: null;
		const state = record
			? (decodeReducerState(record.reducers, memoryTranscriptReducer.id) as { proofEnd?: number })
			: null;
		if (typeof state?.proofEnd !== "number") throw new Error("replay-proof-control-no-proof-end");
		const fd = fs.openSync(replayStoredCopy(processDir(partial)), "r+");
		try {
			const byte = Buffer.alloc(1);
			fs.readSync(fd, byte, 0, 1, state.proofEnd - 2);
			byte[0]! ^= 1;
			fs.writeSync(fd, byte, 0, 1, state.proofEnd - 2);
		} finally {
			fs.closeSync(fd);
		}
	}
	const fullRecord = full.result.fullFoldRecordFile;
	if (fullRecord)
		for (const run of input.runs) {
			run.result.fullFoldRecordFile = fullRecord;
			for (const event of run.events)
				if (event.kind === "compaction" && event.point === "written") event.fullFoldRecordFile = fullRecord;
		}
	const fullSnapshots = await snapshotBytes(full.events);
	const fullRun: ReplayCompactionRun = {
		events: full.events,
		snapshots: fullSnapshots,
		storedFile: replayStoredCopy(processDir(full)),
		storedBytes: full.result.storedBytes ?? null,
	};
	return verifyCompaction({
		stop: input.stop,
		plan: input.plan,
		settings: input.settings,
		runDir: input.runDir,
		workFile: manifest.work.path,
		partial: {
			events: partial.events,
			snapshots: await snapshotBytes(partial.events, fullSnapshots),
			storedFile: replayStoredCopy(processDir(partial)),
			storedBytes: partial.result.storedBytes ?? null,
		},
		full: fullRun,
		accounting: partial.accounting,
	});
}
