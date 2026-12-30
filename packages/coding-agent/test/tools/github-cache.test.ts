/**
 * Cache-layer tests for `github-cache` (storage + TTL semantics) and for the
 * `getOrFetchIssue` / `getOrFetchPr` wrappers wired into `gh.ts`.
 *
 * Each test isolates `OMP_GITHUB_CACHE_DB` to a temp file and clears
 * `github.json` / `github.text` mocks between cases.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getOrFetchIssue, getOrFetchPr, getOrFetchPrDiff } from "@oh-my-pi/pi-coding-agent/tools/gh";
import { Database } from "bun:sqlite";
import {
	type FreshResult,
	getCached,
	getCachedGeneration,
	getOrFetchView,
	getRetainedGeneration,
	invalidateAllForRepo,
	openDb,
	putCached,
	resetForTests as resetCacheForTests,
	resolveGitlabCacheAuthKey,
	retainCachedGeneration,
} from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { ToolAbortError, throwIfAborted } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { removeWithRetries, untilAborted } from "@oh-my-pi/pi-utils";

const TEST_REPO = "owner/example";
const TEST_AUTH_KEY = "test-auth";

let tempDir: string;
let originalEnv: string | undefined;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-cache-"));
	originalEnv = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	resetCacheForTests();
});

afterEach(async () => {
	resetCacheForTests();
	if (originalEnv === undefined) {
		delete process.env.OMP_GITHUB_CACHE_DB;
	} else {
		process.env.OMP_GITHUB_CACHE_DB = originalEnv;
	}
	vi.restoreAllMocks();
	await removeWithRetries(tempDir);
});

function issuePayload(number: number, body: string) {
	return {
		number,
		title: `Issue #${number}`,
		state: "OPEN",
		stateReason: null,
		author: { login: "octocat" },
		body,
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/${TEST_REPO}/issues/${number}`,
		labels: [],
		comments: [],
	};
}

function prPayload(number: number, body: string) {
	return {
		number,
		title: `PR #${number}`,
		state: "OPEN",
		isDraft: false,
		baseRefName: "main",
		headRefName: "feature/x",
		author: { login: "octocat" },
		body,
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/${TEST_REPO}/pull/${number}`,
		labels: [],
		files: [],
		reviews: [],
		comments: [],
	};
}

describe("github-cache db layer", () => {
	it("INSERT OR REPLACE overwrites the row instead of creating duplicates", () => {
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 7,
			includeComments: true,
			payload: issuePayload(7, "first"),
			rendered: "rendered-v1",
			sourceUrl: `https://github.com/${TEST_REPO}/issues/7`,
			fetchedAt: 1000,
		});
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 7,
			includeComments: true,
			payload: issuePayload(7, "second"),
			rendered: "rendered-v2",
			sourceUrl: `https://github.com/${TEST_REPO}/issues/7`,
			fetchedAt: 2000,
		});
		const got = getCached(TEST_REPO, "issue", 7, true);
		expect(got).not.toBeNull();
		expect(got?.rendered).toBe("rendered-v2");
		expect(got?.fetchedAt).toBe(2000);

		const db = openDb();
		const rows = db?.prepare("SELECT COUNT(*) AS c FROM github_view_cache").all() as Array<{ c: number }>;
		expect(rows[0].c).toBe(1);
	});

	it("keys rows by GitHub auth identity", () => {
		putCached({
			authKey: "identity-a",
			repo: TEST_REPO,
			kind: "issue",
			number: 12,
			includeComments: true,
			payload: issuePayload(12, "a"),
			rendered: "from-a",
			fetchedAt: 1000,
		});
		putCached({
			authKey: "identity-b",
			repo: TEST_REPO,
			kind: "issue",
			number: 12,
			includeComments: true,
			payload: issuePayload(12, "b"),
			rendered: "from-b",
			fetchedAt: 1000,
		});

		expect(getCached(TEST_REPO, "issue", 12, true, "identity-a")?.rendered).toBe("from-a");
		expect(getCached(TEST_REPO, "issue", 12, true, "identity-b")?.rendered).toBe("from-b");
	});

	// Windows has no POSIX directory mode bits to preserve (stat reports 0o666 regardless).
	it.skipIf(process.platform === "win32")("does not chmod an existing cache parent directory", async () => {
		const parent = path.join(tempDir, "caller-owned-parent");
		await fs.mkdir(parent, { recursive: true, mode: 0o755 });
		await fs.chmod(parent, 0o755);
		process.env.OMP_GITHUB_CACHE_DB = path.join(parent, "github-cache.db");
		resetCacheForTests();

		const db = openDb();

		expect(db).not.toBeNull();
		const stat = await fs.stat(parent);
		expect(stat.mode & 0o777).toBe(0o755);
	});

	it("migrates a v3 cache whose kind CHECK predates mr-diff rows", () => {
		const legacy = new Database(process.env.OMP_GITHUB_CACHE_DB!);
		legacy.run(`
			CREATE TABLE github_view_cache (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
				number INTEGER NOT NULL, include_comments INTEGER NOT NULL, fetched_at INTEGER NOT NULL,
				payload TEXT NOT NULL, rendered TEXT NOT NULL, source_url TEXT,
				PRIMARY KEY (auth_key, repo, kind, number, include_comments)
			);
			PRAGMA user_version = 3;
		`);
		legacy.close();
		resetCacheForTests();

		putCached({
			repo: "gitlab.com/g/p",
			kind: "mr-diff",
			number: 1,
			includeComments: false,
			payload: { unified: "", files: [] },
			rendered: "mr-diff-body",
			fetchedAt: 1000,
		});

		expect(getCached("gitlab.com/g/p", "mr-diff", 1, false)?.rendered).toBe("mr-diff-body");
	});

	it("keeps the schema version a newer omp wrote, so that omp does not drop the shared rows", () => {
		// A newer omp on the same host shares this file and drops its live table
		// whenever it reads a version below its own.
		const newer = new Database(process.env.OMP_GITHUB_CACHE_DB!);
		newer.run(`
			CREATE TABLE github_view_cache (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff','mr','mr-diff','gl-issue')),
				number INTEGER NOT NULL, include_comments INTEGER NOT NULL, fetched_at INTEGER NOT NULL,
				payload TEXT NOT NULL, rendered TEXT NOT NULL, source_url TEXT, revision TEXT,
				PRIMARY KEY (auth_key, repo, kind, number, include_comments)
			);
			PRAGMA user_version = 6;
		`);
		newer.close();
		resetCacheForTests();

		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 7,
			includeComments: false,
			payload: { unified: "", files: [] },
			rendered: "diff-body",
		});
		resetCacheForTests();

		const raw = new Database(process.env.OMP_GITHUB_CACHE_DB!);
		try {
			expect(raw.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(6);
		} finally {
			raw.close();
		}
		expect(getCached(TEST_REPO, "pr-diff", 7, false, TEST_AUTH_KEY)?.rendered).toBe("diff-body");
	});

	it("does not lower a schema version another process writes while this one opens the cache", () => {
		const dbPath = process.env.OMP_GITHUB_CACHE_DB!;
		const query = Database.prototype.query;
		let attempted = false;
		let written = 0;
		// Another process writes version 7 right after this one reads the version, before this one writes its own.
		vi.spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
			const statement = query.call(this, sql);
			if (attempted || sql !== "PRAGMA user_version") return statement;
			attempted = true;
			const get = statement.get.bind(statement);
			return Object.assign(Object.create(statement), {
				get: () => {
					const row = get();
					const other = new Database(dbPath);
					try {
						other.run("PRAGMA busy_timeout = 0");
						other.run("PRAGMA user_version = 7");
						written = 7;
					} catch {
						// Refused while the opener holds the write lock; a real process waits for its commit.
					} finally {
						other.close();
					}
					return row;
				},
			});
		} as typeof query);

		expect(openDb()).not.toBeNull();
		expect(attempted).toBe(true);
		const raw = new Database(dbPath, { readonly: true });
		try {
			const version = raw.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
			expect(version).toBeGreaterThanOrEqual(Math.max(written, 4));
		} finally {
			raw.close();
		}
	});

	it("preserves rows across openDb() and honors the configured hard TTL via per-lookup sweep", async () => {
		const DAY_MS = 86_400_000;
		const fourteenDaysAgo = Date.now() - 14 * DAY_MS;
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "issue",
			number: 314,
			includeComments: true,
			payload: issuePayload(314, "old-body"),
			rendered: "fourteen-days-old",
			fetchedAt: fourteenDaysAgo,
		});

		// Reopen the DB. Pre-fix, openDb() called evictExpired() with the 7-day
		// default and would nuke this row. Post-fix, the row must survive.
		resetCacheForTests();
		const reopened = openDb();
		expect(reopened).not.toBeNull();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.rendered).toBe("fourteen-days-old");

		// Configured retention of 30 days: row is well within hard TTL. Use a
		// soft TTL >= 14d so the lookup returns "fresh" and does NOT schedule a
		// background refresh that would clobber `fetched_at`.
		const generousSettings = Settings.isolated({
			"github.cache.softTtlSec": 30 * 86_400,
			"github.cache.hardTtlSec": 30 * 86_400,
		});
		const noopFetch = vi.fn(async () => ({
			rendered: "should-not-run",
			sourceUrl: undefined,
			payload: issuePayload(314, "should-not-run"),
		}));
		const lenient = await getOrFetchView({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "issue",
			number: 314,
			includeComments: true,
			fetchFresh: noopFetch,
			settings: generousSettings,
		});
		expect(lenient.status).toBe("fresh");
		expect(noopFetch).not.toHaveBeenCalled();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.fetchedAt).toBe(fourteenDaysAgo);

		// Reset so the throttled `sweepIfDue` is allowed to run again under
		// the stricter configuration.
		resetCacheForTests();
		const strictSettings = Settings.isolated({
			"github.cache.softTtlSec": 86_400,
			"github.cache.hardTtlSec": 86_400,
		});
		const refreshFetch = vi.fn(async () => ({
			rendered: "refreshed-content",
			sourceUrl: undefined,
			payload: issuePayload(314, "refreshed"),
		}));
		const strict = await getOrFetchView({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "issue",
			number: 314,
			includeComments: true,
			fetchFresh: refreshFetch,
			settings: strictSettings,
		});
		expect(strict.status).toBe("miss");
		expect(refreshFetch).toHaveBeenCalledTimes(1);
		const after = getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY);
		// The 14-day-old row is gone; only the fresh write from this call
		// remains.
		expect(after?.rendered).toBe("refreshed-content");
		expect(after?.fetchedAt).not.toBe(fourteenDaysAgo);
	});
});

describe("resolveGitlabCacheAuthKey", () => {
	const ENV_KEYS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN", "GLAB_CONFIG_DIR"] as const;
	const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

	beforeEach(() => {
		for (const key of ENV_KEYS) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
		// Empty config dir: no glab config.yml credential material.
		process.env.GLAB_CONFIG_DIR = tempDir;
	});

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	it("separates GitLab tokens and bypasses caching without credentials", () => {
		expect(resolveGitlabCacheAuthKey("gitlab.com")).toBeUndefined();

		process.env.GITLAB_TOKEN = "token-a";
		const keyA = resolveGitlabCacheAuthKey("gitlab.com");
		process.env.GITLAB_TOKEN = "token-b";
		const keyB = resolveGitlabCacheAuthKey("gitlab.com");

		expect(keyA).toBeDefined();
		expect(keyB).toBeDefined();
		expect(keyA).not.toBe(keyB);
	});
});

describe("getOrFetchView (TTL semantics)", () => {
	it("returns cached row directly within the soft TTL window", async () => {
		const fetchFresh = vi.fn(async () => ({
			rendered: "fresh",
			sourceUrl: undefined,
			payload: { number: 42 },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 42,
			includeComments: true,
			payload: { number: 42 },
			rendered: "cached",
			fetchedAt: Date.now() - 60_000, // 1 minute ago
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 42,
			includeComments: true,
			fetchFresh,
		});
		expect(result.status).toBe("fresh");
		expect(result.rendered).toBe("cached");
		expect(fetchFresh).not.toHaveBeenCalled();
	});

	it("refreshes issue rows synchronously past soft TTL", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 86400,
		});
		const fetchFresh = vi.fn(async () => ({
			rendered: "refreshed",
			sourceUrl: undefined,
			payload: { number: 50, refreshed: true },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 50,
			includeComments: true,
			payload: { number: 50, refreshed: false },
			rendered: "old",
			fetchedAt: Date.now() - 5 * 60_000, // 5 minutes ago — past soft, before hard
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 50,
			includeComments: true,
			fetchFresh,
			settings,
		});
		expect(result.status).toBe("refreshed");
		expect(result.rendered).toBe("refreshed");
		expect(fetchFresh).toHaveBeenCalledTimes(1);

		const updated = getCached<{ refreshed: boolean }>(TEST_REPO, "issue", 50, true);
		expect(updated?.rendered).toBe("refreshed");
		expect(updated?.payload.refreshed).toBe(true);
	});

	it("falls back to stale issue rows when a soft-expired synchronous refresh fails", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 86400,
		});
		const fetchFresh = vi.fn(
			async (): Promise<{
				rendered: string;
				sourceUrl: undefined;
				payload: { number: number; refreshed: boolean };
			}> => {
				throw new Error("offline");
			},
		);
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 51,
			includeComments: true,
			payload: { number: 51, refreshed: false },
			rendered: "old",
			fetchedAt: Date.now() - 5 * 60_000,
		});

		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 51,
			includeComments: true,
			fetchFresh,
			settings,
		});

		expect(result.status).toBe("stale");
		expect(result.rendered).toBe("old");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});
	it("propagates aborts during a soft-expired synchronous refresh", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 86400,
		});
		const controller = new AbortController();
		controller.abort();
		const fetchFresh = vi.fn(async () => {
			throwIfAborted(controller.signal);
			return {
				rendered: "never",
				sourceUrl: undefined,
				payload: { number: 53 },
			};
		});
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 53,
			includeComments: true,
			payload: { number: 53 },
			rendered: "stale-after-abort",
			fetchedAt: Date.now() - 5 * 60_000,
		});

		await expect(
			getOrFetchView({
				repo: TEST_REPO,
				kind: "issue",
				number: 53,
				includeComments: true,
				fetchFresh,
				settings,
			}),
		).rejects.toThrow(ToolAbortError);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("keeps PR diff rows stale-first past soft TTL", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 86400,
		});
		const fetchFresh = vi.fn(async () => ({
			rendered: "refreshed-diff",
			sourceUrl: undefined,
			payload: { files: [], refreshed: true },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 52,
			includeComments: false,
			payload: { files: [], refreshed: false },
			rendered: "old-diff",
			fetchedAt: Date.now() - 5 * 60_000,
		});

		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 52,
			includeComments: false,
			fetchFresh,
			settings,
		});

		expect(result.status).toBe("stale");
		expect(result.rendered).toBe("old-diff");

		for (let i = 0; i < 100; i++) {
			const refreshed = getCached<{ refreshed: boolean }>(TEST_REPO, "pr-diff", 52, false);
			if (refreshed?.payload.refreshed) break;
			await Bun.sleep(0);
		}

		expect(fetchFresh).toHaveBeenCalledTimes(1);
		const updated = getCached<{ refreshed: boolean }>(TEST_REPO, "pr-diff", 52, false);
		expect(updated?.rendered).toBe("refreshed-diff");
		expect(updated?.payload.refreshed).toBe(true);
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 52, false, result.fetchedAt)).toBeNull();
	});

	it("does not retain a generation when a pr-diff row is written or served stale", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 86400,
		});
		const firstAt = Date.now() - 5 * 60_000;
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 88,
			includeComments: false,
			payload: { files: [] },
			rendered: "same-diff",
			fetchedAt: firstAt,
		});
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 88,
			includeComments: false,
			payload: { files: [] },
			rendered: "same-diff",
			fetchedAt: firstAt + 1_000,
		});

		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 88,
			includeComments: false,
			fetchFresh: async () => ({
				rendered: "should-not-run",
				sourceUrl: undefined,
				payload: { files: [] },
			}),
			settings,
		});

		expect(result.status).toBe("stale");
		expect(result.rendered).toBe("same-diff");
		const generations = openDb()?.query("SELECT COUNT(*) AS c FROM github_view_cache_generation").get() as
			| { c: number }
			| undefined;
		expect(generations?.c).toBe(0);
	});

	it("keeps a published generation when a different diff reuses its timestamp", () => {
		const fetchedAt = Date.now();
		const retain = (rendered: string) =>
			retainCachedGeneration({
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 91,
				includeComments: false,
				payload: { files: [] },
				rendered,
				fetchedAt,
			});

		expect(retain("first-diff")).toBe(fetchedAt);
		expect(retain("second-diff")).toBe(fetchedAt + 1);
		expect(retain("first-diff")).toBe(fetchedAt);
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 91, false, fetchedAt)?.rendered).toBe("first-diff");
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 91, false, fetchedAt + 1)?.rendered).toBe("second-diff");
	});

	it("counts pinned retention from when the generation was retained, not fetched", () => {
		const settings = Settings.isolated({ "github.cache.hardTtlSec": 3600 });
		const now = Date.now();
		// A stale live row /review pins near the end of its hard TTL.
		const fetchedAt = now - 3500_000;
		expect(
			retainCachedGeneration({
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 92,
				includeComments: false,
				payload: { files: [] },
				rendered: "pinned-diff",
				fetchedAt,
			}),
		).toBe(fetchedAt);

		vi.spyOn(Date, "now").mockReturnValue(now + 600_000);
		expect(getRetainedGeneration(TEST_REPO, "pr-diff", 92, false, fetchedAt, undefined, settings)?.rendered).toBe(
			"pinned-diff",
		);

		vi.spyOn(Date, "now").mockReturnValue(now + 3700_000);
		expect(getRetainedGeneration(TEST_REPO, "pr-diff", 92, false, fetchedAt, undefined, settings)).toBeNull();
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 92, false, fetchedAt)).toBeNull();
	});

	it("does not let a refresh started before an invalidation overwrite the post-invalidation row", async () => {
		const oldRefresh = Promise.withResolvers<{
			rendered: string;
			sourceUrl: undefined;
			payload: { head: string };
		}>();
		const started = Promise.withResolvers<void>();
		putCached({
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 54,
			includeComments: false,
			rendered: "head A",
			payload: { head: "A" },
			fetchedAt: Date.now() - 300_000,
		});
		const options = {
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 54,
			includeComments: false,
			settings: Settings.isolated({ "github.cache.softTtlSec": 60 }),
			fetchFresh: () => {
				started.resolve();
				return oldRefresh.promise;
			},
		};
		expect((await getOrFetchView(options)).status).toBe("stale");
		await started.promise;
		invalidateAllForRepo(TEST_REPO);
		const next = await getOrFetchView({
			...options,
			fetchFresh: async () => ({ rendered: "head B", sourceUrl: undefined, payload: { head: "B" } }),
		});
		expect(next.rendered).toBe("head B");
		oldRefresh.resolve({ rendered: "head A", sourceUrl: undefined, payload: { head: "A" } });
		// Drain the queued refresh's store and finally callbacks, not an OS clock.
		await oldRefresh.promise;
		await Promise.resolve();
		await Promise.resolve();
		expect(getCached(TEST_REPO, "pr-diff", 54, false)?.rendered).toBe("head B");
	});

	it("treats past-hard-TTL rows as cache misses (fetcher runs)", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 120,
		});
		const fetchFresh = vi.fn(async () => ({
			rendered: "fresh-content",
			sourceUrl: undefined,
			payload: { number: 99 },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 99,
			includeComments: true,
			payload: { number: 99 },
			rendered: "ancient",
			fetchedAt: Date.now() - 1_000_000, // way past hard TTL
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 99,
			includeComments: true,
			fetchFresh,
			settings,
		});
		expect(result.status).toBe("miss");
		expect(result.rendered).toBe("fresh-content");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("does not return soft-fresh rows past a shorter hard TTL", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 300,
			"github.cache.hardTtlSec": 10,
		});
		const fetchFresh = vi.fn(async () => ({
			rendered: "fresh-after-hard-expiry",
			sourceUrl: undefined,
			payload: { number: 88 },
		}));
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 88,
			includeComments: true,
			payload: { number: 88 },
			rendered: "hard-expired",
			fetchedAt: Date.now() - 20_000,
		});

		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 88,
			includeComments: true,
			fetchFresh,
			settings,
		});

		expect(result.status).toBe("miss");
		expect(result.rendered).toBe("fresh-after-hard-expiry");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("bypasses the cache entirely when github.cache.enabled = false", async () => {
		const settings = Settings.isolated({ "github.cache.enabled": false });
		const fetchFresh = vi.fn(async () => ({
			rendered: "always-fresh",
			sourceUrl: undefined,
			payload: { number: 11 },
		}));
		// Pre-populate the cache; with the kill switch the wrapper must ignore it.
		putCached({
			repo: TEST_REPO,
			kind: "issue",
			number: 11,
			includeComments: true,
			payload: { number: 11 },
			rendered: "cached-but-ignored",
			fetchedAt: Date.now(),
		});
		const result = await getOrFetchView({
			repo: TEST_REPO,
			kind: "issue",
			number: 11,
			includeComments: true,
			fetchFresh,
			settings,
		});
		expect(result.status).toBe("disabled");
		expect(result.rendered).toBe("always-fresh");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});
});

/**
 * A `fetchFresh` for concurrent lookups: it counts its calls and answers only
 * once the test opens its gate. Like the real fetchers, it rejects with
 * `ToolAbortError` when a signal it was given aborts first.
 *
 * Tests open the gate after `Bun.sleep(5)`. Each call joins the shared lookup
 * before its first `await` (its cache read is synchronous), so every call has
 * joined before that timer fires.
 */
