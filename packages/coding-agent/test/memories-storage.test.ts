import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { startMemoryStartupTask } from "@oh-my-pi/pi-coding-agent/memories";
import {
	claimStage1Jobs,
	clearMemoryData,
	closeMemoryDb,
	enqueueGlobalWatermark,
	markGlobalPhase2Failed,
	markGlobalPhase2FailedUnowned,
	openMemoryDb,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";

const GLOBAL_KIND = "memory_consolidate_global";
const PROJECT_CWD = "/repo";
const GLOBAL_KEY = `global:${PROJECT_CWD}`;

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>(res => {
		resolve = res;
	});
	return { promise, resolve };
}

/** The tables openMemoryDb made before thread rows held file stamps, without the indexes it adds now. */
const RELEASED_SCHEMA = `
PRAGMA journal_mode=WAL;
CREATE TABLE threads (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, source_kind TEXT NOT NULL);
CREATE TABLE stage1_outputs (thread_id TEXT PRIMARY KEY, source_updated_at INTEGER NOT NULL, raw_memory TEXT NOT NULL, rollout_summary TEXT NOT NULL, rollout_slug TEXT, generated_at INTEGER NOT NULL);
CREATE TABLE jobs (kind TEXT NOT NULL, job_key TEXT NOT NULL, status TEXT NOT NULL, worker_id TEXT, ownership_token TEXT, started_at INTEGER, finished_at INTEGER, lease_until INTEGER, retry_at INTEGER, retry_remaining INTEGER NOT NULL, last_error TEXT, input_watermark INTEGER, last_success_watermark INTEGER, PRIMARY KEY (kind, job_key));
`;

/**
 * Holds the store's write lock from another thread for `ms` of real time, as another process's write would:
 * openMemoryDb blocks its own thread in SQLite's busy handler, which waits on the real clock, so no fake timer can
 * stand in and the release has to come from elsewhere.
 */
async function holdWriteLock(dbPath: string, ms: number): Promise<{ released: Promise<void> }> {
	const script = path.join(path.dirname(dbPath), "hold-write-lock.ts");
	await Bun.write(
		script,
		`import { Database } from "bun:sqlite";
const db = new Database(${JSON.stringify(dbPath)});
db.exec("BEGIN IMMEDIATE");
postMessage("locked");
setTimeout(() => {
	db.exec("ROLLBACK");
	db.close();
	postMessage("released");
}, ${ms});
`,
	);
	const worker = new Worker(script);
	const locked = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	worker.onmessage = event => (event.data === "locked" ? locked : released).resolve();
	await locked.promise;
	return { released: released.promise.then(() => worker.terminate()) };
}

function createMemoryTestModel(): Model {
	return {
		provider: "openai",
		id: "test-model",
		name: "test-model",
		contextWindow: 32_000,
	} as Model;
}

