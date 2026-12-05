/**
 * A key-indexed session store (`session.storage: sql`, Redis) answers its synchronous calls (stats, existence,
 * listings, synchronous writes, writers) only for the paths and directories it loaded, and throws
 * `SessionIndexScopeError` for the rest. This file holds:
 *
 * 1. The census of every production call of those methods with the load that comes before it. A call the census
 *    does not list fails it: record the load that serves the new call here, or add one before it. Where the load sits
 *    in the same function, `near` holds its text, and the census checks it stands within the lines around the call.
 * 2. Each path that reaches those calls, run once on a store loaded only at the launch directory: no call may throw
 *    `SessionIndexScopeError`. SQLite always; PostgreSQL (with and without its index on `path COLLATE "C"`), MySQL
 *    and Redis where `OMP_TEST_SQL_POSTGRES_URL`, `OMP_TEST_SQL_MYSQL_URL` and `OMP_TEST_REDIS_URL` name a server.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { exportFromFile } from "@oh-my-pi/pi-coding-agent/export/html";
import { createAcpSessionFactory, createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { getAgentDir, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { RedisClient, SQL } from "bun";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

// ---------------------------------------------------------------------------------------------------------------
// 1. The census
// ---------------------------------------------------------------------------------------------------------------

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
/** The synchronous methods `IndexedSessionStorage` refuses for a path or directory it has not loaded. */
const SYNC_METHODS = [
	"existsSync",
	"existsConfirmedSync",
	"statSync",
	"listFilesSync",
	"listDirsSync",
	"listAllSync",
	"listPrefixSync",
	"writeTextSync",
	"writeLinesSync",
	"openWriter",
] as const;
const SYNC_CALL = new RegExp(`\\.(${SYNC_METHODS.join("|")})\\b`);
/** Node's own `fs`, not a session storage. */
const NODE_FS_CALL = /\b(fs|fsSync|nodeFs)\.(existsSync|statSync)\b/;
/** The storages themselves: their own calls are the implementation, not callers. */
const IMPLEMENTATIONS: Record<string, true> = {
	"src/session/session-storage.ts": true,
	"src/session/indexed-session-storage.ts": true,
	"src/session/sql-session-storage.ts": true,
	"src/session/redis-session-storage.ts": true,
};
/** Lines before (and after, for a closure called below its definition) a call where its `near` load must stand. */
const NEAR_BEFORE = 45;
const NEAR_AFTER = 8;

interface CensusEntry {
	/** The call's source line, trimmed. */
	call: string;
	/** The load that comes before it. */
	load: string;
	/** The load's text, when it stands in the same function. */
	near?: string;
}

/** How a session manager's synchronous calls are served (`session-manager.ts`). */
const MANAGER_SCOPE =
	"the session file, which #setSessionFile loads by its key before it reads the file (and loadSessionScope on request), and which create() starts loading by its key when the store has not loaded it (#startScopeLoad)";
const MANAGER_WRITE_GATE =
	"a synchronous write waits while the store has not loaded its target, which the manager loads by its key (#waitsForScope, #startScopeLoad); the load then writes what waited";

