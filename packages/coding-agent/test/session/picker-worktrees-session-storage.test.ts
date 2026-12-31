/**
 * The resume picker's repository scope includes the session buckets of the
 * repository's agent-managed worktrees, matched by bucket name, so a session
 * whose worktree was removed stays reachable from the checkout. Under
 * `session.storage: sql` a bucket is a key prefix in the database and has no
 * directory on disk, so the bucket names must come from the session storage.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createSessionWorktree } from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { hashPath, removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { $ } from "bun";
import { makeAssistantMessage } from "../session-manager/helpers";
import { openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

function recordIndexReads(client: SqlSessionStorageClient, reads: string[][]): SqlSessionStorageClient {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const result = await executor.unsafe(query, values);
			if (query.startsWith("SELECT path, mtime_ms, byte_len FROM ")) {
				const paths = result.map(row => {
					if (typeof row !== "object" || row === null || !("path" in row) || typeof row.path !== "string") {
						throw new Error("Index read returned a row without a path");
					}
					return row.path;
				});
				reads.push(paths);
			}
			return result;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => wrap(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		...reserveWrapped(client, wrap),
	};
}

/** Host git config (signing, hooks) must not leak into the fixture repo; worktrees stay under the temp root. */
const TEST_ENV_KEYS = [
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
	"OMP_WORKTREE_DIR",
] as const;

const backends: Array<[string, (clients: SQL[]) => Promise<SessionStorage>]> = [
	["file", async () => new FileSessionStorage()],
	[
		"sql",
		async clients => {
			const client = new SQL("sqlite::memory:");
			clients.push(client);
			const storage = await SqlSessionStorage.create({ client });
			// The store loads no row when it opens; the session manager below writes synchronously in its directory.
			await storage.refresh();
			return storage;
		},
	],
];

