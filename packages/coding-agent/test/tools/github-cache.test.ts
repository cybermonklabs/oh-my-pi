/**
 * Cache-layer tests for `github-cache` (storage + TTL semantics) and for the
 * `getOrFetchIssue` / `getOrFetchPr` wrappers wired into `gh.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getOrFetchIssue, getOrFetchPr, getOrFetchPrDiff } from "@oh-my-pi/pi-coding-agent/tools/gh";
import { Database } from "bun:sqlite";
import {
	type CacheLookupOptions,
	type FreshResult,
	type PutCachedInput,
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
import { prRevisionAnswer } from "../helpers/gh-pr-revision";

const TEST_REPO = "owner/example";
const TEST_AUTH_KEY = "test-auth";
const DAY_SEC = 86_400;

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
	if (originalEnv === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
	else process.env.OMP_GITHUB_CACHE_DB = originalEnv;
	vi.restoreAllMocks();
	await removeWithRetries(tempDir);
});

type Key = Pick<PutCachedInput, "repo" | "kind" | "number" | "includeComments">;
const issueKey = (number: number): Key => ({ repo: TEST_REPO, kind: "issue", number, includeComments: true });
const diffKey = (number: number): Key => ({ repo: TEST_REPO, kind: "pr-diff", number, includeComments: false });

function put(key: Key, row: Partial<PutCachedInput> = {}): void {
	putCached({ ...key, payload: {}, rendered: "cached", ...row });
}

function fetcher(rendered = "live", payload: unknown = {}) {
	return vi.fn(async () => ({ rendered, sourceUrl: undefined, payload }));
}

function view(key: Key, options: Partial<CacheLookupOptions<unknown>> = {}) {
	return getOrFetchView<unknown>({ ...key, fetchFresh: fetcher(), ...options });
}

const ttl = (softTtlSec: number, hardTtlSec = DAY_SEC) =>
	Settings.isolated({ "github.cache.softTtlSec": softTtlSec, "github.cache.hardTtlSec": hardTtlSec });

const rowCount = (table: string) =>
	(openDb()?.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number } | undefined)?.c;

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

/** Creates a pre-migration cache database from `sql`, then reopens it through the cache layer. */
function legacyDb(sql: string): void {
	const legacy = new Database(process.env.OMP_GITHUB_CACHE_DB!);
	legacy.run(sql);
	legacy.close();
	resetCacheForTests();
}

const LEGACY_COLUMNS = `number INTEGER NOT NULL, include_comments INTEGER NOT NULL, fetched_at INTEGER NOT NULL,
	payload TEXT NOT NULL, rendered TEXT NOT NULL, source_url TEXT,
	PRIMARY KEY (auth_key, repo, kind, number, include_comments)`;

/** The schema version committed to the cache file, read over a connection of its own. */
function userVersion(): number | undefined {
	const db = new Database(process.env.OMP_GITHUB_CACHE_DB!, { readonly: true });
	try {
		return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
	} finally {
		db.close();
	}
}