const CENSUS: Record<string, CensusEntry[]> = {
	"src/activity/index.ts": [
		{
			call: "stat = storage.statSync(sessionFile);",
			load: "the transcript by its key",
			near: "await storage.load?.({ paths: [sessionFile] });",
		},
	],
	"src/advisor/transcript-recorder.ts": [
		{ call: "if (storage.listPrefixSync) {", load: "no call: whether the storage lists by key prefix" },
		{
			call: "files = storage.listPrefixSync(prefix);",
			load: "the advisor transcripts' key prefix of the session's own subdirectory, refreshed or loaded",
			near: "else await storage.load?.({ prefixes: [prefix] });",
		},
		{
			call: 'files = storage.listFilesSync(directory, "*.jsonl");',
			load: "on a storage without prefix listings, the session's own subdirectory, refreshed or loaded",
			near: "else await storage.load?.({ dirs: [directory] });",
		},
		{
			call: "maxBytes: storage.statSync(file).size,",
			load: "the file was just listed under the prefix or the subdirectory the restore loaded",
			near: "else await storage.load?.({ dirs: [directory] });",
		},
	],
	"src/cli/gc-cli.ts": [
		{
			call: "const stored = storage.listAllSync?.();",
			load: "a refresh of every path before the census",
			near: "await storage.refresh?.();",
		},
	],
	"src/cli/render-cli.ts": [
		{
			call: "const sourceSize = storage.statSync(sourcePath).size;",
			load: "the rendered session by its key",
			near: "await storage.load?.({ paths: [sourcePath] });",
		},
	],
	"src/internal-urls/registry-helpers.ts": [
		{
			call: 'for (const file of storage.listFilesSync(dir, "*.jsonl")) recordFile(file);',
			load: "every artifacts directory with its subtree, before the scan runs",
			near: "await storage.load?.({ dirs });",
		},
		{
			call: "for (const name of storage.listDirsSync(dir)) scan(path.join(dir, name), depth + 1);",
			load: "every artifacts directory with its subtree, before the scan runs",
			near: "await storage.load?.({ dirs });",
		},
	],
	"src/memories/index.ts": [
		{
			call: 'for (const fullPath of storage.listFilesSync(sessionDir, "*.jsonl")) {',
			load: "the session directory, refreshed",
			near: "await storage.refresh?.({ dirs: [sessionDir] });",
		},
		{
			call: "stat = storage.statSync(fullPath);",
			load: "the session directory, refreshed",
			near: "await storage.refresh?.({ dirs: [sessionDir] });",
		},
		{
			call: "storage.statSync(rolloutPath);",
			load: "the rollout by its key",
			near: "await storage.load?.({ paths: [rolloutPath] });",
		},
	],
	"src/modes/agent-hub-runtime.ts": [
		{
			call: "return current.statSync(file);",
			load: "a path not loaded is read by its key for the viewer's next poll; this poll's stat throws, which the viewer reads as no transcript yet",
			near: "void current.load?.({ paths: [file] })",
		},
	],
	"src/registry/persisted-agents.ts": [
		{
			call: "return storage.statSync(sessionFile);",
			load: "a transcript of a roster directory registerPersistedSubagentsFromDir loaded before it lists and reads them",
		},
		{
			call: '.listFilesSync(dir, "*.jsonl")',
			load: "the roster directory",
			near: "await storage.load?.({ dirs: [dir] });",
		},
		{
			call: "const childDirectories = new Set(storage.listDirsSync(dir));",
			load: "the roster directory",
			near: "await storage.load?.({ dirs: [dir] });",
		},
	],
	"src/session/session-listing.ts": [
		{
			call: "stat = knownStat ?? storage.statSync(file);",
			load: "the file by its key, unless a listing of a loaded directory gave its stat",
			near: "if (!knownStat) await storage.load?.({ paths: [file] });",
		},
		{
			call: 'backups = storage.listFilesSync(sessionDir, "*.bak");',
			load: "recoverOrphanedBackups' callers load sessionDir first (listSessionDirFiles, resolveWholeSessionId)",
		},
		{
			call: "mtimeMs = storage.statSync(backup).mtimeMs;",
			load: "recoverOrphanedBackups' callers load sessionDir first (listSessionDirFiles, resolveWholeSessionId)",
		},
		{
			call: "if (storage.existsSync(primaryPath)) continue;",
			load: "recoverOrphanedBackups' callers load sessionDir first (listSessionDirFiles, resolveWholeSessionId)",
		},
		{
			call: 'return [sessionDir, ...siblingDirs].flatMap(dir => storage.listFilesSync(dir, "*.jsonl"));',
			load: "the listed directories, refreshed",
			near: "await storage.refresh?.({ dirs: [sessionDir, ...siblingDirs] });",
		},
		{
			call: 'const files = storage.listFilesSync(sessionDir, "*.jsonl");',
			load: "the listed directory, refreshed",
			near: "await storage.refresh?.({ dirs: [sessionDir] });",
		},
		{
			call: ': storage.listFilesSync(sessionsRoot, "*/*.jsonl");',
			load: "every path, refreshed (listAllSessions)",
			near: "await storage.refresh?.();",
		},
		{
			call: ': storage.listFilesSync(sessionsRoot, "*/*.jsonl");',
			load: "every path, refreshed (listAllSessionsForPicker)",
			near: "await storage.refresh?.();",
		},
		{
			call: "(start ? options.matchedByFileName === true && start.id !== named.id : storage.existsSync(target));",
			load: "scanSessionFile loads target by its key",
			near: "const start = await scanSessionFile(target, storage, false, undefined, true);",
		},
		{
			call: '? storage.listFilesSync(localDir, "*.jsonl").filter(namedForKey)',
			load: "the launch directory (and every path for a global lookup the id table cannot answer), refreshed or loaded",
			near: "{ dirs: wholeToo ? [localDir, sessionsRoot] : [localDir] }",
		},
		{
			// oxlint-disable-next-line no-template-curly-in-string -- literal source line the census matches
			call: "const [namedFile] = storage.listFilesSync(dir, `*_${id}.jsonl`);",
			load: "the directory, refreshed",
			near: "await storage.refresh?.({ dirs: [dir] });",
		},
		{
			call: 'const otherNames = storage.listFilesSync(dir, "*.jsonl").filter(file => !parseSessionFileName(file));',
			load: "the directory, refreshed",
			near: "await storage.refresh?.({ dirs: [dir] });",
		},
		{
			call: 'const later = storage.listFilesSync(path.dirname(self), "*.jsonl").filter(file => {',
			load: "the file's directory, refreshed",
			near: "await storage.refresh?.({ dirs: [path.dirname(self)] });",
		},
		{
			call: 'if (!(storage instanceof FileSessionStorage)) return storage.listFilesSync(sessionsRoot, "*/*.jsonl").filter(pick);',
			load: "its callers load every path first, each only where the id table cannot answer (findUnlistedSessionContinuation's and resolveWholeSessionId's whole refresh or load of the sessions root)",
		},
		{
			call: "files = storage.listFilesSync(root, pattern);",
			load: "the root, or every path for a two-level pattern, refreshed",
			near: 'await storage.refresh?.(pattern.includes("/") ? undefined : { dirs: [root] });',
		},
		{
			call: "stated.push({ file, stat: storage.statSync(file) });",
			load: "the root, or every path for a two-level pattern, refreshed",
			near: 'await storage.refresh?.(pattern.includes("/") ? undefined : { dirs: [root] });',
		},
		{
			call: ': storage.listFilesSync(sessionsRoot, "*/*.jsonl");',
			load: "every path, refreshed",
			near: "await storage.refresh?.();",
		},
		{
			call: 'localFiles = storage.listFilesSync(localDir, "*.jsonl");',
			load: "the launch directory (and every path without an id table), refreshed or loaded",
			near: "else await storage.load?.({ dirs: wholeFirst ? [localDir, sessionsRoot] : [localDir] });",
		},
	],
	"src/session/session-loader.ts": [
		{
			call: "const statSize = storage.statSync(filePath).size;",
			load: "the file by its key",
			near: "await storage.load?.({ paths: [filePath] });",
		},
		{
			call: "size = storage.statSync(filePath).size;",
			load: "the file by its key",
			near: "await storage.load?.({ paths: [filePath] });",
		},
		{
			call: "streamed = shouldStreamEntries(storage, filePath, storage.statSync(filePath).size);",
			load: "the file by its key",
			near: "await storage.load?.({ paths: [filePath] });",
		},
	],
	"src/session/session-manager.ts": [
		{
			call: "this.#expectedDiskSize = this.#storage.existsSync(next) ? this.#storage.statSync(next).size : null;",
			load: "the parent's sibling copy, loaded by its key after the copies land",
			near: "await this.#storage.load?.({ paths: [next] });",
		},
		{ call: "this.#writer = this.#storage.openWriter(writerFile, {", load: MANAGER_WRITE_GATE },
		{
			call: "this.#expectedDiskSize = this.#storage.existsSync(sessionFile)",
			load: `a failed queued publish of the current file, which the store loaded to queue it; ${MANAGER_SCOPE}`,
		},
		{
			call: "? this.#storage.statSync(sessionFile).size",
			load: `a failed queued publish of the current file, which the store loaded to queue it; ${MANAGER_SCOPE}`,
		},
		{
			call: "if (relocating.copying && this.#storage.existsSync(relocating.source)) return relocating.source;",
			load: `moveTo loads the destination directory, and the source is ${MANAGER_SCOPE}`,
		},
		{
			call: "if (this.#storage.existsSync(relocating.dest)) return relocating.dest;",
			load: `moveTo loads the destination directory, and the source is ${MANAGER_SCOPE}`,
		},
		{
			call: "if (this.#storage.existsSync(relocating.source)) return relocating.source;",
			load: `moveTo loads the destination directory, and the source is ${MANAGER_SCOPE}`,
		},
		{
			call: "if (this.#storage.writeLinesSync) this.#storage.writeLinesSync(targetPath, body.lines, options);",
			load: MANAGER_WRITE_GATE,
			near: "if (this.#waitsForScope(targetPath)) {",
		},
		{
			call: 'else this.#storage.writeTextSync(targetPath, Array.from(body.lines).join(""), options);',
			load: MANAGER_WRITE_GATE,
			near: "if (this.#waitsForScope(targetPath)) {",
		},
		{
			call: "storedSize = this.#storage.statSync(sessionFile).size;",
			load: MANAGER_WRITE_GATE,
			near: "if (this.#sessionFile && this.#waitsForScope(this.#sessionFile)) {",
		},
		{
			call: "transcriptBytes = this.#storage.statSync(filePath).size;",
			load: `the file being loaded: ${MANAGER_SCOPE}`,
		},
		{
			call: "this.#storage.statSync(sessionFile);",
			load: `the current file dropSession deleted, whose delete refreshed it (${MANAGER_SCOPE})`,
		},
		{
			call: "return this.#storage.existsSync(sessionFile);",
			load: "a file the store has not loaded answers false: this manager's writes there wait for its load",
			near: "if (!sessionFile || this.#waitsForStoreScope(sessionFile)) return false;",
		},
		{
			call: "if (storage.existsConfirmedSync) return storage.existsConfirmedSync(sessionFile);",
			load: "a file the store has not loaded answers false: this manager's writes there wait for its load",
			near: "if (!sessionFile || this.#waitsForStoreScope(sessionFile)) return false;",
		},
		{
			call: "return !storage.defersSyncPublish && storage.existsSync(sessionFile);",
			load: "a file the store has not loaded answers false: this manager's writes there wait for its load",
			near: "if (!sessionFile || this.#waitsForStoreScope(sessionFile)) return false;",
		},
		{
			call: 'const files = this.#storage.listAllSync?.() ?? this.#storage.listFilesSync(this.#sessionDir, "*.jsonl");',
			load: "every path, refreshed",
			near: "await this.#storage.refresh?.();",
		},
		{
			// oxlint-disable-next-line no-template-curly-in-string -- literal source line the census matches
			call: "storage.writeTextSync(file, `${serializeTitleSlot({ updatedAt: timestamp })}${JSON.stringify(header)}\\n`);",
			load: "createEmptySessionFile is synchronous by contract: its caller loads the cwd's session directory first; it has no production caller",
		},
	],
	"src/session/session-paths.ts": [
		{
			call: "entries = storage.listDirsSync(sessionsRoot);",
			load: "worktreeSessionDirs refreshes every path before it calls managedWorktreeSessionDirs",
		},
	],
	"src/session/session-transcript-tree.ts": [
		{
			call: "found.push(...storage.listFilesSync(current, pattern));",
			load: "listTranscriptTree's callers load the tree: copyTranscriptTree and moveTranscriptTree refresh both directories, the debug report bundle refreshes every path, removeTemporaryLease loads the lease directory",
		},
		{
			call: "for (const name of storage.listDirsSync(current)) walk(path.join(current, name));",
			load: "listTranscriptTree's callers load the tree: copyTranscriptTree and moveTranscriptTree refresh both directories, the debug report bundle refreshes every path, removeTemporaryLease loads the lease directory",
		},
		{
			call: 'writer ??= storage.openWriter(to, { flags: "w" });',
			load: "copyTranscript loads the destination by its key",
			near: "await storage.load?.({ paths: [to] });",
		},
		{
			call: 'writer ??= storage.openWriter(to, { flags: "w" });',
			load: "copyTranscript loads the destination by its key",
			near: "await storage.load?.({ paths: [to] });",
		},
	],
	"src/session/sub-sessions.ts": [
		{
			call: 'files: storage.listFilesSync(dir, "*.jsonl").map(file => ({ name: path.basename(file), file })),',
			load: "collectSubSessions loads the session's own subdirectory with every level under it before the walk",
		},
	],
	"src/task/output-manager.ts": [
		{
			call: 'for (const transcript of storage.listFilesSync(dir, "*.jsonl")) files.push(path.basename(transcript));',
			load: "the scanned folder, refreshed",
			near: "await storage.refresh?.({ dirs: [dir] });",
		},
	],
};

