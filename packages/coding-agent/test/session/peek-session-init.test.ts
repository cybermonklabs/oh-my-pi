import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type AgentLifecycleApi,
	AgentLifecycleManager,
	freeAgentIdForSpawn,
	type PersistedSubagentReviverFactory,
	spawnIdRefusal,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	RACED_READ_RETRIES,
	SessionReadConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { SubagentSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import { TempDir } from "@oh-my-pi/pi-utils";
import { appendLines, line, paddedTranscript, TIMESTAMP } from "./chunked-read-race";
import { type LeaseDb, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const tempDirs: TempDir[] = [];
const LARGE_SESSION_BYTES = 9 * 1024 * 1024;

function makeTempDir(prefix: string): string {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir.path();
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

class LargeFileSessionStorage extends FileSessionStorage {
	override statSync(filePath: string) {
		return { ...super.statSync(filePath), size: LARGE_SESSION_BYTES };
	}
	override async readText(): Promise<string> {
		throw new Error("Large sessions must stream");
	}
}

function spawnSpec(model: string): SubagentSpawnSpec {
	return {
		v: 1,
		model,
		thinkingLevel: null,
		perCallModel: false,
		settings: { layers: { global: {}, overrides: {}, derived: false } },
		tools: { mountedToolNames: [], keepTodo: false, customTools: [] },
		policy: { cwd: "/work" },
		identity: { agentId: "Child" },
		prompt: {
			id: "Child",
			agentSystemPrompt: "agent prompt",
			context: "",
			planReference: "",
			planReferencePath: "",
			worktree: "",
			structured: true,
			outputSchemaOverridesAgent: false,
			ircEnabled: false,
		},
		wake: { agent: { name: "task", description: "", source: "bundled" } },
	};
}

function assistantMessage(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

describe("SessionManager.peekSessionInit", () => {
	it("returns the latest session_init contract (tools/spawns/readSummarize) and the header cwd", async () => {
		const cwd = makeTempDir("@pi-peek-cwd-");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		manager.appendSessionInit({ systemPrompt: ["first"], task: "t1", tools: ["read"], spawns: "" });
		manager.appendSessionInit({
			systemPrompt: ["second", "rules"],
			task: "t2",
			tools: ["read", "bash", "yield"],
			spawns: "task",
			readSummarize: false,
			restrictToolNames: true,
		});
		// Flush buffered entries (header + inits) so the lock-free peek can read them off disk.
		manager.appendMessage(assistantMessage("flush"));

		const peek = await SessionManager.peekSessionInit(sessionFile);
		expect(peek?.cwd).toBe(manager.getCwd());
		// Latest init wins — the reviver must rebuild from the most recent contract.
		expect(peek?.init?.systemPrompt).toEqual(["second", "rules"]);
		expect(peek?.init?.tools).toEqual(["read", "bash", "yield"]);
		expect(peek?.init?.spawns).toBe("task");
		expect(peek?.init?.readSummarize).toBe(false);
		expect(peek?.init?.restrictToolNames).toBe(true);
	});

	it("returns the latest record's spawn spec, which a record rebased from it carries", async () => {
		const cwd = makeTempDir("@pi-peek-spawn-spec-");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");
		const latest = spawnSpec("openrouter/z-ai/glm-4.7@cerebras");

		manager.appendSessionInit({ systemPrompt: ["first"], task: "t", tools: ["read"], spawnSpec: spawnSpec("a/b") });
		manager.appendSessionInit({ systemPrompt: ["second"], task: "t", tools: ["read"], spawnSpec: latest });
		// A model call on a new base prompt appends a record copied from the latest one.
		const init = extractSessionInit(manager.getEntries());
		if (!init) throw new Error("Expected a session_init");
		manager.appendSessionInit({ ...init, systemPrompt: ["rebased"] });
		manager.appendMessage(assistantMessage("flush"));

		const peek = await SessionManager.peekSessionInit(sessionFile);
		expect(peek?.init?.systemPrompt).toEqual(["rebased"]);
		expect(peek?.init?.spawnSpec).toEqual(latest);
	});

	it("streams large file-backed sessions without a full read", async () => {
		const cwd = makeTempDir("@pi-peek-stream-");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");

		manager.appendSessionInit({ systemPrompt: ["first"], task: "task", tools: ["read"], spawns: "" });
		manager.appendSessionInit({ systemPrompt: ["second"], task: "task", tools: ["read"], spawns: "" });
		manager.appendMessage(assistantMessage("journal tail"));

		const peek = await SessionManager.peekSessionInit(sessionFile, new LargeFileSessionStorage());
		expect(peek?.cwd).toBe(manager.getCwd());
		expect(peek?.init?.systemPrompt).toEqual(["second"]);
	});

	it("preserves non-file storage behavior", async () => {
		const cwd = makeTempDir("@pi-peek-memory-");
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");
		manager.appendSessionInit({ systemPrompt: ["first"], task: "task", tools: ["read"], spawns: "" });
		manager.appendSessionInit({ systemPrompt: ["second"], task: "task", tools: ["read"], spawns: "" });
		manager.appendMessage(assistantMessage("journal tail"));

		const peek = await SessionManager.peekSessionInit(sessionFile, storage);
		expect(peek?.cwd).toBe(manager.getCwd());
		expect(peek?.init?.systemPrompt).toEqual(["second"]);
	});

	it("returns init: null for a session file with no session_init (a main/legacy session)", async () => {
		const cwd = makeTempDir("@pi-peek-legacy-");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file path");
		manager.appendMessage(assistantMessage("hi"));

		const peek = await SessionManager.peekSessionInit(sessionFile);
		expect(peek?.cwd).toBe(manager.getCwd());
		expect(peek?.init).toBeNull();
	});

	it("reads a legacy joined-string system prompt as one block", async () => {
		const file = path.join(makeTempDir("@pi-peek-legacy-prompt-"), "legacy.jsonl");
		const content = [
			{ type: "session", version: 3, id: "legacy", timestamp: "2026-08-15T00:00:00.000Z", cwd: "/tmp" },
			{
				type: "session_init",
				id: "legacy-init",
				parentId: null,
				timestamp: "2026-08-15T00:00:00.000Z",
				systemPrompt: "base\n\nrules",
				task: "task",
				tools: [],
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n");
		await Bun.write(file, `${content}\n`);

		const peek = await SessionManager.peekSessionInit(file);
		expect(peek?.init?.systemPrompt).toEqual(["base\n\nrules"]);
	});

	it("returns null when the first entry is not a session header", async () => {
		const file = path.join(makeTempDir("@pi-peek-invalid-header-"), "invalid.jsonl");
		const content = [
			{
				type: "session_init",
				id: "invalid-first",
				parentId: null,
				timestamp: "2026-08-15T00:00:00.000Z",
				systemPrompt: "invalid",
				task: "task",
				tools: [],
			},
			{
				type: "session",
				version: 3,
				id: "late-header",
				timestamp: "2026-08-15T00:00:00.000Z",
				cwd: "/wrong",
			},
			{
				type: "session_init",
				id: "late-init",
				parentId: "late-header",
				timestamp: "2026-08-15T00:00:00.000Z",
				systemPrompt: "late",
				task: "task",
				tools: [],
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n");
		await Bun.write(file, `${content}\n`);

		expect(await SessionManager.peekSessionInit(file)).toBeNull();
		expect(await SessionManager.peekSessionInit(file, new LargeFileSessionStorage())).toBeNull();
	});

	it("returns null for a file that cannot be read", async () => {
		const peek = await SessionManager.peekSessionInit(path.join(makeTempDir("@pi-peek-missing-"), "nope.jsonl"));
		expect(peek).toBeNull();
	});
});

const REFUSED_ID = "01a1f000-0000-7000-8000-000000001185";
/** How a read of the probe transcript is refused: a stall past the bound, a SQLite error past it, or one at once. */
type Refusal = "stall" | "late error" | "error";

/** A statement that runs over `rows` rows on the reader's own connection, then fails with SQLite's integer overflow. */
function failing(rows: number): string {
	return `WITH RECURSIVE delay(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM delay WHERE n < ${rows}) SELECT sum(CASE WHEN n = ${rows} THEN abs(-9223372036854775808) ELSE n END) AS worked FROM delay`;
}
const OTHER_ID = "01a1f000-0000-7000-8000-000000001186";

/**
 * A store on `db` whose chunked reads of a transcript each take the second check pass at their end (a commit to
 * `other` moves the mark during the read and its first check pass) and stall 420 ms inside it, past that pass's bound,
 * `times` times: each such read is rolled back and refused. Later reads run as they are. With `how: "late error"` the
 * pass's closing mark runs a statement on the reader's thread past the bound that then fails with SQLite's own error
 * instead; with `how: "error"` the read's first page fails at once with that error.
 */
async function refusingReader(db: LeaseDb, other: string, times: number, how: Refusal = "stall") {
	const count = { stalls: 0, rollbacks: 0 };
	let snapshot = false;
	let moved = false;
	let pass = 0;
	let page = 0;
	const reader = await db.open({
		claims: false,
		wrap: client => ({
			options: client.options,
			transaction: callback => client.transaction(callback),
			async unsafe(query, values) {
				if (query === "BEGIN") snapshot = true;
				if (query === "ROLLBACK" && snapshot) count.rollbacks++;
				if (query === "COMMIT" || query === "ROLLBACK") {
					snapshot = false;
					moved = false;
					pass = 0;
				}
				if (query.includes(" AS first_part")) {
					pass++;
					page = 0;
				}
				if (query.startsWith("SELECT start_offset,") && query.includes(`${db.table}_parts`)) {
					page++;
					if (how === "error" && !snapshot && pass === 1 && page === 1 && count.stalls < times) {
						count.stalls++;
						return client.unsafe(failing(1));
					}
					if (!snapshot && page === 2 && pass <= 2 && count.stalls < times) {
						await db.sql(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = @1`, [other]);
						moved = true;
					}
					if (how === "stall" && snapshot && moved && page === 2 && count.stalls < times) {
						const rows = await client.unsafe(query, values);
						count.stalls++;
						await Bun.sleep(420);
						return rows;
					}
				}
				const closingMark = query === "PRAGMA data_version" && snapshot && moved && pass === 3 && page >= 2;
				if (how === "late error" && closingMark && count.stalls < times) {
					count.stalls++;
					// About a second on the reader's thread, past the bound, then SQLite's integer overflow.
					return client.unsafe(failing(8_000_000));
				}
				return client.unsafe(query, values);
			},
		}),
	});
	return { reader, count };
}

/** What a peek or a cold revival of the probe transcript came to, as a label. */
async function outcomeOf(work: Promise<unknown>): Promise<string> {
	try {
		const value = await work;
		if (typeof value === "function") return "reviver";
		if (value === null || value === undefined) return String(value);
		return `init: ${(value as { init: { task?: string } | null }).init?.task ?? null}`;
	} catch (error) {
		if (error instanceof SessionReadConflictError) return "read conflict";
		throw error;
	}
}

// A subagent's transcript of 9 MiB, read in chunks, ends with its contract (`session_init`). Each read of it is
// refused (a read conflict) once, or every time the readers retry it: a refusal says nothing of what the transcript
// holds, so neither the peek nor cold revival may read it as a transcript with no contract.
describe("SessionManager.peekSessionInit on a read the store refuses", () => {
	for (const times of [1, RACED_READ_RETRIES + 1]) {
		const always = times > RACED_READ_RETRIES;
		const title = always ? "answers the read conflict, never no contract," : "reads the contract";
		it(`${title} after ${times} refused reads`, async () => {
			// If this regresses, a parked subagent whose transcript a busy SQLite store refuses to read a few times
			// in a row is taken for one that recorded no contract: it is never revived, and its id can be reclaimed.
			await using db = await openLeaseDb("sqlite", "");
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, `probe_${REFUSED_ID}.jsonl`);
			const other = path.join(dir, `mark_${OTHER_ID}.jsonl`);
			const writer = await db.open({ claims: false });
			const [, ...rest] = paddedTranscript(REFUSED_ID, "first", "a", 9);
			const cwd = db.dir.path();
			const header = line({ type: "session", version: 3, id: REFUSED_ID, timestamp: TIMESTAMP, cwd });
			const init = line({
				type: "session_init",
				id: "init",
				parentId: null,
				timestamp: TIMESTAMP,
				systemPrompt: ["persisted prompt"],
				task: "persisted task",
				tools: ["read"],
			});
			await appendLines(writer, file, [header, ...rest, init]);
			await writer.writeText(other, transcript(OTHER_ID, "unrelated"));
			await writer.drain();
			const before = (await db.row(file))?.content;
			expect(before?.includes("persisted task")).toBe(true);
			const ref = { id: "Probe", displayName: "Probe", sessionFile: file, status: "parked" };
			const revive = (storage: SqlSessionStorage) =>
				createPersistedSubagentReviverFactory({
					session: {} as unknown as AgentSession,
					authStorage: {} as never,
					modelRegistry: { authStorage: {} } as ModelRegistry,
					settings: Settings.isolated(),
					enableLsp: false,
					storage,
				})(ref as unknown as AgentRef);

			const peeking = await refusingReader(db, other, times);
			const peek = await outcomeOf(SessionManager.peekSessionInit(file, peeking.reader));
			const reviving = await refusingReader(db, other, times);
			const revived = await outcomeOf(revive(reviving.reader));
			const after = (await db.row(file))?.content;
			const fresh = await SessionManager.peekSessionInit(file, writer);

			console.log(JSON.stringify({ times, peeking: peeking.count, reviving: reviving.count, peek, revived }));
			expect({ peeking: peeking.count, reviving: reviving.count }).toEqual({
				peeking: { stalls: times, rollbacks: times },
				reviving: { stalls: times, rollbacks: times },
			});
			// The transcript is unchanged, and a read that is not refused finds its contract.
			expect(after).toBe(before);
			expect(fresh?.init?.task).toBe("persisted task");
			// Refused every time, the peek and cold revival answer the read conflict: not `null` (no session), not
			// `init: null` (no contract), not `undefined` (nothing to revive). Refused once, the retry reads it.
			expect({ peek, revived }).toEqual(
				always
					? { peek: "read conflict", revived: "read conflict" }
					: { peek: "init: persisted task", revived: "reviver" },
			);
		}, 60_000);
	}
});

/** The probe transcript of 9 MiB, its header naming `cwd`, ending with a contract (a seance's, with `seance`). */
async function contractTranscript(db: LeaseDb, file: string, cwd: string, seance = false): Promise<string> {
	const writer = await db.open({ claims: false });
	const [, ...rest] = paddedTranscript(REFUSED_ID, "first", "a", 9);
	const header = line({
		type: "session",
		version: 3,
		id: REFUSED_ID,
		timestamp: TIMESTAMP,
		cwd,
		...(seance ? { seanceSource: "01a1f000-0000-7000-8000-000000001187" } : {}),
	});
	const init = line({
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp: TIMESTAMP,
		systemPrompt: ["persisted prompt"],
		task: "persisted task",
		tools: ["read"],
		...(seance ? { agent: "seance", restrictToolNames: true, resolvedModel: "anthropic/claude-sonnet-4-5" } : {}),
	});
	await appendLines(writer, file, [header, ...rest, init]);
	await writer.drain();
	return (await db.row(file))!.content;
}

/**
 * Whether `AgentLifecycleManager.reclaimDeadCorpse` took a parked ref on `sessionFile` from the registry, cold revival
 * reading it through `storage`, with a model registry that has no background refresh (a seance's restore throws).
 */
async function reclaims(sessionFile: string, storage: SqlSessionStorage) {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	try {
		const ref = registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		lifecycle.setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: {} as unknown as AgentSession,
				authStorage: {} as never,
				modelRegistry: { authStorage: {} } as ModelRegistry,
				settings: Settings.isolated(),
				enableLsp: false,
				storage,
			}),
			() => 0,
		);
		const reclaimed = await lifecycle.reclaimDeadCorpse(ref.id, ref);
		return { reclaimed, kept: registry.get(ref.id) === ref };
	} finally {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	}
}

// A parked subagent whose transcript holds its contract, and whose cold revival comes to no answer: every read of
// the transcript refused (a stall past the bound), failed past the bound by SQLite, or failed at once by SQLite;
// the restore of a seance's source throwing; or its workspace that cannot be looked at. Whether it can come back is
// unknown, so a reclaim of its id keeps it registered. The controls are answers: a transcript with no contract and
// a workspace that is gone are reclaimed.
describe("AgentLifecycleManager.reclaimDeadCorpse of a parked ref cold revival gives no answer for", () => {
	const reads = [
		{ name: "a read refused every time", how: "stall" },
		{ name: "a read SQLite fails past the bound every time", how: "late error" },
		{ name: "a read SQLite fails at once", how: "error" },
	] as const;
	for (const { name, how } of reads) {
		it(`keeps it, on ${name}`, async () => {
			// If this regresses, a spawn that reuses a parked subagent's id takes it from the registry while its
			// transcript still holds its contract: that subagent can no longer be reached by its id.
			await using db = await openLeaseDb("sqlite", "");
			const dir = path.join(db.dir.path(), "sessions", "-project-");
			const file = path.join(dir, `probe_${REFUSED_ID}.jsonl`);
			const other = path.join(dir, `mark_${OTHER_ID}.jsonl`);
			const before = await contractTranscript(db, file, db.dir.path());
			const writer = await db.open({ claims: false });
			await writer.writeText(other, transcript(OTHER_ID, "unrelated"));
			await writer.drain();
			const times = RACED_READ_RETRIES + 1;

			const peeking = await refusingReader(db, other, times, how);
			let cause: unknown;
			const peek = await outcomeOf(
				SessionManager.peekSessionInit(file, peeking.reader).catch((error: unknown) => {
					if (error instanceof SessionReadConflictError) cause = error.cause;
					throw error;
				}),
			);
			const reclaiming = await refusingReader(db, other, times, how);
			const reclaim = await reclaims(file, reclaiming.reader);
			const after = (await db.row(file))?.content;
			const fresh = await SessionManager.peekSessionInit(file, writer);

			const counts = { peeking: peeking.count, reclaiming: reclaiming.count };
			console.log(JSON.stringify({ how, ...counts, peek, cause: String(cause), reclaim }));
			// Every read was refused as set up: four reads each rolled back, or one that failed at once.
			const refused = how === "error" ? { stalls: 1, rollbacks: 0 } : { stalls: times, rollbacks: times };
			expect(counts).toEqual({ peeking: refused, reclaiming: refused });
			expect(after).toBe(before);
			expect(fresh?.init?.task).toBe("persisted task");
			// No answer: the peek answers the read conflict (with SQLite's failure as its cause), and the ref stays.
			if (how !== "stall") expect(String(cause)).toContain("integer overflow");
			expect({ peek, reclaim }).toEqual({ peek: "read conflict", reclaim: { reclaimed: false, kept: true } });
		}, 120_000);
	}

	it("keeps it, when the restore of a seance's source throws", async () => {
		// If this regresses, a parked seance whose model registry fails as it is restored is taken from the registry.
		await using db = await openLeaseDb("sqlite", "");
		const file = path.join(db.dir.path(), "sessions", "-project-", `probe_${REFUSED_ID}.jsonl`);
		await contractTranscript(db, file, db.dir.path(), true);
		const storage = await db.open({ claims: false });
		const peek = await SessionManager.peekSessionInit(file, storage);
		expect(peek?.seanceSource).toBeDefined();
		expect(peek?.init?.agent).toBe("seance");
		// The model registry has no background refresh to wait for: the restore throws a TypeError.
		const reclaim = await reclaims(file, storage);
		expect(reclaim).toEqual({ reclaimed: false, kept: true });
	}, 60_000);

	it("keeps it, when its workspace cannot be looked at", async () => {
		// If this regresses, a parked subagent whose workspace a stat cannot reach (permissions, I/O) is taken from the
		// registry as if that workspace were gone.
		await using db = await openLeaseDb("sqlite", "");
		const cwd = path.join(db.dir.path(), "workspace");
		await fsPromises.mkdir(cwd);
		const file = path.join(db.dir.path(), "sessions", "-project-", `probe_${REFUSED_ID}.jsonl`);
		await contractTranscript(db, file, cwd);
		const storage = await db.open({ claims: false });
		const stat = fsPromises.stat.bind(fsPromises);
		const looked: string[] = [];
		const failStat = (target: string, options?: unknown) => {
			if (String(target) !== cwd) return stat(target, options as never);
			looked.push(String(target));
			return Promise.reject(Object.assign(new Error(`EIO: i/o error, stat '${cwd}'`), { code: "EIO" }));
		};
		const spy = vi.spyOn(fsPromises, "stat").mockImplementation(failStat as typeof fsPromises.stat);
		try {
			const reclaim = await reclaims(file, storage);
			// The stat of the workspace was the one that failed.
			expect(looked.length).toBeGreaterThan(0);
			expect(reclaim).toEqual({ reclaimed: false, kept: true });
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	it("reclaims it, when its transcript holds no contract or its workspace is gone", async () => {
		// The controls: answers that the ref cannot come back reclaim it, as before.
		await using db = await openLeaseDb("sqlite", "");
		const dir = path.join(db.dir.path(), "sessions", "-project-");
		const storage = await db.open({ claims: false });
		const bare = path.join(dir, `mark_${OTHER_ID}.jsonl`);
		await storage.writeText(bare, transcript(OTHER_ID, "no contract"));
		await storage.drain();
		const gone = path.join(dir, `probe_${REFUSED_ID}.jsonl`);
		await contractTranscript(db, gone, path.join(db.dir.path(), "removed-workspace"));
		const answers = { noContract: await reclaims(bare, storage), workspaceGone: await reclaims(gone, storage) };
		expect(answers).toEqual({
			noContract: { reclaimed: true, kept: false },
			workspaceGone: { reclaimed: true, kept: false },
		});
	}, 60_000);
});

/**
 * A transcript of its own: a header naming `cwd`, and the contract of a subagent or (with `model`) of a seance, with
 * `tools` as its tools.
 */
async function parkedTranscript(file: string, cwd: string, model?: string, tools = ["read"]): Promise<void> {
	const timestamp = new Date().toISOString();
	const header = {
		type: "session",
		version: 3,
		id: REFUSED_ID,
		timestamp,
		cwd,
		...(model ? { seanceSource: OTHER_ID } : {}),
	};
	const init = {
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp,
		systemPrompt: ["persisted prompt"],
		task: "persisted task",
		tools,
		...(model ? { agent: "seance", restrictToolNames: true, resolvedModel: model } : {}),
	};
	await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(init)}\n`);
}

/** A parked ref on `sessionFile`, registered fresh, and what a spawn of its id then does to it. */
async function spawnOver(sessionFile: string, install: (lifecycle: AgentLifecycleApi) => void) {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const registry = AgentRegistry.global();
	try {
		install(AgentLifecycleManager.global());
		const ref = registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		const spawnAllowed = await freeAgentIdForSpawn(registry, ref.id);
		return { spawnAllowed, kept: registry.get(ref.id) === ref };
	} finally {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	}
}

/** {@link spawnOver}, with the refusal a spawn of the id throws (undefined when it may take the id). */
async function refusalOver(sessionFile: string, install: (lifecycle: AgentLifecycleApi) => void) {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const registry = AgentRegistry.global();
	try {
		install(AgentLifecycleManager.global());
		const ref = registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		return await spawnIdRefusal(registry, ref.id);
	} finally {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	}
}

/** The real cold-revival factory, reading through `storage`, with `modelRegistry` where a seance needs one. */
function reviverFactory(
	storage: FileSessionStorage,
	modelRegistry: ModelRegistry = { authStorage: {} } as ModelRegistry,
) {
	return createPersistedSubagentReviverFactory({
		session: {} as AgentSession,
		authStorage: {} as never,
		modelRegistry,
		settings: Settings.isolated(),
		enableLsp: false,
		storage,
	});
}

/** A transcript with a session header naming `cwd` and no contract: one no revive can bring back. */
async function bareTranscript(file: string, cwd: string): Promise<void> {
	const header = { type: "session", version: 3, id: OTHER_ID, timestamp: new Date().toISOString(), cwd };
	await Bun.write(file, `${JSON.stringify(header)}\n`);
}

// A spawn frees a parked id through `freeAgentIdForSpawn`, which reclaims the ref only on an answer that it cannot
// come back. A host that installs no process-wide factory (ACP, which hosts several top-level sessions) gives the
// lifecycle a factory of each of its sessions instead; each reads the same transcript.
describe("freeAgentIdForSpawn over a parked ref", () => {
	const cases = [
		{ name: "no factory is installed to read its contract", installed: "none", contract: true, frees: false },
		{ name: "a factory of one session can revive it", installed: "session", contract: true, frees: false },
		{ name: "the process-wide factory can revive it", installed: "global", contract: true, frees: false },
		{ name: "the process-wide factory reads no contract", installed: "global", contract: false, frees: true },
		{ name: "a factory of one session reads no contract", installed: "session", contract: false, frees: true },
		{ name: "no factory is installed to read its bare transcript", installed: "none", contract: false, frees: false },
	] as const;
	for (const { name, installed, contract, frees } of cases) {
		it(`${frees ? "frees" : "refuses"} the id, when ${name}`, async () => {
			// If this regresses, a spawn takes a parked subagent's id with no answer that it cannot come back: that
			// subagent, whose transcript still holds its contract, can no longer be reached or revived by its id.
			const cwd = makeTempDir("@pi-spawn-parked-");
			const file = path.join(cwd, "parked.jsonl");
			if (contract) await parkedTranscript(file, cwd);
			else await bareTranscript(file, cwd);
			const factory = reviverFactory(new FileSessionStorage());
			// The factory reads the transcript as set up: a reviver for the contract, none without one.
			expect(typeof (await factory({ id: "Parked", sessionFile: file } as AgentRef))).toBe(
				contract ? "function" : "undefined",
			);

			const outcome = await spawnOver(file, lifecycle => {
				if (installed === "global") lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);
				if (installed === "session") lifecycle.addSessionReviverFactory(factory, "a session\'s factory");
			});
			console.log(JSON.stringify({ installed, contract, ...outcome }));
			expect(outcome).toEqual({ spawnAllowed: frees, kept: !frees });
		}, 30_000);
	}

	it("refuses the id while any one factory can revive it, whichever session's it is", async () => {
		// A factory that answers none (a session whose store does not hold the transcript) does not outvote one that
		// reads the contract: the id is freed only when every factory answers none.
		const cwd = makeTempDir("@pi-spawn-parked-many-");
		const file = path.join(cwd, "parked.jsonl");
		await parkedTranscript(file, cwd);
		const bare = path.join(cwd, "bare.jsonl");
		await bareTranscript(bare, cwd);
		const reading = reviverFactory(new FileSessionStorage());
		const none: PersistedSubagentReviverFactory = async () => undefined;

		const outcomes = {
			processWideNone: await spawnOver(file, lifecycle => {
				lifecycle.setPersistedSubagentReviverFactory(none, () => 0);
				lifecycle.addSessionReviverFactory(reading, "a session\'s factory");
			}),
			firstSessionNone: await spawnOver(file, lifecycle => {
				lifecycle.addSessionReviverFactory(none, "a session\'s factory");
				lifecycle.addSessionReviverFactory(reading, "a session\'s factory");
			}),
			everyFactoryNone: await spawnOver(bare, lifecycle => {
				lifecycle.setPersistedSubagentReviverFactory(none, () => 0);
				lifecycle.addSessionReviverFactory(reading, "a session\'s factory");
			}),
		};
		expect(outcomes).toEqual({
			processWideNone: { spawnAllowed: false, kept: true },
			firstSessionNone: { spawnAllowed: false, kept: true },
			everyFactoryNone: { spawnAllowed: true, kept: false },
		});
	}, 30_000);

	it("refuses the id once the session's factory is removed and no other factory is left to answer", async () => {
		// A session that ends takes its factory away: nothing left can read the transcript, so nothing answers.
		const cwd = makeTempDir("@pi-spawn-removed-");
		const bare = path.join(cwd, "bare.jsonl");
		await bareTranscript(bare, cwd);
		const factory = reviverFactory(new FileSessionStorage());

		const outcomes = {
			whileOpen: await spawnOver(bare, lifecycle => {
				lifecycle.addSessionReviverFactory(factory, "a session\'s factory");
			}),
			afterRemoval: await spawnOver(bare, lifecycle => {
				lifecycle.addSessionReviverFactory(factory, "a session\'s factory")();
			}),
		};
		expect(outcomes).toEqual({
			whileOpen: { spawnAllowed: true, kept: false },
			afterRemoval: { spawnAllowed: false, kept: true },
		});
	}, 30_000);
});

// A parked seance whose saved model is not available right now: that is no answer about the seance, since the model
// can come back (a catalog refresh, a login). The revival says so with its own error, and the id stays held.
describe("freeAgentIdForSpawn over a parked seance", () => {
	for (const outage of [false, true]) {
		it(`refuses the id with its model ${outage ? "temporarily absent" : "available"}`, async () => {
			// If this regresses, a model that is briefly unavailable loses the parked seance its id, and the same
			// transcript yields a reviver as soon as the model is back.
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected built-in anthropic model to exist");
			const cwd = makeTempDir("@pi-spawn-seance-");
			const file = path.join(cwd, "parked-seance.jsonl");
			await parkedTranscript(file, cwd, `${model.provider}/${model.id}`);
			let available = !outage;
			let refreshes = 0;
			const modelRegistry = {
				authStorage: {},
				async awaitBackgroundRefresh() {
					refreshes++;
				},
				find: (provider: string, id: string) =>
					available && provider === model.provider && id === model.id ? model : undefined,
				hasConfiguredAuth: () => true,
			} as unknown as ModelRegistry;
			const factory = reviverFactory(new FileSessionStorage(), modelRegistry);

			const outcome = await spawnOver(file, lifecycle => {
				lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);
			});
			const refusal = await refusalOver(file, lifecycle => {
				lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);
			});
			const refused = await factory({ id: "Parked", sessionFile: file } as AgentRef).then(
				value => (typeof value === "function" ? "reviver" : String(value)),
				// The revival's own error: `SeanceModelUnavailableError`, which names the model and how to go on.
				(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
			);
			// The model comes back; the unchanged transcript gives a reviver.
			available = true;
			const back = typeof (await factory({ id: "Parked", sessionFile: file } as AgentRef));

			console.log(JSON.stringify({ outage, refreshes, refused, back, ...outcome }));
			expect(refreshes).toBeGreaterThan(0);
			const unavailable = `The model "${model.provider}/${model.id}" this seance was started with is not available now; revive it again once that model is configured.`;
			const keptBy = outage
				? `could not tell whether the parked agent that holds it can come back (${unavailable})`
				: "can revive the parked agent that holds it";
			expect({
				refused,
				back,
				...outcome,
				spawnRefusal: refusal?.message,
				cause: refusal?.cause instanceof Error ? refusal.cause.name : typeof refusal?.cause,
			}).toEqual({
				refused: outage ? `SeanceModelUnavailableError: ${unavailable}` : "reviver",
				back: "function",
				spawnAllowed: false,
				kept: true,
				spawnRefusal: `Agent "Parked" is already owned by another session generation: the process-wide reviver factory ${keptBy}; spawn under another id, since no user command frees the id of a parked agent.`,
				cause: outage ? "SeanceModelUnavailableError" : "string",
			});
		}, 30_000);
	}

	it("frees the id when the saved contract is not one a seance restores from", async () => {
		// The control: a contract no seance can restore from (it lacks `read`) is an answer, whatever the model.
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const cwd = makeTempDir("@pi-spawn-seance-invalid-");
		const file = path.join(cwd, "parked-seance.jsonl");
		await parkedTranscript(file, cwd, `${model.provider}/${model.id}`, ["grep"]);
		const modelRegistry = {
			authStorage: {},
			async awaitBackgroundRefresh() {},
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
			hasConfiguredAuth: () => true,
		} as unknown as ModelRegistry;
		const factory = reviverFactory(new FileSessionStorage(), modelRegistry);
		const answer = await factory({ id: "Parked", sessionFile: file } as AgentRef).then(
			value => typeof value,
			(error: unknown) => (error instanceof Error ? error.name : String(error)),
		);

		const outcome = await spawnOver(file, lifecycle => {
			lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);
		});
		expect({ answer, ...outcome }).toEqual({ answer: "undefined", spawnAllowed: true, kept: false });
	}, 30_000);
});