describe("github-cache db layer", () => {
	it("overwrites a row instead of creating duplicates, and keys rows by auth identity", () => {
		put(issueKey(7), { rendered: "rendered-v1", fetchedAt: 1000 });
		put(issueKey(7), { rendered: "rendered-v2", fetchedAt: 2000 });
		expect(getCached(TEST_REPO, "issue", 7, true)).toMatchObject({ rendered: "rendered-v2", fetchedAt: 2000 });
		expect(rowCount("github_view_cache")).toBe(1);

		put(issueKey(12), { authKey: "identity-a", rendered: "from-a" });
		put(issueKey(12), { authKey: "identity-b", rendered: "from-b" });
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
		expect(openDb()).not.toBeNull();
		expect((await fs.stat(parent)).mode & 0o777).toBe(0o755);
	});

	it("migrates a v3 cache whose kind CHECK predates mr-diff rows", () => {
		legacyDb(`
			CREATE TABLE github_view_cache (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
				${LEGACY_COLUMNS}
			);
			PRAGMA user_version = 3;
		`);
		const key: Key = { repo: "gitlab.com/g/p", kind: "mr-diff", number: 1, includeComments: false };
		put(key, { rendered: "mr-diff-body" });
		expect(getCached("gitlab.com/g/p", "mr-diff", 1, false)?.rendered).toBe("mr-diff-body");
	});

	it("adds revision to a v5 live cache without changing existing cache rows or PR pins", () => {
		legacyDb(`
			CREATE TABLE github_view_cache (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff','mr','mr-diff','gl-issue')),
				${LEGACY_COLUMNS}
			);
			CREATE TABLE github_view_cache_generation (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
				number INTEGER NOT NULL, include_comments INTEGER NOT NULL,
				fetched_at INTEGER NOT NULL, retained_at INTEGER NOT NULL,
				payload TEXT NOT NULL, rendered TEXT NOT NULL, source_url TEXT,
				PRIMARY KEY (auth_key, repo, kind, number, include_comments, fetched_at)
			);
			INSERT INTO github_view_cache VALUES (
				'test-auth', 'owner/example', 'pr-diff', 321, 0, 12345, '{"files":[]}', 'live-pr-diff', NULL
			);
			INSERT INTO github_view_cache_generation VALUES (
				'test-auth', 'owner/example', 'pr-diff', 321, 0, 12345, 12346, '{"files":[]}', 'pinned-pr-diff', NULL
			);
			PRAGMA user_version = 5;
		`);
		const live = getCached(TEST_REPO, "pr-diff", 321, false, TEST_AUTH_KEY);
		expect(live).toMatchObject({ rendered: "live-pr-diff", fetchedAt: 12345 });
		expect(live?.revision).toBeUndefined();
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 321, false, 12345, TEST_AUTH_KEY)?.rendered).toBe(
			"pinned-pr-diff",
		);
	});

	it("keeps the schema version and the live rows of a newer omp", () => {
		legacyDb(`
			CREATE TABLE github_view_cache (
				auth_key TEXT NOT NULL, repo TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('issue','pr','pr-diff','mr','mr-diff','gl-issue')),
				${LEGACY_COLUMNS}
			);
			ALTER TABLE github_view_cache ADD COLUMN revision TEXT;
			INSERT INTO github_view_cache VALUES (
				'test-auth', 'owner/example', 'pr-diff', 321, 0, 12345, '{"files":[]}', 'newer-pr-diff', NULL, 'rev'
			);
			PRAGMA user_version = 7;
		`);
		expect(getCached(TEST_REPO, "pr-diff", 321, false, TEST_AUTH_KEY)?.rendered).toBe("newer-pr-diff");
		expect(userVersion()).toBe(7);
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
		expect(userVersion() ?? 0).toBeGreaterThanOrEqual(Math.max(written, 6));
	});

	it("preserves rows across openDb() and honors the configured hard TTL via per-lookup sweep", async () => {
		const fourteenDaysAgo = Date.now() - 14 * DAY_SEC * 1000;
		const key = { ...issueKey(314), authKey: TEST_AUTH_KEY };
		// Closed, so the short revalidation window for open issues does not apply.
		put(key, { payload: { ...issuePayload(314, "old-body"), state: "CLOSED" }, fetchedAt: fourteenDaysAgo });

		// Opening the DB must not evict with the 7-day default.
		resetCacheForTests();
		expect(openDb()).not.toBeNull();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.rendered).toBe("cached");

		// A 30-day soft and hard TTL keeps the row fresh without changing its timestamp.
		const noopFetch = fetcher("should-not-run");
		const lenient = await view(key, { fetchFresh: noopFetch, settings: ttl(30 * DAY_SEC, 30 * DAY_SEC) });
		expect(lenient.status).toBe("fresh");
		expect(noopFetch).not.toHaveBeenCalled();
		expect(getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY)?.fetchedAt).toBe(fourteenDaysAgo);

		// Reset so the throttled sweep runs again under the stricter configuration.
		resetCacheForTests();
		const refreshFetch = fetcher("refreshed-content");
		const strict = await view(key, { fetchFresh: refreshFetch, settings: ttl(DAY_SEC, DAY_SEC) });
		expect(strict.status).toBe("miss");
		expect(refreshFetch).toHaveBeenCalledTimes(1);
		const after = getCached(TEST_REPO, "issue", 314, true, TEST_AUTH_KEY);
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
	it.each([
		{
			name: "serves a row within the soft TTL",
			settings: undefined,
			ageMs: 60_000,
			status: "fresh",
			rendered: "cached",
			fetches: 0,
		},
		{
			name: "refreshes a row past the soft TTL synchronously",
			settings: ttl(60),
			ageMs: 300_000,
			status: "refreshed",
			rendered: "live",
			fetches: 1,
		},
		{
			name: "falls back to the stale row when that refresh fails",
			settings: ttl(60),
			ageMs: 300_000,
			status: "stale",
			rendered: "cached",
			fetches: 1,
			fails: true,
		},
		{
			name: "treats a row past the hard TTL as a miss",
			settings: ttl(60, 120),
			ageMs: 1_000_000,
			status: "miss",
			rendered: "live",
			fetches: 1,
		},
		{
			name: "does not serve a soft-fresh row past a shorter hard TTL",
			settings: ttl(300, 10),
			ageMs: 20_000,
			status: "miss",
			rendered: "live",
			fetches: 1,
		},
		{
			name: "bypasses the cache when github.cache.enabled = false",
			settings: Settings.isolated({ "github.cache.enabled": false }),
			ageMs: 0,
			status: "disabled",
			rendered: "live",
			fetches: 1,
		},
	])("$name", async ({ settings, ageMs, status, rendered, fetches, fails }) => {
		put(issueKey(42), { fetchedAt: Date.now() - ageMs });
		const fetchFresh = fails
			? vi.fn(async (): Promise<{ rendered: string; sourceUrl: undefined; payload: unknown }> => {
					throw new Error("offline");
				})
			: fetcher("live", { refreshed: true });
		const result = await view(issueKey(42), { fetchFresh, settings });
		expect(result.status).toBe(status);
		expect(result.rendered).toBe(rendered);
		expect(fetchFresh).toHaveBeenCalledTimes(fetches);
		if (status === "refreshed") {
			expect(getCached(TEST_REPO, "issue", 42, true)).toMatchObject({
				rendered: "live",
				payload: { refreshed: true },
			});
		}
	});

	it("revalidates an open PR within the soft TTL but serves a merged one from cache", async () => {
		const key: Key = { repo: TEST_REPO, kind: "pr", number: 60, includeComments: true };
		for (const state of ["OPEN", "MERGED"]) {
			put(key, { payload: { number: 60, state }, fetchedAt: Date.now() - 60_000 });
			const result = await view(key, { fetchFresh: fetcher("live", { number: 60, state: "MERGED" }) });
			expect({ state, rendered: result.rendered }).toEqual({
				state,
				rendered: state === "OPEN" ? "live" : "cached",
			});
		}
	});

	it("propagates aborts during a soft-expired synchronous refresh", async () => {
		const controller = new AbortController();
		controller.abort();
		const fetchFresh = vi.fn(async () => {
			throwIfAborted(controller.signal);
			return { rendered: "never", sourceUrl: undefined, payload: {} };
		});
		put(issueKey(53), { fetchedAt: Date.now() - 300_000 });
		await expect(view(issueKey(53), { fetchFresh, settings: ttl(60) })).rejects.toThrow(ToolAbortError);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
	});

	it("reuses a diff row only when the live revision matches, regardless of soft TTL", async () => {
		const fetchRevision = vi.fn(async () => "base-a/head-a");
		const fetchFresh = fetcher("live-diff");
		put(diffKey(52), { rendered: "cached-diff", revision: "base-a/head-a", fetchedAt: Date.now() - 300_000 });
		const result = await view(diffKey(52), { fetchRevision, fetchFresh, settings: ttl(60) });
		expect(result).toMatchObject({ status: "fresh", rendered: "cached-diff" });
		expect(fetchRevision).toHaveBeenCalledTimes(1);
		expect(fetchFresh).not.toHaveBeenCalled();
	});

	it("rejects a diff when its revision changes during the live fetch", async () => {
		const fetchRevision = vi
			.fn<() => Promise<string | undefined>>()
			.mockResolvedValueOnce("base-b/head-b")
			.mockResolvedValueOnce("base-c/head-c");
		const fetchFresh = fetcher("live-diff");
		put(diffKey(54), { rendered: "old-diff", revision: "base-a/head-a" });
		await expect(view(diffKey(54), { fetchRevision, fetchFresh })).rejects.toThrow(
			/revision changed while fetching/i,
		);
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(getCached(TEST_REPO, "pr-diff", 54, false)?.rendered).toBe("old-diff");
	});

	it.each([
		{ name: "the revision is unavailable", probe: () => async () => undefined },
		{
			name: "the revision probe fails",
			probe: () => async () => {
				throw new Error("HTTP 502");
			},
		},
		{
			name: "the revision probe fails after the fetch",
			probe: () =>
				vi
					.fn<() => Promise<string | undefined>>()
					.mockResolvedValueOnce("base-b/head-b")
					.mockRejectedValueOnce(new Error("HTTP 502")),
		},
	])("fetches live without caching when $name", async ({ probe }) => {
		const fetchFresh = fetcher("live-diff");
		put(diffKey(55), { rendered: "unchecked-diff", revision: "base-a/head-a" });
		expect((await view(diffKey(55), { fetchRevision: probe(), fetchFresh })).rendered).toBe("live-diff");
		expect(fetchFresh).toHaveBeenCalledTimes(1);
		expect(getCached(TEST_REPO, "pr-diff", 55, false)?.rendered).toBe("unchecked-diff");
	});

	it("propagates an aborted revision probe", async () => {
		const fetchFresh = fetcher("live-diff");
		const fetchRevision = async () => {
			throw new ToolAbortError();
		};
		await expect(view(diffKey(57), { fetchRevision, fetchFresh })).rejects.toBeInstanceOf(ToolAbortError);
		expect(fetchFresh).not.toHaveBeenCalled();
	});

	it("does not retain generations for live diff writes or reads", async () => {
		const revision = "base-a/head-a";
		const firstAt = Date.now() - 300_000;
		put(diffKey(88), { rendered: "same-diff", revision, fetchedAt: firstAt });
		put(diffKey(88), { rendered: "same-diff", revision, fetchedAt: firstAt + 1_000 });
		const result = await view(diffKey(88), {
			fetchRevision: async () => revision,
			fetchFresh: fetcher("should-not-run"),
			settings: ttl(60),
		});
		expect(result).toMatchObject({ status: "fresh", rendered: "same-diff" });
		expect(rowCount("github_view_cache_generation")).toBe(0);
	});

	it("keeps a published generation when a different diff reuses its timestamp", () => {
		const fetchedAt = Date.now();
		const retain = (rendered: string) =>
			retainCachedGeneration({ ...diffKey(91), payload: { files: [] }, rendered, fetchedAt });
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
			retainCachedGeneration({ ...diffKey(92), payload: { files: [] }, rendered: "pinned-diff", fetchedAt }),
		).toBe(fetchedAt);
		const retained = () => getRetainedGeneration(TEST_REPO, "pr-diff", 92, false, fetchedAt, undefined, settings);

		vi.spyOn(Date, "now").mockReturnValue(now + 600_000);
		expect(retained()?.rendered).toBe("pinned-diff");
		vi.spyOn(Date, "now").mockReturnValue(now + 3700_000);
		expect(retained()).toBeNull();
		expect(getCachedGeneration(TEST_REPO, "pr-diff", 92, false, fetchedAt)).toBeNull();
	});

	it("does not let a diff fetch started before invalidation overwrite the post-invalidation row", async () => {
		const oldRefresh = Promise.withResolvers<{ rendered: string; sourceUrl: undefined; payload: unknown }>();
		const started = Promise.withResolvers<void>();
		const oldLookup = view(diffKey(54), {
			settings: ttl(60),
			fetchRevision: async () => "base-a/head-a",
			fetchFresh: () => {
				started.resolve();
				return oldRefresh.promise;
			},
		});
		await started.promise;
		invalidateAllForRepo(TEST_REPO);
		const next = await view(diffKey(54), {
			settings: ttl(60),
			fetchRevision: async () => "base-b/head-b",
			fetchFresh: fetcher("head B"),
		});
		expect(next.rendered).toBe("head B");
		oldRefresh.resolve({ rendered: "head A", sourceUrl: undefined, payload: {} });
		await oldLookup;
		expect(getCached(TEST_REPO, "pr-diff", 54, false)).toMatchObject({
			rendered: "head B",
			revision: "base-b/head-b",
		});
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

	it("an abandoned fetch cannot evict a replacement lookup when it settles", async () => {
		const abandoned = Promise.withResolvers<FreshResult<unknown>>();
		const replacement = Promise.withResolvers<FreshResult<unknown>>();
		const fetchFresh = vi
			.fn<(_signal?: AbortSignal) => Promise<FreshResult<unknown>>>()
			.mockImplementationOnce(() => abandoned.promise)
			.mockImplementation(() => replacement.promise);
		const options = {
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff" as const,
			number: 113,
			includeComments: false,
			fetchFresh,
		};
		const controller = new AbortController();
		const first = getOrFetchView({ ...options, signal: controller.signal });
		controller.abort();
		await expect(first).rejects.toThrow(ToolAbortError);

		const next = getOrFetchView(options);
		expect(fetchFresh).toHaveBeenCalledTimes(2);
		abandoned.resolve(diffResult("abandoned diff"));
		await abandoned.promise;
		// Let the fetch's settlement handler run before another caller joins the replacement.
		await Promise.resolve();
		expect(getCached(TEST_REPO, "pr-diff", 113, false, TEST_AUTH_KEY)).toBeNull();
		const joined = getOrFetchView(options);
		expect(fetchFresh).toHaveBeenCalledTimes(2);

		replacement.resolve(diffResult("replacement diff"));
		for (const result of await Promise.all([next, joined])) {
			expect(result).toMatchObject({ status: "miss", rendered: "replacement diff" });
		}
		expect(getCached(TEST_REPO, "pr-diff", 113, false, TEST_AUTH_KEY)?.rendered).toBe("replacement diff");
	});

	it("aborting the last waiter during the closing revision probe aborts it and stores nothing", async () => {
		const closingProbe = Promise.withResolvers<string | undefined>();
		const probing = Promise.withResolvers<void>();
		const fetchRevision = vi
			.fn<(_signal?: AbortSignal) => Promise<string | undefined>>()
			.mockResolvedValueOnce("base-a/head-a")
			.mockImplementation(() => {
				probing.resolve();
				return closingProbe.promise;
			});
		const fetchFresh = vi.fn(async (_signal?: AbortSignal) => diffResult("abandoned diff"));
		const controller = new AbortController();
		const lookup = getOrFetchView({
			authKey: TEST_AUTH_KEY,
			repo: TEST_REPO,
			kind: "pr-diff",
			number: 114,
			includeComments: false,
			fetchRevision,
			fetchFresh,
			signal: controller.signal,
		});
		await probing.promise;
		const sharedSignal = fetchFresh.mock.calls[0]?.[0];
		expect(sharedSignal).toBeDefined();
		expect(sharedSignal).not.toBe(controller.signal);
		expect(fetchRevision.mock.calls[1]?.[0]).toBe(sharedSignal);

		controller.abort();
		await expect(lookup).rejects.toThrow(ToolAbortError);
		expect(sharedSignal?.aborted).toBe(true);
		closingProbe.resolve("base-a/head-a");
		await closingProbe.promise;
		// The probe resumes first; let fetchAndStore consume its result before inspecting the cache.
		await Promise.resolve();
		expect(getCached(TEST_REPO, "pr-diff", 114, false, TEST_AUTH_KEY)).toBeNull();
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
			payload: issuePayload(65, "before"),
			rendered: "open pr before",
			fetchedAt: Date.now() - 5 * 60_000, // past soft, before hard
		});
		const { fetchFresh, open } = gatedFetch(() => ({
			rendered: "open pr after",
			sourceUrl: undefined,
			payload: issuePayload(65, "after"),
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
		vi.spyOn(github, "json").mockImplementation(
			async (_cwd, args) => prRevisionAnswer(args, "base-a", "head-a") as never,
		);
		const text = vi.spyOn(github, "text").mockResolvedValue("stored diff");
		const options = { cwd: "/tmp/test", repo: TEST_REPO, number: 69, cacheAuthKey: TEST_AUTH_KEY };
		await getOrFetchPrDiff(options);
		text.mockRejectedValue(new Error("a warm read must not run gh"));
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

describe("gh-wired wrappers", () => {
	const issue = (options: { issue: string; repo?: string; includeComments?: boolean }) =>
		getOrFetchIssue({ cwd: "/tmp/test", repo: TEST_REPO, cacheAuthKey: TEST_AUTH_KEY, ...options });

	it("getOrFetchIssue serves a second call from cache, keyed by comments and by a URL identifier", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue(issuePayload(7, "body") as never);
		const first = await issue({ issue: "7", includeComments: false });
		expect(first.status).toBe("miss");
		const second = await issue({ issue: "7", includeComments: false });
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1);

		// Comments-on is a different key; a full issue URL reads the same row as number + repo.
		await issue({ issue: `https://github.com/${TEST_REPO}/issues/7`, repo: undefined });
		expect(spy).toHaveBeenCalledTimes(2);
		await issue({ issue: "7", includeComments: true });
		await issue({ issue: "7", includeComments: false });
		expect(spy).toHaveBeenCalledTimes(2);
		expect(getCached(TEST_REPO, "issue", 7, true, TEST_AUTH_KEY)?.rendered).toContain("Issue #7");
	});

	it("getOrFetchPr caches a PR view by (repo, number)", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({
			number: 77,
			title: "PR #77",
			state: "OPEN",
			isDraft: false,
			baseRefName: "main",
			headRefName: "feature/x",
			author: { login: "octocat" },
			body: "pr-body",
			createdAt: "2026-04-01T09:00:00Z",
			updatedAt: "2026-04-01T10:00:00Z",
			url: `https://github.com/${TEST_REPO}/pull/77`,
			labels: [],
			files: [],
			reviews: [],
			comments: [],
		} as never);
		const pr = () =>
			getOrFetchPr({
				cwd: "/tmp/test",
				repo: TEST_REPO,
				number: 77,
				includeComments: false,
				cacheAuthKey: TEST_AUTH_KEY,
			});
		const first = await pr();
		expect(first.status).toBe("miss");
		const second = await pr();
		expect(second.status).toBe("fresh");
		expect(second.rendered).toBe(first.rendered);
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("GitLab cache isolation and open-state soft TTL", () => {
	it("uses 15s soft TTL for 'opened' MRs and isolates project paths when GH_HOST is set", async () => {
		const prevGhHost = process.env.GH_HOST;
		process.env.GH_HOST = "gitlab.example.com";
		try {
			const settings = Settings.isolated({ "github.cache.softTtlSec": 300 });
			const project = "gitlab.example.com/acme/api";
			const key: Key = { repo: project, kind: "mr", number: 4, includeComments: true };
			const now = Date.now();
			put(key, { payload: { state: "opened" }, fetchedAt: now - 10_000 });
			expect(getCached(project, "mr", 4, true)?.repo).toBe(project);

			const fetchFresh = fetcher("refreshed", { state: "opened" });
			expect((await view(key, { settings, now, fetchFresh })).status).toBe("fresh");
			expect(fetchFresh).toHaveBeenCalledTimes(0);
			expect((await view(key, { settings, now: now + 10_000, fetchFresh })).status).toBe("refreshed");
			expect(fetchFresh).toHaveBeenCalledTimes(1);
		} finally {
			if (prevGhHost === undefined) delete process.env.GH_HOST;
			else process.env.GH_HOST = prevGhHost;
		}
	});
});