interface FoundCall {
	file: string;
	line: number;
	call: string;
}

/** Every production call of a synchronous storage method, by file. */
function scanSyncCalls(): Map<string, FoundCall[]> {
	const found = new Map<string, FoundCall[]>();
	for (const relative of new Bun.Glob("src/**/*.ts").scanSync({ cwd: PACKAGE_ROOT })) {
		const file = relative.split(path.sep).join("/");
		if (IMPLEMENTATIONS[file]) continue;
		const lines = fs.readFileSync(path.join(PACKAGE_ROOT, relative), "utf8").split("\n");
		lines.forEach((text, index) => {
			const call = text.trim();
			if (call.startsWith("*") || call.startsWith("//") || call.startsWith("/*")) return;
			if (!SYNC_CALL.test(call) || NODE_FS_CALL.test(call)) return;
			const calls = found.get(file) ?? [];
			calls.push({ file, line: index + 1, call });
			found.set(file, calls);
		});
	}
	return found;
}

describe("the census of synchronous session-store calls", () => {
	const found = scanSyncCalls();

	it("lists every production call with the load that comes before it, and no call that is gone", () => {
		const unlisted: string[] = [];
		const gone: string[] = [];
		for (const file of new Set([...found.keys(), ...Object.keys(CENSUS)])) {
			const listed = (CENSUS[file] ?? []).map(entry => entry.call);
			const calls = (found.get(file) ?? []).map(call => call.call);
			const remaining = [...listed];
			for (const call of calls) {
				const index = remaining.indexOf(call);
				if (index === -1) unlisted.push(`${file}: ${call}`);
				else remaining.splice(index, 1);
			}
			for (const call of remaining) gone.push(`${file}: ${call}`);
		}
		expect({ unlisted, gone }).toEqual({ unlisted: [], gone: [] });
	});

	it("finds each load a call names in its own function within the lines around the call", () => {
		const missing: string[] = [];
		for (const [file, entries] of Object.entries(CENSUS)) {
			const lines = fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8").split("\n");
			const calls = found.get(file) ?? [];
			for (const entry of entries) {
				if (!entry.near) continue;
				for (const call of calls.filter(candidate => candidate.call === entry.call)) {
					const around = lines.slice(Math.max(0, call.line - 1 - NEAR_BEFORE), call.line + NEAR_AFTER).join("\n");
					if (!around.includes(entry.near)) missing.push(`${file}:${call.line}: ${entry.near}`);
				}
			}
		}
		expect(missing).toEqual([]);
	});
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Each path, on a store loaded only at the launch directory
// ---------------------------------------------------------------------------------------------------------------

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
type Backend = "sqlite" | "postgres" | "postgres-no-c" | "mysql" | "redis";
const BACKENDS: Backend[] = [
	"sqlite",
	...(POSTGRES_URL ? (["postgres", "postgres-no-c"] as const) : []),
	...(MYSQL_URL ? (["mysql"] as const) : []),
	...(REDIS_URL ? (["redis"] as const) : []),
];

const ROLE_ID = "01a1f900-0000-7000-8000-0000000000a1";
const OTHER_ID = "02b2fa00-0000-7000-8000-0000000000b2";
const DRAFT_ID = "03c3fb00-0000-7000-8000-0000000000c3";
const CHILD_ID = "04d4fc00-0000-7000-8000-0000000000d4";
/** Short lease timings: a heartbeat every half second, an expiry in three. */
const SHORT_LEASE = { expiryMs: 3000, heartbeatMs: 500 };

function sessionText(id: string, cwd: string, marker: string, turns = true): string {
	const timestamp = "2026-12-05T00:00:00.500Z";
	const lines: unknown[] = [{ type: "session", version: 3, id, cwd, timestamp }];
	if (turns) {
		lines.push(
			{
				type: "message",
				id: `${marker}u`,
				parentId: null,
				timestamp,
				message: { role: "user", content: marker, timestamp: 1 },
			},
			{
				type: "message",
				id: `${marker}a`,
				parentId: `${marker}u`,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: `${marker} reply` }],
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					api: "anthropic-messages",
					stopReason: "stop",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 2,
				},
			},
		);
	}
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

