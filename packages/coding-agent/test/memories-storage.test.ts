import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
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
	type Stage1Claim,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";

import { createAssistantMessage } from "./helpers/agent-session-setup";

const GLOBAL_KIND = "memory_consolidate_global";
const PROJECT_CWD = "/repo";
const GLOBAL_KEY = `global:${PROJECT_CWD}`;

const NOW = 1_800_000_000;
const thread = (id: string, updatedAt = NOW - 13 * 3600) => ({
	id,
	updatedAt,
	rolloutPath: `/tmp/${id}.jsonl`,
	cwd: PROJECT_CWD,
	sourceKind: "cli",
});
const watermark = { forceDirtyWhenNotAdvanced: true };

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

	const withDb = (run: (db: Database) => void) => {
		const db = openMemoryDb(dbPath);
		try {
			run(db);
		} finally {
			closeMemoryDb(db);
		}
	};
	const globalJob = <T>(db: Database, columns: string) =>
		db.prepare(`SELECT ${columns} FROM jobs WHERE kind = ? AND job_key = ?`).get(GLOBAL_KIND, GLOBAL_KEY) as T;
	const count = (db: Database, table: string) =>
		(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;

	test("claimStage1Jobs excludes explicitly blocked thread IDs", () =>
		withDb(db => {
			upsertThreads(db, [thread("active-thread"), thread("eligible-thread")]);
			const claims = claimStage1Jobs(db, {
				nowSec: NOW,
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
		}));

	// If this regresses, startup processes the wrong past sessions, runs more stage-1 jobs at once
	// than the concurrency cap allows, or two jobs share an ownership token.
	test("claimStage1Jobs claims newest eligible threads first, within the concurrency cap", () =>
		withDb(db => {
			const hoursAgo = (hours: number) => NOW - hours * 60 * 60;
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
			).run("summarized", hoursAgo(16), "raw", "summary", null, NOW);
			db.prepare(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark, lease_until) VALUES ('memory_stage1', 'leased', 'running', 3, 0, 0, ?)",
			).run(NOW + 600);
			const params = {
				nowSec: NOW,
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
		}));

	// If this regresses, a startup skips eligible threads after another connection takes its first candidates.
	test("claimStage1Jobs replaces candidates claimed by another connection before its transaction", () =>
		withDb(db => {
			upsertThreads(
				db,
				["t1", "t2", "t3", "t4"].map((id, index) => thread(id, NOW - 13 * 3600 - index)),
			);
			const params = {
				nowSec: NOW,
				threadScanLimit: 100,
				maxRolloutsPerStartup: 2,
				maxRolloutAgeDays: 30,
				minRolloutIdleHours: 12,
				leaseSeconds: 120,
				runningConcurrencyCap: 4,
				workerId: "test-worker",
			};
			const peer = openMemoryDb(dbPath);
			const transaction = db.transaction;
			let peerClaims: Stage1Claim[] = [];
			let interleaved = false;
			const begin = vi.spyOn(db, "transaction").mockImplementation(function (
				this: Database,
				...args: Parameters<typeof transaction>
			) {
				// The first candidates have been read, but this connection has not taken the write lock yet.
				if (!interleaved) {
					interleaved = true;
					peerClaims = claimStage1Jobs(peer, { ...params, workerId: "peer-worker" });
				}
				return transaction.apply(this, args);
			} as typeof transaction);
			try {
				const claims = claimStage1Jobs(db, params);
				const jobs = db
					.query<{ job_key: string; worker_id: string; ownership_token: string }, []>(
						"SELECT job_key, worker_id, ownership_token FROM jobs WHERE kind = 'memory_stage1' ORDER BY job_key",
					)
					.all();

				expect(peerClaims.map(claim => claim.threadId)).toEqual(["t1", "t2"]);
				expect(claims.map(claim => claim.threadId)).toEqual(["t3", "t4"]);
				expect(jobs).toEqual(
					[
						...peerClaims.map(claim => ({ ...claim, workerId: "peer-worker" })),
						...claims.map(claim => ({ ...claim, workerId: "test-worker" })),
					].map(claim => ({
						job_key: claim.threadId,
						worker_id: claim.workerId,
						ownership_token: claim.ownershipToken,
					})),
				);
			} finally {
				begin.mockRestore();
				closeMemoryDb(peer);
			}
		}));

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
		const run = Database.prototype.run;
		let otherOpened = false;
		vi.spyOn(Database.prototype, "run").mockImplementation(function (
			this: Database,
			...args: Parameters<typeof run>
		) {
			// Another process can migrate the store only while this one holds no write lock: after the
			// unlocked read that found the migration missing, before the write transaction that runs it.
			if (!otherOpened && args[0] === "BEGIN IMMEDIATE") {
				otherOpened = true;
				closeMemoryDb(openMemoryDb(dbPath));
			}
			return run.apply(this, args);
		} as typeof run);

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
				upsertThreads(db, [thread("new", 2)]);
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

	test("markGlobalPhase2FailedUnowned recovers lost ownership", () =>
		withDb(db => {
			const scope = { retryDelaySeconds: 120, nowSec: NOW, cwd: PROJECT_CWD };
			enqueueGlobalWatermark(db, 100, PROJECT_CWD, watermark);
			const claim = tryClaimGlobalPhase2Job(db, {
				workerId: "test-worker",
				leaseSeconds: 60,
				nowSec: NOW,
				cwd: PROJECT_CWD,
			});
			if (claim.kind !== "claimed") throw new Error(`Expected a claim, got ${claim.kind}`);
			db.prepare("UPDATE jobs SET ownership_token = NULL, lease_until = ? WHERE kind = ? AND job_key = ?").run(
				NOW - 1,
				GLOBAL_KIND,
				GLOBAL_KEY,
			);

			const token = claim.claim.ownershipToken;
			expect(markGlobalPhase2Failed(db, { ...scope, ownershipToken: token, reason: "strict-fail" })).toBe(false);
			expect(markGlobalPhase2FailedUnowned(db, { ...scope, reason: "fallback-fail" })).toBe(true);
			expect(globalJob(db, "status, last_error")).toEqual({ status: "error", last_error: "fallback-fail" });
		}));

	test("enqueueGlobalWatermark force-dirties when watermark does not advance", () =>
		withDb(db => {
			enqueueGlobalWatermark(db, 100, PROJECT_CWD, watermark);
			db.prepare(
				"UPDATE jobs SET status = 'done', input_watermark = 100, last_success_watermark = 100, retry_remaining = 0, retry_at = 999 WHERE kind = ? AND job_key = ?",
			).run(GLOBAL_KIND, GLOBAL_KEY);
			enqueueGlobalWatermark(db, 80, PROJECT_CWD, watermark);
			expect(globalJob(db, "input_watermark, last_success_watermark, retry_remaining, retry_at")).toEqual({
				input_watermark: 101,
				last_success_watermark: 100,
				retry_remaining: 3,
				retry_at: null,
			});
		}));

	test("startup memory scan reads cwd/id from the session header after a title slot", async () => {
		const agentDir = tempDir.join("agent");
		const sessionDir = path.join(agentDir, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		const currentSessionFile = path.join(sessionDir, "current-file.jsonl");
		const rolloutFile = path.join(sessionDir, "rollout-file.jsonl");
		const journal = (id: string, ...entries: object[]) =>
			[
				{ type: "title", v: 1, title: id, updatedAt: "2026-06-27T00:00:00.000Z" },
				{ type: "session", id, cwd: PROJECT_CWD },
				...entries,
			]
				.map(entry => JSON.stringify(entry))
				.join("\n") + "\n";
		await Bun.write(currentSessionFile, journal("current-thread"));
		await Bun.write(
			rolloutFile,
			journal("rollout-header-id", {
				type: "message",
				message: { role: "user", content: "remember this rollout" },
			}),
		);
		const model = { provider: "openai", id: "test-model", name: "test-model", contextWindow: 32_000 } as Model;
		const settings = Settings.isolated({
			"memories.enabled": true,
			"memories.minRolloutIdleHours": 0,
			"memories.maxRolloutsPerStartup": 16,
			"memories.threadScanLimit": 64,
			"memories.phase2HeartbeatSeconds": 1,
		});
		const settled = Promise.withResolvers<void>();
		const session = {
			sessionManager: {
				getSessionFile: () => currentSessionFile,
				getSessionDir: () => sessionDir,
				getSessionId: () => "current-thread",
				getCwd: () => PROJECT_CWD,
				// Memories read past sessions through the session's storage; these are files.
				getStorage: () => new FileSessionStorage(),
				readReducer: () => undefined,
				appendCustomEntry: () => "",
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
		const replies = [
			{ rollout_summary: "Rollout summary", rollout_slug: "slot-rollout", raw_memory: "Raw memory" },
			{ memory_md: "# Memory\n\nBody", memory_summary: "Summary", skills: [] },
		];
		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(async () => createAssistantMessage(JSON.stringify(replies.shift())));

		startMemoryStartupTask({ session, settings, modelRegistry, agentDir, taskDepth: 0 });

		await settled.promise;
		expect(completeSpy).toHaveBeenCalledTimes(2);
		const db = openMemoryDb(getAgentDbPath(agentDir));
		const rows = db.prepare("SELECT id, cwd FROM threads ORDER BY id").all() as Array<{ id: string; cwd: string }>;
		closeMemoryDb(db);
		expect(rows).toEqual([{ id: "rollout-header-id", cwd: PROJECT_CWD }]);
	});

	test("clearMemoryData removes thread/output/job state", () =>
		withDb(db => {
			upsertThreads(db, [thread("thread-a", 100)]);
			db.prepare(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
			).run("thread-a", 100, "raw", "summary", null, 100);
			enqueueGlobalWatermark(db, 100, PROJECT_CWD, watermark);
			db.prepare(
				"INSERT INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark) VALUES (?, ?, ?, ?, ?, ?)",
			).run("some_other_job", "x", "pending", 1, 0, 0);

			clearMemoryData(db, PROJECT_CWD);

			expect([count(db, "threads"), count(db, "stage1_outputs"), count(db, "jobs")]).toEqual([0, 0, 1]);
		}));
});
