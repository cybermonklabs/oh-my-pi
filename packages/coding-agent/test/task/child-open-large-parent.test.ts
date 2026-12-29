/**
 * A new subagent's session open under a large parent on PostgreSQL (INFRA-3570).
 *
 * The parent is a stored transcript of many entries (tool results and compactions), open and claimed by a live
 * `SessionManager` on the same store, as an inline parent subagent's is. The child is spawned the way the task tool
 * spawns it (`runSubprocess`, inline, its transcript under the parent's artifacts directory). The probe measures the
 * child's `SessionManager.open` (the `sessionOpenMs` span of the launch timing): its wall time, the process CPU, the
 * longest event-loop block, and the statements and bytes the store's client sent and read meanwhile.
 *
 * The row: what a new child needs from the store is its own key's index row, the lease of the parent's tree it
 * writes under, and the write of its header (three transactions). Its open reads no byte of the parent's transcript,
 * parses none of the parent's cold-entry records, runs no full collection and sends no whole transcript, whatever the
 * parent's size, also while the parent waits to resend an append the store refused (the child's landed write is what
 * sends it, `SessionManager.#storeAccepted`). A control in the same case shows the counter does see the parent's bytes
 * when the parent's own open reads them.
 *
 * PostgreSQL only, when `OMP_TEST_SQL_POSTGRES_URL` names a database.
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
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
}

/** What the store's client sent and read. */
interface Counter {
	/** `unsafe()` calls: one message each. */
	messages: number;
	/** Bytes of the strings and byte arrays the answers held. */
	bytes: number;
	/** Bytes of the string values the messages sent: a whole rewrite of a transcript sends all of it. */
	sentBytes: number;
	/** Messages whose values name the parent's transcript or a key under its artifacts directory but the child's. */
	parentMessages: number;
	/** Bytes of the answers to those messages. */
	parentBytes: number;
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
		coldRecords: 0,
		coldBytes: 0,
		fullCollections: 0,
	};
}