function assistant(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/** Append a turn to `manager` and wait until storage holds it. */
async function writeTurn(manager: SessionManager, text: string): Promise<void> {
	manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	manager.appendMessage(assistant(`${text} reply`));
	await manager.flush();
}

/** A move prompt no path here may reach: every recorded directory exists. */
async function refuseMovePrompt(): Promise<never> {
	throw new Error("no session here needs a move");
}

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
// A session restores its model only when the model has a key; no path here sends a request.
authStorage.keys.setRuntime("anthropic", "test-key");

interface World {
	backend: Backend;
	home: TempDir;
	roleCwd: string;
	otherCwd: string;
	roleDir: string;
	otherDir: string;
	/** A session of the role's own directory, with a subagent transcript. */
	roleFile: string;
	/** A session of another project's directory, with a subagent transcript. */
	otherFile: string;
	/** A session of another project's directory holding only its header, with a draft. */
	draftFile: string;
	/** The store the paths run on: loaded only at the launch directory, and the default storage. */
	storage: SessionStorage;
	/** Another client's store, to read what the paths stored. */
	checker(): Promise<SessionStorage>;
	db: LeaseDb | undefined;
	/** Each `SessionIndexScopeError` a synchronous call of `storage` threw, caught or not. */
	scopeErrors: string[];
	settings: Settings;
	close(): Promise<void>;
}

/** Record every `SessionIndexScopeError` the store's synchronous methods throw, whether a caller catches it or not. */
function recordScopeErrors(storage: SessionStorage, errors: string[]): void {
	const target = storage as unknown as Record<string, unknown>;
	for (const name of SYNC_METHODS) {
		const original = target[name];
		if (typeof original !== "function") continue;
		target[name] = function (this: unknown, ...args: unknown[]) {
			try {
				return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
			} catch (error) {
				if (error instanceof SessionIndexScopeError) errors.push(`${name} ${String(args[0])}`);
				throw error;
			}
		};
	}
}

async function openWorld(backend: Backend, options: { claims?: boolean } = {}): Promise<World> {
	const home = TempDir.createSync(`@omp-scope-census-${backend}-`);
	const previousAgentDir = getAgentDir();
	const previousStorage = defaultSessionStorage();
	setAgentDir(home.join("agent"));
	const roleCwd = home.join("role-project");
	const otherCwd = home.join("other-project");
	fs.mkdirSync(roleCwd, { recursive: true });
	fs.mkdirSync(otherCwd, { recursive: true });
	let db: LeaseDb | undefined;
	let redis: RedisClient | undefined;
	const prefix = `omp-scope-census:${crypto.randomUUID()}:`;
	let open: (extra?: { claims?: boolean; lease?: typeof SHORT_LEASE }) => Promise<SessionStorage>;
	if (backend === "redis") {
		redis = new RedisClient(REDIS_URL ?? "");
		open = async () => await RedisSessionStorage.create({ client: redis!, prefix });
	} else {
		const adapter: SqlSessionStorageAdapter = backend.startsWith("postgres")
			? "postgres"
			: backend === "mysql"
				? "mysql"
				: "sqlite";
		db = await openLeaseDb(
			adapter,
			adapter === "postgres" ? (POSTGRES_URL ?? "") : adapter === "mysql" ? (MYSQL_URL ?? "") : "sqlite",
		);
		open = async extra => await db!.open({ claims: extra?.claims ?? false, lease: extra?.lease, load: false });
	}
	const writer = await open();
	if (backend === "postgres-no-c") await db!.sql(`DROP INDEX IF EXISTS ${db!.table}_cpath`);
	const roleDir = SessionManager.getDefaultSessionDir(roleCwd, undefined, writer);
	const otherDir = SessionManager.getDefaultSessionDir(otherCwd, undefined, writer);
	const roleFile = path.join(roleDir, `2026-12-05T00-00-00-001Z_${ROLE_ID}.jsonl`);
	const otherFile = path.join(otherDir, `2026-12-05T00-00-00-002Z_${OTHER_ID}.jsonl`);
	const draftFile = path.join(otherDir, `2026-12-05T00-00-00-003Z_${DRAFT_ID}.jsonl`);
	await writer.writeText(roleFile, sessionText(ROLE_ID, roleCwd, "role"));
	await writer.writeText(
		path.join(roleFile.slice(0, -6), "Worker.jsonl"),
		sessionText(CHILD_ID, roleCwd, "rolechild"),
	);
	await writer.writeText(otherFile, sessionText(OTHER_ID, otherCwd, "other"));
	await writer.writeText(path.join(otherFile.slice(0, -6), "Worker.jsonl"), sessionText(CHILD_ID, otherCwd, "child"));
	await writer.writeText(draftFile, sessionText(DRAFT_ID, otherCwd, "draft", false));
	await writer.writeText(path.join(draftFile.slice(0, -6), "draft.txt"), "unfinished prompt");
	await writer.drain();

	const storage = await open({
		claims: options.claims,
		lease: options.claims ? SHORT_LEASE : undefined,
	});
	const scopeErrors: string[] = [];
	recordScopeErrors(storage, scopeErrors);
	// The launch loads its own session directory, and nothing else.
	await storage.load?.({ dirs: [roleDir] });
	setDefaultSessionStorage(storage);
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"async.enabled": false,
		"compaction.enabled": false,
	});
	return {
		backend,
		home,
		roleCwd,
		otherCwd,
		roleDir,
		otherDir,
		roleFile,
		otherFile,
		draftFile,
		storage,
		async checker() {
			const reader = await open();
			await reader.refresh?.();
			return reader;
		},
		db,
		scopeErrors,
		settings,
		async close() {
			await storage.drain().catch(() => undefined);
			setDefaultSessionStorage(previousStorage);
			setAgentDir(previousAgentDir);
			if (db) await db[Symbol.asyncDispose]();
			if (redis) {
				const keys = (await redis.send("KEYS", [`${prefix}*`])) as string[];
				if (keys.length > 0) await redis.send("DEL", keys);
				redis.close();
			}
			home.removeSync();
		},
	};
}