function gatedFetch<T>(answer: (call: number) => FreshResult<T>) {
	const gate = Promise.withResolvers<void>();
	let calls = 0;
	const fetchFresh = vi.fn(async (signal?: AbortSignal): Promise<FreshResult<T>> => {
		const call = ++calls;
		try {
			await untilAborted(signal, gate.promise);
		} catch (err) {
			throwIfAborted(signal);
			throw err;
		}
		return answer(call);
	});
	return { fetchFresh, open: () => gate.resolve() };
}

function diffResult(rendered: string) {
	return { rendered, sourceUrl: undefined, payload: { unified: "", files: [] } };
}

describe("getOrFetchView (concurrent lookups)", () => {
	it("runs one fetch for 50 concurrent misses of one row", async () => {
		const { fetchFresh, open } = gatedFetch(() => diffResult("shared diff"));
		const calls = Array.from({ length: 50 }, () =>
			getOrFetchView({
				authKey: TEST_AUTH_KEY,
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 61,
				includeComments: false,
				fetchFresh,
			}),
		);
		await Bun.sleep(5);
		open();
		const results = await Promise.all(calls);

		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(results.map(result => result.rendered)).toEqual(Array.from({ length: 50 }, () => "shared diff"));
	});

	it("an aborted call ends alone while the shared fetch goes on", async () => {
		const { fetchFresh, open } = gatedFetch(() => diffResult("shared diff"));
		const controllers = Array.from({ length: 50 }, () => new AbortController());
		const calls = Array.from({ length: 50 }, (_, i) =>
			getOrFetchView({
				authKey: TEST_AUTH_KEY,
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 62,
				includeComments: false,
				signal: controllers[i]!.signal,
				fetchFresh,
			}),
		);
		await Bun.sleep(5);
		// Call 0 started the fetch; its abort must not reach the fetch the others wait for.
		controllers[0]!.abort();
		open();
		const [aborted, ...rest] = await Promise.allSettled(calls);

		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(fetchFresh.mock.calls[0]?.[0]?.aborted).toBe(false);
		expect(aborted?.status).toBe("rejected");
		expect((aborted as PromiseRejectedResult).reason).toBeInstanceOf(ToolAbortError);
		expect(rest).toHaveLength(49);
		for (const outcome of rest) {
			expect(outcome.status === "fulfilled" && outcome.value.rendered).toBe("shared diff");
		}
	});

	it("an already aborted call starts no fetch", async () => {
		const fetchFresh = vi.fn(async () => diffResult("live-diff"));
		const options = {
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 112,
			includeComments: false,
			fetchFresh,
		};

		await expect(getOrFetchView({ ...options, signal: AbortSignal.abort() })).rejects.toThrow(ToolAbortError);
		expect(fetchFresh).not.toHaveBeenCalled();

		expect(await getOrFetchView(options)).toMatchObject({ status: "miss", rendered: "live-diff" });
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("two aborted waiters abort the shared fetch, store nothing, and the next call fetches again", async () => {
		const gate = Promise.withResolvers<FreshResult<unknown>>();
		// This fetcher ignores its signal and answers when the gate opens.
		const fetchFresh = vi.fn((_signal?: AbortSignal) => gate.promise);
		const options = {
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 111,
			includeComments: false,
			fetchFresh,
		};
		const controllers = [new AbortController(), new AbortController()];
		const calls = controllers.map(controller => getOrFetchView({ ...options, signal: controller.signal }));
		for (const controller of controllers) controller.abort();
		for (const result of await Promise.allSettled(calls)) {
			expect(result.status).toBe("rejected");
			expect((result as PromiseRejectedResult).reason).toBeInstanceOf(ToolAbortError);
		}
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(fetchFresh.mock.calls[0]?.[0]?.aborted).toBe(true);

		// The cache is already awaiting this promise, so its continuation runs before this test resumes.
		gate.resolve(diffResult("live-diff"));
		await gate.promise;
		expect(getCached(TEST_REPO, "pr-diff", 111, false, TEST_AUTH_KEY)).toBeNull();

		expect(await getOrFetchView(options)).toMatchObject({ status: "miss", rendered: "live-diff" });
		expect(fetchFresh).toHaveBeenCalledTimes(2);
	});

	it("a failed shared fetch fails every waiter, and the next call fetches again", async () => {
		const offline = new Error("gh offline");
		const { fetchFresh, open } = gatedFetch(call => {
			if (call === 1) throw offline;
			return diffResult("diff after retry");
		});
		const options = {
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 63,
			includeComments: false,
			fetchFresh,
		};
		const calls = Array.from({ length: 50 }, () => getOrFetchView(options));
		await Bun.sleep(5);
		open();
		const outcomes = await Promise.allSettled(calls);

		expect(fetchFresh).toHaveBeenCalledTimes(1);
		for (const outcome of outcomes) {
			expect(outcome).toEqual({ status: "rejected", reason: offline });
		}

		const next = await getOrFetchView(options);
		expect(fetchFresh).toHaveBeenCalledTimes(2);
		expect(next.status).toBe("miss");
		expect(next.rendered).toBe("diff after retry");
	});

	it("concurrent misses of two rows run one fetch per row", async () => {
		const keyed = [
			{ authKey: TEST_AUTH_KEY, source: gatedFetch(() => diffResult("diff for key a")) },
			{ authKey: "test-auth-b", source: gatedFetch(() => diffResult("diff for key b")) },
		];
		const calls = Array.from({ length: 50 }, (_, i) => {
			const { authKey, source } = keyed[i % 2]!;
			return getOrFetchView({
				authKey,
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 64,
				includeComments: false,
				fetchFresh: source.fetchFresh,
			});
		});
		await Bun.sleep(5);
		for (const { source } of keyed) source.open();
		const results = await Promise.all(calls);

		for (const { source } of keyed) expect(source.fetchFresh).toHaveBeenCalledTimes(1);
		expect(results.map(result => result.rendered)).toEqual(
			Array.from({ length: 50 }, (_, i) => (i % 2 === 0 ? "diff for key a" : "diff for key b")),
		);
	});

	it("concurrent refreshes of one stored row run one fetch", async () => {
		const settings = Settings.isolated({
			"github.cache.softTtlSec": 60,
			"github.cache.hardTtlSec": 86400,
		});
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr",
			number: 65,
			includeComments: true,
			payload: prPayload(65, "before"),
			rendered: "open pr before",
			fetchedAt: Date.now() - 5 * 60_000, // past soft, before hard
		});
		const { fetchFresh, open } = gatedFetch(() => ({
			rendered: "open pr after",
			sourceUrl: undefined,
			payload: prPayload(65, "after"),
		}));
		const calls = Array.from({ length: 50 }, () =>
			getOrFetchView({
				authKey: TEST_AUTH_KEY,
				repo: TEST_REPO,
				kind: "pr",
				number: 65,
				includeComments: true,
				fetchFresh,
				settings,
			}),
		);
		await Bun.sleep(5);
		open();
		const results = await Promise.all(calls);

		expect(fetchFresh).toHaveBeenCalledTimes(1);
		for (const result of results) {
			expect(result.status).toBe("refreshed");
			expect(result.rendered).toBe("open pr after");
		}
	});

	it("concurrent warm reads of one row share one decoded copy", async () => {
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 66,
			includeComments: false,
			payload: { unified: "", files: [] },
			rendered: "stored diff",
			fetchedAt: Date.now() - 60_000, // within the default soft TTL
		});
		const { fetchFresh, open } = gatedFetch(() => diffResult("should not run"));
		const calls = Array.from({ length: 50 }, () =>
			getOrFetchView({
				authKey: TEST_AUTH_KEY,
				repo: TEST_REPO,
				kind: "pr-diff",
				number: 66,
				includeComments: false,
				fetchFresh,
			}),
		);
		await Bun.sleep(5);
		open();
		const results = await Promise.all(calls);

		expect(fetchFresh).not.toHaveBeenCalled();
		for (const result of results) {
			expect(result.status).toBe("fresh");
			expect(result.payload).toBe(results[0]!.payload);
		}
	});

	it("a warm read sees a row another connection rewrote while a copy is held", async () => {
		const fetchedAt = Date.now() - 60_000;
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 67,
			includeComments: false,
			payload: { unified: "", files: [] },
			rendered: "diff before",
			fetchedAt,
		});
		const held = getCached(TEST_REPO, "pr-diff", 67, false, TEST_AUTH_KEY);
		expect(held?.rendered).toBe("diff before");

		const other = new Database(process.env.OMP_GITHUB_CACHE_DB!);
		try {
			other
				.query(
					"INSERT OR REPLACE INTO github_view_cache (auth_key, repo, kind, number, include_comments, fetched_at, payload, rendered, source_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					TEST_AUTH_KEY,
					TEST_REPO,
					"pr-diff",
					67,
					0,
					fetchedAt + 1_000,
					JSON.stringify({ unified: "", files: [] }),
					"diff after",
					null,
				);
		} finally {
			other.close();
		}

		const { fetchFresh } = gatedFetch(() => diffResult("should not run"));
		const after = await getOrFetchView({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 67,
			includeComments: false,
			fetchFresh,
		});

		expect(fetchFresh).not.toHaveBeenCalled();
		expect(after.status).toBe("fresh");
		expect(after.rendered).toBe("diff after");
		// The first read's copy stayed held through the rewrite.
		expect(held?.rendered).toBe("diff before");
	});

	it("a held warm result keeps its decoded copy across a collection", async () => {
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 68,
			includeComments: false,
			payload: { unified: "", files: [] },
			rendered: "stored diff",
			fetchedAt: Date.now() - 60_000, // within the default soft TTL
		});
		const options = {
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 68,
			includeComments: false,
			fetchFresh: () => Promise.reject<FreshResult<unknown>>(new Error("a warm read must not fetch")),
		};
		const first = await getOrFetchView(options);
		// A `WeakRef` keeps its target alive until the current task ends; yield one so the collection can free it.
		await Bun.sleep(0);
		Bun.gc(true);
		const second = await getOrFetchView(options);

		expect(second.status).toBe("fresh");
		expect(second.payload).toBe(first.payload);
		expect(first.rendered).toBe("stored diff");
	});

	it("a held warm diff result keeps its decoded copy across a collection", async () => {
		putCached({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 69,
			includeComments: false,
			payload: { unified: "", files: [] },
			rendered: "stored diff",
			fetchedAt: Date.now() - 60_000, // within the default soft TTL
		});
		vi.spyOn(github, "text").mockRejectedValue(new Error("a warm read must not run gh"));
		const options = { cwd: "/tmp/test", repo: TEST_REPO, number: 69, cacheAuthKey: TEST_AUTH_KEY };
		const first = await getOrFetchPrDiff(options);
		// As above: yield a task so the `WeakRef` no longer pins its target.
		await Bun.sleep(0);
		Bun.gc(true);
		const second = await getOrFetchPrDiff(options);

		expect(second.status).toBe("fresh");
		expect(second.payload.files).toBe(first.payload.files);
		expect(first.rendered).toBe("stored diff");
	});
});