describe.skipIf(process.platform === "win32")("resume picker repo scope over the session storage", () => {
	let cleanup: AsyncDisposableStack;
	const originalEnv = Object.fromEntries(TEST_ENV_KEYS.map(key => [key, process.env[key]]));
	const previous = defaultSessionStorage();
	const clients: SQL[] = [];
	let root: string;
	let repo: string;

	beforeEach(async () => {
		cleanup = new AsyncDisposableStack();
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-picker-wt-storage-")));
		Object.assign(process.env, {
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
			OMP_WORKTREE_DIR: path.join(root, "wt-base"),
		});
		useAgentDir(cleanup, path.join(root, "agent"));
		repo = path.join(root, "repo");
		fs.mkdirSync(repo, { recursive: true });
		await $`git init -q && git commit -q --allow-empty -m init`.cwd(repo).quiet();
	});

	afterEach(async () => {
		setDefaultSessionStorage(previous);
		vi.restoreAllMocks();
		for (const client of clients.splice(0)) await client.end();
		await cleanup.disposeAsync();
		for (const key of TEST_ENV_KEYS) {
			if (originalEnv[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[key];
		}
		removeSyncWithRetries(root);
	});

	it.each(backends)("lists a removed worktree's session that only the %s storage holds", async (_name, open) => {
		setDefaultSessionStorage(await open(clients));
		const { path: worktree } = await createSessionWorktree(repo, Settings.isolated(), "wt/gone");
		const session = SessionManager.create(worktree);
		session.appendMessage({ role: "user", content: "work in the worktree", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		await session.close();
		// `omp worktree clear` removes and prunes: git no longer knows the worktree.
		await $`git worktree remove --force ${worktree} && git worktree prune`.cwd(repo).quiet();

		const listing = await SessionManager.listForPicker(repo);
		const listed = (await listing.complete).find(s => s.id === session.getSessionId());

		expect(listed?.cwd).toBe(worktree);
		expect(await SessionManager.isStrandedIn(listed!, repo)).toBe(true);
	});

	it("lists known and removed worktrees without loading unrelated repository rows", async () => {
		await using db = await openLeaseDb("sqlite", "");
		const writer = await db.open({ claims: false, load: false });
		const worktree = path.join(root, "linked");
		await $`git worktree add -q -b linked ${worktree}`.cwd(repo).quiet();
		const removed = path.join(process.env.OMP_WORKTREE_DIR!, `gone-${hashPath(repo)}`);
		const foreign = path.join(process.env.OMP_WORKTREE_DIR!, `foreign-${hashPath(path.join(root, "foreign"))}`);
		const nested = path.join(removed, "pkg");
		const unrelated = path.join(root, "unrelated");
		const rows = [
			{ cwd: repo, id: crypto.randomUUID() },
			{ cwd: worktree, id: crypto.randomUUID() },
			{ cwd: removed, id: crypto.randomUUID() },
			{ cwd: foreign, id: crypto.randomUUID() },
			{ cwd: nested, id: crypto.randomUUID() },
			{ cwd: unrelated, id: crypto.randomUUID() },
		].map(row => ({
			...row,
			file: path.join(sessionDirForCwd(row.cwd), `2026-11-17T00-00-00_${row.id}.jsonl`),
		}));
		for (const row of rows) await writer.writeText(row.file, transcript(row.id, row.cwd, row.cwd));
		const reads: string[][] = [];
		const reader = await db.open({ claims: false, load: false, wrap: client => recordIndexReads(client, reads) });
		const listing = await SessionManager.listForPicker(
			repo,
			sessionDirForCwd(repo),
			reader,
			"repo",
			Settings.isolated({ "ovnfs.path": "/nonexistent/ovnfs" }),
		);
		expect((await listing.complete).map(session => session.id).sort()).toEqual(
			rows
				.slice(0, 3)
				.map(row => row.id)
				.sort(),
		);
		const loaded = new Set(reads.flat());
		expect(loaded.has(rows[0].file)).toBe(true);
		expect(loaded.has(rows[1].file)).toBe(true);
		expect(loaded.has(rows[2].file)).toBe(true);
		expect(loaded.has(rows[3].file)).toBe(true);
		expect(loaded.has(rows[4].file)).toBe(true);
		expect(loaded.has(rows[5].file)).toBe(false);
		expect(reader.isLoaded(rows[5].file)).toBe(false);
	});

	it("lists a removed worktree stored under a relative sessions root", async () => {
		await using db = await openLeaseDb("sqlite", "");
		const writer = await db.open({ claims: false, load: false });
		const sessionsRoot = path.relative(process.cwd(), path.join(root, "relative-sessions"));
		const gone = path.join(process.env.OMP_WORKTREE_DIR!, `gone-${hashPath(repo)}`);
		const id = crypto.randomUUID();
		const file = path.join(sessionDirForCwd(gone, sessionsRoot), `2026-11-17T00-00-00_${id}.jsonl`);
		await writer.writeText(file, transcript(id, "resume worktree", gone));
		const reads: string[][] = [];
		const reader = await db.open({ claims: false, load: false, wrap: client => recordIndexReads(client, reads) });

		const listing = await SessionManager.listForPicker(
			repo,
			sessionDirForCwd(repo, sessionsRoot),
			reader,
			"repo",
			Settings.isolated({ "ovnfs.path": "/nonexistent/ovnfs" }),
		);

		expect((await listing.complete).map(session => [session.id, session.path, session.cwd])).toEqual([
			[id, file, gone],
		]);
		expect(reads.flat()).toContain(file);
	});

	it("classifies a missing cwd after id lookup without reading the store again", async () => {
		await using db = await openLeaseDb("sqlite", "");
		const writer = await db.open({ claims: false, load: false });
		const gone = path.join(process.env.OMP_WORKTREE_DIR!, `gone-${hashPath(repo)}`);
		const session = { id: crypto.randomUUID(), cwd: gone, path: "" };
		session.path = path.join(sessionDirForCwd(gone), `2026-11-17T00-00-00_${session.id}.jsonl`);
		const other = {
			id: crypto.randomUUID(),
			cwd: path.join(root, "gone-elsewhere"),
			path: path.join(sessionDirForCwd(path.join(root, "gone-elsewhere")), "current.jsonl"),
		};
		for (const row of [session, other]) await writer.writeText(row.path, transcript(row.id, "resume me", row.cwd));
		const reads: string[][] = [];
		const reader = await db.open({ claims: false, load: false, wrap: client => recordIndexReads(client, reads) });
		setDefaultSessionStorage(reader);
		expect((await reader.findPathsById(session.id))?.map(row => row.path)).toEqual([session.path]);
		const refresh = spyOn(reader, "refresh");
		const load = spyOn(reader, "load");
		reads.length = 0;
		const settings = Settings.isolated({ "ovnfs.path": "/nonexistent/ovnfs" });
		expect(await SessionManager.isStrandedIn(session, repo, undefined, settings)).toBe(true);
		expect(await SessionManager.isStrandedIn(other, repo, sessionDirForCwd(repo), settings)).toBe(false);
		expect(refresh).not.toHaveBeenCalled();
		expect(load).not.toHaveBeenCalled();
		expect(reads).toEqual([]);
		expect(reader.isLoaded(other.path)).toBe(false);
	});
});