function agentOptions(world: World, cwd: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled anthropic model");
	return {
		cwd,
		agentDir: world.home.join("agent"),
		authStorage,
		modelRegistry,
		settings: world.settings,
		model,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
	};
}

for (const backend of BACKENDS) {
	describe(`each path on a store loaded only at the launch directory (${backend})`, () => {
		let world: World;
		const managers: SessionManager[] = [];
		const sessions: AgentSession[] = [];

		beforeEach(async () => {
			world = await openWorld(backend);
		});
		afterEach(async () => {
			for (const session of sessions.splice(0)) await session.dispose().catch(() => undefined);
			for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
			await world.close();
		});

		async function cli(args: string[]): Promise<SessionManager> {
			const manager = await createSessionManager(parseArgs(args), world.roleCwd, world.settings, refuseMovePrompt);
			if (!manager) throw new Error(`omp ${args.join(" ")} selected no session`);
			managers.push(manager);
			return manager;
		}

		async function stored(file: string | undefined, text: string): Promise<boolean> {
			if (!file) return false;
			const reader = await world.checker();
			return (await reader.exists(file)) && (await reader.readText(file)).includes(text);
		}

		it("a new start", async () => {
			// No session flag selects none: the launch loads its directory, and the SDK creates the session there.
			const selected = await createSessionManager(parseArgs([]), world.roleCwd, world.settings, refuseMovePrompt);
			expect(selected).toBeUndefined();
			const { session } = await createAgentSession(agentOptions(world, world.roleCwd));
			sessions.push(session);
			expect(path.dirname(session.sessionManager.getSessionFile() ?? "")).toBe(world.roleDir);
			await writeTurn(session.sessionManager, "new start");
			expect(await stored(session.sessionManager.getSessionFile(), "new start reply")).toBe(true);
			expect(world.scopeErrors).toEqual([]);
		});

		it("a resume in the role's own directory", async () => {
			const manager = await cli(["--resume", ROLE_ID]);
			expect(manager.getSessionFile()).toBe(world.roleFile);
			await writeTurn(manager, "role resume");
			expect(await stored(world.roleFile, "role resume reply")).toBe(true);
			expect(world.scopeErrors).toEqual([]);
		});

		it("a resume in another project's directory", async () => {
			const manager = await cli(["--resume", OTHER_ID]);
			expect(manager.getSessionFile()).toBe(world.otherFile);
			await writeTurn(manager, "other resume");
			expect(await stored(world.otherFile, "other resume reply")).toBe(true);
			expect(world.scopeErrors).toEqual([]);
		});

		it("--resume <path>", async () => {
			const manager = await cli(["--resume", world.otherFile]);
			expect(manager.getSessionFile()).toBe(world.otherFile);
			await writeTurn(manager, "path resume");
			expect(await stored(world.otherFile, "path resume reply")).toBe(true);
			expect(world.scopeErrors).toEqual([]);
		});

		it("ACP session/load", async () => {
			const launchSettings = await Settings.loadIsolated({ cwd: world.roleCwd, agentDir: world.home.join("agent") });
			const options = agentOptions(world, world.roleCwd);
			const factory = createAcpSessionFactory({
				baseOptions: { ...options, skipPythonPreflight: true, rules: [] },
				settings: launchSettings,
				authStorage,
				modelRegistry,
				parsedArgs: { invalidFlagValues: [] } as never,
				rawArgs: [],
				createSession: createAgentSession,
			});
			const connection = {
				sessionUpdate: async () => {},
				extNotification: async () => {},
				signal: new AbortController().signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const opened: AgentSession[] = [];
			const acp = new AcpAgent(connection, async (cwd, factoryOptions) => {
				const created = await factory(cwd, factoryOptions);
				opened.push(created.session);
				sessions.push(created.session);
				return created;
			});
			try {
				await acp.loadSession({ sessionId: OTHER_ID, cwd: world.otherCwd, mcpServers: [] });
				const session = opened.at(-1);
				if (!session) throw new Error("session/load opened no session");
				expect(session.sessionManager.getSessionFile()).toBe(world.otherFile);
				await writeTurn(session.sessionManager, "acp load");
				expect(await stored(world.otherFile, "acp load reply")).toBe(true);
				expect(world.scopeErrors).toEqual([]);
			} finally {
				launchSettings.cancelPendingSaves();
				AgentStorage.close();
			}
		});

		it("omp --export, with its subagent transcripts", async () => {
			const out = world.home.join("export.html");
			expect(await exportFromFile(world.otherFile, out)).toBe(out);
			expect(fs.statSync(out).size).toBeGreaterThan(0);
			const sub = await collectSubSessions(world.otherFile, {
				includeAdvisors: true,
				includeCompressed: true,
				storage: world.storage,
			});
			expect(Object.keys(sub)).toEqual(["Worker"]);
			expect(world.scopeErrors).toEqual([]);
		});

		it("a branch of a session opened from another project's directory", async () => {
			const manager = await SessionManager.open(world.otherFile, undefined, world.storage, {
				suppressBreadcrumb: true,
			});
			managers.push(manager);
			const branch = manager.createBranchedSession("otheru", { copyArtifacts: false });
			await writeTurn(manager, "on the branch");
			expect(path.dirname(branch ?? "")).toBe(world.otherDir);
			expect(await stored(branch, "on the branch reply")).toBe(true);
			expect(world.scopeErrors).toEqual([]);
		});

		it("a draft of a session from another project that holds only its header", async () => {
			const manager = await SessionManager.open(world.draftFile, undefined, world.storage, {
				suppressBreadcrumb: true,
			});
			managers.push(manager);
			expect(await manager.consumeDraft()).toBe("unfinished prompt");
			const reader = await world.checker();
			expect(await reader.exists(path.join(world.draftFile.slice(0, -6), "draft.txt"))).toBe(false);
			expect(world.scopeErrors).toEqual([]);
		});

		it("a session of another project that holds only its header, opened and closed without a turn", async () => {
			// No write and no export: the first synchronous calls are isSessionOnDisk and close's own checks of the file
			// and of its draft in the session's subdirectory.
			const manager = await SessionManager.open(world.draftFile, undefined, world.storage, {
				suppressBreadcrumb: true,
			});
			const onDisk = manager.isSessionOnDisk();
			await manager.close();
			const reader = await world.checker();
			expect(onDisk).toBe(true);
			expect(await reader.exists(world.draftFile)).toBe(true);
			expect(await reader.exists(path.join(world.draftFile.slice(0, -6), "draft.txt"))).toBe(true);
			expect(world.scopeErrors).toEqual([]);
		});

		for (const fileGone of [false, true]) {
			it(`a draft saved in a new session where the launch loaded nothing, then closed${fileGone ? " after another store deleted the session file" : ""}`, async () => {
				// saveDraft writes the header and arms close's cleanup, whose checks of the session file and of the
				// draft in its own subdirectory then run on a directory the store never loaded.
				const draftDir = world.home.join("agent", "elsewhere", "sessions");
				const manager = SessionManager.create(world.otherCwd, draftDir, world.storage);
				managers.push(manager);
				await manager.saveDraft("draft text");
				const sessionFile = manager.getSessionFile()!;
				const draft = path.join(sessionFile.slice(0, -6), "draft.txt");
				if (fileGone) {
					const other = await world.checker();
					await other.unlink(sessionFile);
					await other.drain();
				}
				await manager.close();
				const reader = await world.checker();
				expect(await reader.exists(draft)).toBe(true);
				if (!fileGone) expect(await reader.exists(sessionFile)).toBe(true);
				expect(world.scopeErrors).toEqual([]);
			});
		}

		it("a security scan's session, created in a directory the launch did not load and passed to the SDK", async () => {
			// As the security coordinator does: SessionManager.create(cwd, <store.projectDirectory>/sessions).
			const scanDir = world.home.join("agent", "security", "project-key", "sessions");
			const manager = SessionManager.create(world.roleCwd, scanDir);
			const { session } = await createAgentSession({
				...agentOptions(world, world.roleCwd),
				sessionManager: manager,
			});
			sessions.push(session);
			await writeTurn(session.sessionManager, "scan");
			expect(await stored(session.sessionManager.getSessionFile(), "scan reply")).toBe(true);
			expect(world.scopeErrors).toEqual([]);
		});

		it("the picker's listings", async () => {
			const listing = await SessionManager.listForPicker(world.roleCwd, world.roleDir, world.storage, "directory");
			const folder = (await listing.complete).map(session => session.path);
			const all = (await SessionManager.listAll(world.storage)).map(session => session.path);
			expect(folder).toContain(world.roleFile);
			expect(all).toEqual(expect.arrayContaining([world.roleFile, world.otherFile]));
			expect(world.scopeErrors).toEqual([]);
		});
	});
}

for (const backend of BACKENDS.filter(candidate => candidate !== "sqlite" && candidate !== "redis")) {
	describe(`a lease takeover on a store loaded only at the launch directory (${backend})`, () => {
		it("moves a session of another project's directory to a sibling there, and writes it", async () => {
			const world = await openWorld(backend, { claims: true });
			try {
				const manager = await SessionManager.open(world.otherFile, undefined, world.storage, {
					suppressBreadcrumb: true,
				});
				try {
					const movedOff = Promise.withResolvers<void>();
					manager.onPersistenceNotice(notice => {
						if (notice.reason === "open-elsewhere") movedOff.resolve();
					});
					await manager.claimOpenedSession();
					await writeTurn(manager, "before the takeover");
					// Another holder takes the lease; the manager's next heartbeat finds it and moves the session off.
					await world.db!.sql(
						`UPDATE ${world.db!.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`,
						[OTHER_ID],
					);
					await movedOff.promise;
					const sibling = manager.getSessionFile();
					expect(manager.getSessionId()).not.toBe(OTHER_ID);
					expect(path.dirname(sibling ?? "")).toBe(world.otherDir);
					await writeTurn(manager, "after the takeover");
					const reader = await world.checker();
					expect(await reader.readText(sibling!)).toContain("after the takeover reply");
					expect(world.scopeErrors).toEqual([]);
				} finally {
					await manager.close().catch(() => undefined);
				}
			} finally {
				await world.close();
			}
		}, 30_000);
	});
}

describe("omp gc --blobs on a store that loaded nothing (sqlite)", () => {
	const originalAgentDir = getAgentDir();
	const savedEnv = { storage: process.env.OMP_SESSION_STORAGE, dsn: process.env.OMP_SESSION_SQL_DSN_FILE };
	let home: TempDir;
	const clients: SQL[] = [];
	beforeEach(() => {
		home = TempDir.createSync("@omp-scope-census-gc-");
		setAgentDir(home.join("agent"));
	});
	afterEach(async () => {
		setAgentDir(originalAgentDir);
		if (savedEnv.storage === undefined) delete process.env.OMP_SESSION_STORAGE;
		else process.env.OMP_SESSION_STORAGE = savedEnv.storage;
		if (savedEnv.dsn === undefined) delete process.env.OMP_SESSION_SQL_DSN_FILE;
		else process.env.OMP_SESSION_SQL_DSN_FILE = savedEnv.dsn;
		for (const client of clients.splice(0)) await client.end().catch(() => undefined);
		home.removeSync();
	});

	it("keeps the blob a session outside the launch directory names", async () => {
		const db = home.join("sessions.db");
		const client = new SQL(`sqlite://${db}`);
		clients.push(client);
		const writer = await SqlSessionStorage.create({ client });
		const kept = Buffer.from("kept blob bytes");
		const dropped = Buffer.from("unreferenced blob bytes");
		const keptHash = crypto.createHash("sha256").update(kept).digest("hex");
		const droppedHash = crypto.createHash("sha256").update(dropped).digest("hex");
		const blobs = getBlobsDir(home.join("agent"));
		fs.mkdirSync(blobs, { recursive: true });
		const old = new Date(Date.now() - 3_600_000);
		for (const [hash, bytes] of [
			[keptHash, kept],
			[droppedHash, dropped],
		] as const) {
			fs.writeFileSync(path.join(blobs, hash), bytes);
			fs.utimesSync(path.join(blobs, hash), old, old);
		}
		const otherCwd = home.join("other-project");
		fs.mkdirSync(otherCwd, { recursive: true });
		const otherDir = SessionManager.getDefaultSessionDir(otherCwd, undefined, writer);
		await writer.writeText(
			path.join(otherDir, `2026-12-05T00-00-00-002Z_${OTHER_ID}.jsonl`),
			sessionText(OTHER_ID, otherCwd, `see blob:sha256:${keptHash}`),
		);
		await writer.drain();
		const dsnFile = home.join("dsn");
		fs.writeFileSync(dsnFile, `sqlite://${db}\n`);
		process.env.OMP_SESSION_STORAGE = "sql";
		process.env.OMP_SESSION_SQL_DSN_FILE = dsnFile;
		const gc = await runGcCommand({ flags: { blobs: true, json: true, agentDir: home.join("agent") } });
		expect({ wouldDelete: gc.blobs?.wouldDelete, errors: gc.blobs?.errors }).toEqual({ wouldDelete: 1, errors: [] });
		expect(fs.existsSync(path.join(blobs, keptHash))).toBe(true);
	});
});