describe("getOrFetchIssue (gh-wired wrapper)", () => {
	it("second call within the soft TTL window does not invoke gh", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(123, "body") as never);

		const first = await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "123",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(first.status).toBe("miss");
		expect(spy).toHaveBeenCalledTimes(1);

		const second = await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "123",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1); // unchanged — cache hit
	});

	it("derives (repo, number) from a full GitHub issue URL identifier", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(7, "from-url") as never);
		const url = `https://github.com/${TEST_REPO}/issues/7`;

		await getOrFetchIssue({ cwd: "/tmp/test", issue: url, cacheAuthKey: TEST_AUTH_KEY });
		// Second hit by plain number + explicit repo must read the same row.
		await getOrFetchIssue({ cwd: "/tmp/test", repo: TEST_REPO, issue: "7", cacheAuthKey: TEST_AUTH_KEY });
		expect(spy).toHaveBeenCalledTimes(1);

		const cached = getCached(TEST_REPO, "issue", 7, true, TEST_AUTH_KEY);
		expect(cached).not.toBeNull();
		expect(cached?.rendered).toContain("Issue #7");
	});

	it("caches comments-on and comments-off separately", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(5, "no-comments-body") as never);

		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		// Different keys → two underlying fetches.
		expect(spy).toHaveBeenCalledTimes(2);

		// Each subsequent same-key call hits the cache.
		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		await getOrFetchIssue({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			issue: "5",
			includeComments: true,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(spy).toHaveBeenCalledTimes(2);
	});
});

describe("getOrFetchPr (gh-wired wrapper)", () => {
	it("caches PR view by (repo, number) and re-uses on the second call", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(prPayload(77, "pr-body") as never);

		const first = await getOrFetchPr({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			number: 77,
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(first.status).toBe("miss");
		expect(spy).toHaveBeenCalledTimes(1);

		const second = await getOrFetchPr({
			cwd: "/tmp/test",
			repo: TEST_REPO,
			number: 77,
			includeComments: false,
			cacheAuthKey: TEST_AUTH_KEY,
		});
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1);
	});
});