function assistantText(text: string): AssistantMessage {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	return message;
}
describe("memories/storage", () => {
	let tempDir: TempDir;
	let dbPath: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("@test-memories-storage-");
		dbPath = tempDir.join("state.db");
	});

	afterEach(async () => {
		await Bun.sleep(0);
		vi.restoreAllMocks();
		await tempDir.remove().catch(() => {});
	});

	test("claimStage1Jobs excludes explicitly blocked thread IDs", () => {
		const db = openMemoryDb(dbPath);
		const nowSec = 1_800_000_000;
		upsertThreads(db, [
			{
				id: "active-thread",
				updatedAt: nowSec - 13 * 60 * 60,
				rolloutPath: "/tmp/active.jsonl",
				cwd: "/repo",
				sourceKind: "cli",
			},
			{
				id: "eligible-thread",
				updatedAt: nowSec - 13 * 60 * 60,
				rolloutPath: "/tmp/eligible.jsonl",
				cwd: "/repo",
				sourceKind: "cli",
			},
		]);

		const claims = claimStage1Jobs(db, {
			nowSec,
			threadScanLimit: 100,
			maxRolloutsPerStartup: 10,
			maxRolloutAgeDays: 30,
			minRolloutIdleHours: 12,
			leaseSeconds: 120,
			runningConcurrencyCap: 8,
			workerId: "test-worker",
			excludeThreadIds: ["active-thread"],
		});

		expect(claims.map(claim => claim.threadId)).toEqual(["eligible-thread"]);
		closeMemoryDb(db);
	});

	// If this regresses, startup processes the wrong past sessions, runs more stage-1 jobs at once
	// than the concurrency cap allows, or two jobs share an ownership token.
	test("claimStage1Jobs claims newest eligible threads first, within the concurrency cap", () => {
		const db = openMemoryDb(dbPath);
		const nowSec = 1_800_000_000;
		const hoursAgo = (hours: number) => nowSec - hours * 60 * 60;
		const thread = (id: string, updatedAt: number) => ({
			id,
			updatedAt,
			rolloutPath: `/tmp/${id}.jsonl`,
			cwd: "/repo",
			sourceKind: "cli",
		});
		upsertThreads(db, [
			thread("oldest", hoursAgo(40)),
			thread("older", hoursAgo(30)),
			thread("old", hoursAgo(20)),
			thread("summarized", hoursAgo(16)),
			thread("leased", hoursAgo(15)),
			thread("expired", hoursAgo(24 * 40)),
		]);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("summarized", hoursAgo(16), "raw", "summary", null, nowSec);
		db.prepare(
			"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark, lease_until) VALUES ('memory_stage1', 'leased', 'running', 3, 0, 0, ?)",
		).run(nowSec + 600);
		const params = {
			nowSec,
			threadScanLimit: 100,
			maxRolloutsPerStartup: 10,
			maxRolloutAgeDays: 30,
			minRolloutIdleHours: 12,
			leaseSeconds: 120,
			runningConcurrencyCap: 3,
			workerId: "test-worker",
		};

		const first = claimStage1Jobs(db, params);
		const second = claimStage1Jobs(db, { ...params, runningConcurrencyCap: 10 });

		expect(first.map(claim => claim.threadId)).toEqual(["old", "older"]);
		expect(second.map(claim => claim.threadId)).toEqual(["oldest"]);
		expect(new Set([...first, ...second].map(claim => claim.ownershipToken)).size).toBe(3);
		closeMemoryDb(db);
	});

	// If this regresses, a claim with nothing to claim waits on another process's write past its busy
	// timeout and throws the busy error.
	test("claimStage1Jobs with nothing to claim returns at once while another process holds the write lock", async () => {
		const db = openMemoryDb(dbPath);
		const nowSec = 1_800_000_000;
		upsertThreads(db, [
			{
				id: "still-active",
				updatedAt: nowSec - 60,
				rolloutPath: "/tmp/active.jsonl",
				cwd: "/repo",
				sourceKind: "cli",
			},
		]);
		// The writer below holds the lock past this timeout, so a claim that waits for it fails.
		db.exec("PRAGMA busy_timeout = 200");
		const writer = await holdWriteLock(dbPath, 1_000);
		try {
			const claims = claimStage1Jobs(db, {
				nowSec,
				threadScanLimit: 100,
				maxRolloutsPerStartup: 10,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 12,
				leaseSeconds: 120,
				runningConcurrencyCap: 8,
				workerId: "test-worker",
			});
			expect(claims).toEqual([]);
		} finally {
			await writer.released;
			closeMemoryDb(db);
		}
	});

	// If this regresses, of two processes that open a store made before the file stamps at once,
	// the second fails with "duplicate column name" and its memory start aborts.
	test("openMemoryDb migrates an older store that another process migrates at the same time", () => {
		const older = new Database(dbPath);
		older.exec(
			"CREATE TABLE threads (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, source_kind TEXT NOT NULL)",
		);
		older.close();
		const query = Database.prototype.query;
		let otherOpened = false;
		vi.spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
			const statement = query.call(this, sql);
			// Another process can migrate the store only while this one holds no lock: right after an
			// unlocked read of the columns, before the writes that read decides.
			if (!otherOpened && !this.inTransaction && /PRAGMA table_info\(threads\)/.test(sql)) {
				const all = statement.all.bind(statement);
				statement.all = ((...params: Parameters<typeof all>) => {
					const rows = all(...params);
					otherOpened = true;
					closeMemoryDb(openMemoryDb(dbPath));
					return rows;
				}) as typeof statement.all;
			}
			return statement;
		} as typeof query);

		const db = openMemoryDb(dbPath);
		const interleaved = otherOpened;
		const columns = (db.query("PRAGMA table_info(threads)").all() as Array<{ name: string }>).map(
			column => column.name,
		);
		closeMemoryDb(db);

		expect(interleaved).toBe(true);
		expect(columns).toEqual(expect.arrayContaining(["rollout_mtime_ms", "rollout_size"]));
	});

	// If this regresses, every memory start waits on another process's write to the store, up to the
	// busy timeout, and fails with "database is locked" past it, though the store needs no migration.
	test("openMemoryDb opens a migrated store while another connection holds the write lock", () => {
		closeMemoryDb(openMemoryDb(dbPath));
		const writer = new Database(dbPath);
		writer.exec("BEGIN IMMEDIATE");
		try {
			closeMemoryDb(openMemoryDb(dbPath));
		} finally {
			writer.exec("ROLLBACK");
			writer.close();
		}
	});

	// If this regresses, a write of another process that the release before waited out, 2 s within its
	// 5 s busy timeout, makes the first open after the upgrade skip memory startup and phase one drop its writes.
	test.each([
		["a store the release before wrote, which needs the migration", true],
		["a migrated store", false],
	] as const)(
		"openMemoryDb and a write wait out another process's 2 s write on %s",
		async (_label, older) => {
			if (older) {
				const released = new Database(dbPath);
				released.exec(RELEASED_SCHEMA);
				released.run("INSERT INTO threads VALUES ('kept', 1, '/kept.jsonl', '/repo', 'cli')");
				released.close();
			} else {
				closeMemoryDb(openMemoryDb(dbPath));
			}
			const holder = await holdWriteLock(dbPath, 2_000);
			try {
				const db = openMemoryDb(dbPath);
				upsertThreads(db, [
					{ id: "new", updatedAt: 2, rolloutPath: "/new.jsonl", cwd: "/repo", sourceKind: "cli" },
				]);
				const ids = (db.query("SELECT id FROM threads ORDER BY id").all() as Array<{ id: string }>).map(
					row => row.id,
				);
				closeMemoryDb(db);
				expect(ids).toEqual(older ? ["kept", "new"] : ["new"]);
			} finally {
				await holder.released;
			}
		},
		15_000,
	);

	test("markGlobalPhase2FailedUnowned recovers lost ownership", () => {
		const db = openMemoryDb(dbPath);
		const nowSec = 1_800_000_000;
		enqueueGlobalWatermark(db, 100, PROJECT_CWD, { forceDirtyWhenNotAdvanced: true });

		const claim = tryClaimGlobalPhase2Job(db, {
			workerId: "test-worker",
			leaseSeconds: 60,
			nowSec,
			cwd: PROJECT_CWD,
		});
		expect(claim.kind).toBe("claimed");
		if (claim.kind !== "claimed") {
			closeMemoryDb(db);
			return;
		}

		db.prepare("UPDATE jobs SET ownership_token = NULL, lease_until = ? WHERE kind = ? AND job_key = ?").run(
			nowSec - 1,
			GLOBAL_KIND,
			GLOBAL_KEY,
		);

		const strict = markGlobalPhase2Failed(db, {
			ownershipToken: claim.claim.ownershipToken,
			retryDelaySeconds: 120,
			reason: "strict-fail",
			nowSec,
			cwd: PROJECT_CWD,
		});
		expect(strict).toBe(false);

		const fallback = markGlobalPhase2FailedUnowned(db, {
			retryDelaySeconds: 120,
			reason: "fallback-fail",
			nowSec,
			cwd: PROJECT_CWD,
		});
		expect(fallback).toBe(true);

		const row = db
			.prepare("SELECT status, last_error FROM jobs WHERE kind = ? AND job_key = ?")
			.get(GLOBAL_KIND, GLOBAL_KEY) as { status: string; last_error: string };
		expect(row.status).toBe("error");
		expect(row.last_error).toBe("fallback-fail");
		closeMemoryDb(db);
	});

	test("enqueueGlobalWatermark force-dirties when watermark does not advance", () => {
		const db = openMemoryDb(dbPath);
		enqueueGlobalWatermark(db, 100, PROJECT_CWD, { forceDirtyWhenNotAdvanced: true });
		db.prepare(
			"UPDATE jobs SET status = 'done', input_watermark = 100, last_success_watermark = 100, retry_remaining = 0, retry_at = 999 WHERE kind = ? AND job_key = ?",
		).run(GLOBAL_KIND, GLOBAL_KEY);

		enqueueGlobalWatermark(db, 80, PROJECT_CWD, { forceDirtyWhenNotAdvanced: true });
		const row = db
			.prepare(
				"SELECT input_watermark, last_success_watermark, retry_remaining, retry_at FROM jobs WHERE kind = ? AND job_key = ?",
			)
			.get(GLOBAL_KIND, GLOBAL_KEY) as {
			input_watermark: number;
			last_success_watermark: number;
			retry_remaining: number;
			retry_at: number | null;
		};
		expect(row.input_watermark).toBe(row.last_success_watermark + 1);
		expect(row.retry_remaining).toBe(3);
		expect(row.retry_at).toBeNull();
		closeMemoryDb(db);
	});

	test("startup memory scan reads cwd/id from the session header after a title slot", async () => {
		const agentDir = tempDir.join("agent");
		const sessionDir = path.join(agentDir, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		const currentSessionFile = path.join(sessionDir, "current-file.jsonl");
		const rolloutFile = path.join(sessionDir, "rollout-file.jsonl");
		await Bun.write(
			currentSessionFile,
			[
				JSON.stringify({ type: "title", v: 1, title: "Current", updatedAt: "2026-06-27T00:00:00.000Z" }),
				JSON.stringify({ type: "session", id: "current-thread", cwd: PROJECT_CWD }),
				"",
			].join("\n"),
		);
		await Bun.write(
			rolloutFile,
			[
				JSON.stringify({ type: "title", v: 1, title: "Rollout", updatedAt: "2026-06-27T00:00:00.000Z" }),
				JSON.stringify({ type: "session", id: "rollout-header-id", cwd: PROJECT_CWD }),
				JSON.stringify({ type: "message", message: { role: "user", content: "remember this rollout" } }),
				"",
			].join("\n"),
		);

		const model = createMemoryTestModel();
		const settings = Settings.isolated({
			"memories.enabled": true,
			"memories.minRolloutIdleHours": 0,
			"memories.maxRolloutsPerStartup": 16,
			"memories.threadScanLimit": 64,
			"memories.phase2HeartbeatSeconds": 1,
		});
		const settled = deferred();
		const session = {
			sessionManager: {
				getSessionFile: () => currentSessionFile,
				getSessionDir: () => sessionDir,
				getSessionId: () => "current-thread",
				getCwd: () => PROJECT_CWD,
				// Memories read past sessions through the session's storage; these are files.
				getStorage: () => new FileSessionStorage(),
			},
			settings,
			model,
			refreshBaseSystemPrompt: async () => settled.resolve(),
		} as unknown as Parameters<typeof startMemoryStartupTask>[0]["session"];
		const modelRegistry = {
			find: () => model,
			getAll: () => [model],
			getApiKey: async () => "test-api-key",
			resolver: () => async () => "test-api-key",
		} as unknown as Parameters<typeof startMemoryStartupTask>[0]["modelRegistry"];
		let completionCount = 0;
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			completionCount += 1;
			return assistantText(
				completionCount === 1
					? JSON.stringify({
							rollout_summary: "Rollout summary",
							rollout_slug: "slot-rollout",
							raw_memory: "Raw memory",
						})
					: JSON.stringify({ memory_md: "# Memory\n\nBody", memory_summary: "Summary", skills: [] }),
			);
		});

		startMemoryStartupTask({ session, settings, modelRegistry, agentDir, taskDepth: 0 });

		await settled.promise;
		expect(completeSpy).toHaveBeenCalledTimes(2);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		const rows = db.prepare("SELECT id, cwd FROM threads ORDER BY id").all() as Array<{ id: string; cwd: string }>;
		closeMemoryDb(db);
		expect(rows).toEqual([{ id: "rollout-header-id", cwd: PROJECT_CWD }]);
	});

	test("clearMemoryData removes thread/output/job state", () => {
		const db = openMemoryDb(dbPath);
		upsertThreads(db, [
			{
				id: "thread-a",
				updatedAt: 100,
				rolloutPath: "/tmp/thread-a.jsonl",
				cwd: "/repo",
				sourceKind: "cli",
			},
		]);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-a", 100, "raw", "summary", null, 100);
		enqueueGlobalWatermark(db, 100, PROJECT_CWD, { forceDirtyWhenNotAdvanced: true });
		db.prepare(
			"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES (?, ?, ?, ?, ?, ?)",
		).run("some_other_job", "x", "pending", 1, 0, 0);

		clearMemoryData(db, PROJECT_CWD);

		const threadCount = db.prepare("SELECT COUNT(*) AS count FROM threads").get() as { count: number };
		const outputCount = db.prepare("SELECT COUNT(*) AS count FROM stage1_outputs").get() as { count: number };
		const jobCount = db.prepare("SELECT COUNT(*) AS count FROM jobs").get() as { count: number };
		expect(threadCount.count).toBe(0);
		expect(outputCount.count).toBe(0);
		expect(jobCount.count).toBe(1);
		closeMemoryDb(db);
	});
});