function answerBytes(value: unknown): number {
	if (typeof value === "string") return Buffer.byteLength(value, "utf8");
	if (value instanceof Uint8Array) return value.byteLength;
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

/**
 * `client`, every message of which (pooled, in a transaction, on a reserved connection) adds to `counter.current`.
 * While `fault.left` is above 0, each write transaction fails as if the server ended it (25P03): the message holding
 * its opening fails unsent when it also holds its `COMMIT`, else the opening runs and the next statement fails unsent.
 */
function countingClient(
	client: SqlSessionStorageClient,
	counter: { current: Counter },
	namesParent: (values: unknown[] | undefined) => boolean,
	fault: { left: number },
): SqlSessionStorageClient {
	const count = async (send: () => Promise<SqlSessionStorageResult>, query: string, values: unknown[] | undefined) => {
		const into = counter.current;
		into.messages++;
		for (const value of values ?? []) {
			if (typeof value === "string") into.sentBytes += Buffer.byteLength(value, "utf8");
		}
		into.queries?.push(query.replace(/\s+/g, " ").slice(0, 140));
		const answer = await send();
		const bytes = answerBytes(answer);
		into.bytes += bytes;
		if (namesParent(values)) {
			into.parentMessages++;
			into.parentBytes += bytes;
		}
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
		// Each size its own parent and child: a spawned id stays registered for the rest of the test.
		const sessionsDir = path.join(temp.path(), "sessions");
		const rootId = `01a2a555-9126-7000-9000-${entries.toString(16).padStart(12, "0")}`;
		const rootStem = path.join(sessionsDir, `2026-12-29T00-00-00-000Z_${rootId}`);
		const rootFile = `${rootStem}.jsonl`;
		const parentId = `01a2a555-9126-7000-8000-${entries.toString(16).padStart(12, "0")}`;
		const parentStem = nested
			? path.join(rootStem, `Parent${entries}`)
			: path.join(sessionsDir, `2026-12-29T00-00-00-000Z_${parentId}`);
		const parentFile = `${parentStem}.jsonl`;
		const childId = `ChildOpen${entries}`;
		const childFile = path.join(parentStem, `${childId}.jsonl`);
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
		const namesParent = (values: unknown[] | undefined) =>
			(values ?? []).some(
				value =>
					typeof value === "string" &&
					(value === parentFile || (value.startsWith(`${parentStem}${path.sep}`) && value !== childFile)),
			);
		// Loaded by scope, as a process's store is: each open reads the keys it names.
		const storage = await db.open({
			load: false,
			wrap: client => countingClient(client, counter, namesParent, fault),
		});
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
		if (shape.refusedParentWrite) {
			// More refusals than the store retries: the append's failure reaches the parent, which queues for a resend.
			fault.left = 4;
			parent.appendMessage({ role: "user", content: "refused turn", timestamp: Date.now() });
			await parent.flush().catch(() => undefined);
			fault.left = 0;
		}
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
			// The child's open: from its `SessionManager.open` call to the manager it gives.
			const open = { counter: { ...newCounter(), queries: [] as string[] }, ms: 0, cpuMs: 0, maxBlockMs: 0 };
			const spawnCounter = newCounter();
			const originalOpen = SessionManager.open.bind(SessionManager);
			vi.spyOn(SessionManager, "open").mockImplementation(async (file, dir, store, options) => {
				if (file !== childFile) return originalOpen(file, dir, store, options);
				counter.current = open.counter;
				// The longest event-loop block is a real-time measure: a fake clock would not see a synchronous stretch.
				let last = performance.now();
				const ticker = setInterval(() => {
					const now = performance.now();
					open.maxBlockMs = Math.max(open.maxBlockMs, now - last);
					last = now;
				}, 5);
				const started = performance.now();
				const cpu = process.cpuUsage();
				try {
					return await originalOpen(file, dir, store, options);
				} finally {
					const used = process.cpuUsage(cpu);
					open.ms = performance.now() - started;
					open.cpuMs = (used.user + used.system) / 1000;
					open.maxBlockMs = Math.max(open.maxBlockMs, performance.now() - last);
					clearInterval(ticker);
					// The rest of the spawn counts into the spawn's own counter, added below.
					counter.current = spawnCounter;
				}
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
			counter.current = spawnCounter;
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
			counter.current = newCounter();
			const total: Counter = {
				messages: spawnCounter.messages + open.counter.messages,
				bytes: spawnCounter.bytes + open.counter.bytes,
				sentBytes: spawnCounter.sentBytes + open.counter.sentBytes,
				parentMessages: spawnCounter.parentMessages + open.counter.parentMessages,
				parentBytes: spawnCounter.parentBytes + open.counter.parentBytes,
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
			vi.restoreAllMocks();
			await parent.close().catch(() => undefined);
			await root?.close().catch(() => undefined);
			await authStorage.close();
			await storage.drain().catch(() => undefined);
		}
	}

	it("reads nothing of a large parent in a new child's open: no transcript byte, cold record or full collection", async () => {
		// About 45 MB of parent, and as much of its root, held whole in memory; other sessions and siblings in the table.
		const row = await spawnUnder({
			entries: 20_000,
			toolResultBytes: 8_000,
			compactEvery: 0,
			otherRows: 20_000,
			siblings: 200,
			nested: true,
			refusedParentWrite: true,
		});
		expect({ exitCode: row.exitCode, error: row.error }).toEqual({ exitCode: 0, error: undefined });
		// Control: the counter sees the parent's bytes when an open reads them, as the parent's own open did.
		expect(row.parentOpen.parentBytes).toBeGreaterThanOrEqual(row.parentBytes);
		// The child's open reads its own key's row and the tree's lease, and writes its header: nothing of the parent.
		expect({
			parentBytes: row.open.parentBytes,
			coldRecords: row.open.coldRecords,
			fullCollections: row.open.fullCollections,
		}).toEqual({ parentBytes: 0, coldRecords: 0, fullCollections: 0 });
		expect(row.open.bytes).toBeLessThan(16 * 1024);
		// The parent's resend, which the child's landed write starts, sends its missing entry, not its whole transcript.
		expect(row.open.sentBytes).toBeLessThan(64 * 1024);
		expect(row.open.messages).toBeLessThanOrEqual(48);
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
