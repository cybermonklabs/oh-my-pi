/**
 * A debug report bundles the current session's transcript and its subagents'
 * transcripts. Under `session.storage: sql` those transcripts are rows and the
 * session's artifacts directory holds only tool artifacts, so the bundle must
 * read the transcripts through the session storage and the artifacts from
 * disk.
 *
 * Clearing the artifact cache removes old tool artifacts only. Under
 * `session.storage: file` the project directories hold the transcripts
 * themselves, so the clear must never remove a transcript, a transcript
 * sidecar (tombstone, backup, staging file), or a whole session directory.
 */
import { SQL } from "bun";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DebugTools } from "@oh-my-pi/pi-coding-agent/debug";
import {
	clearArtifactCache,
	createReportBundle,
	getArtifactCacheStats,
} from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getConfigRootDir, getReportsDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { openTestSqlClient } from "../helpers/sql-session-storage";
import { paddedTranscript, raceAfterFirstChunk } from "../session/chunked-read-race";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "../session/sql-session-lease-fixture";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalXdgStateHome = process.env.XDG_STATE_HOME;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");
const previous = defaultSessionStorage();
const clients: SQL[] = [];
let cleanupRoot: string | undefined;

afterEach(async () => {
	setDefaultSessionStorage(previous);
	vi.restoreAllMocks();
	for (const client of clients.splice(0)) await client.end();
	if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = originalXdgStateHome;
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	if (cleanupRoot) {
		await removeWithRetries(cleanupRoot);
		cleanupRoot = undefined;
	}
});

const backends: Array<[string, () => Promise<SessionStorage>]> = [
	["file", async () => new FileSessionStorage()],
	["sql", openSql],
];

async function openSql(): Promise<SessionStorage> {
	const client = new SQL("sqlite::memory:");
	clients.push(client);
	return SqlSessionStorage.create({ client });
}

/** A temp root whose state dir receives the report archive. */
async function reportRoot(): Promise<string> {
	cleanupRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-report-storage-"));
	const xdgStateHome = path.join(cleanupRoot, "state");
	await fs.mkdir(path.join(xdgStateHome, "omp"), { recursive: true });
	process.env.XDG_STATE_HOME = xdgStateHome;
	setAgentDir(fallbackAgentDir);
	return cleanupRoot;
}

async function archiveTexts(archivePath: string): Promise<Map<string, string>> {
	const members = await new Bun.Archive(await Bun.file(archivePath).bytes()).files();
	const texts = new Map<string, string>();
	for (const [name, file] of members) texts.set(name, await file.text());
	return texts;
}

describe("debug report bundle over the session storage", () => {
	it.each(backends)("bundles the transcript tree the %s storage holds", async (_name, open) => {
		const root = await reportRoot();
		const storage = await open();
		setDefaultSessionStorage(storage);
		const projectDir = path.join(root, "sessions", "project");
		const sessionFile = path.join(projectDir, "2026-11-02T00-00-00_CURRENT.jsonl");
		const artifactsDir = sessionFile.slice(0, -6);
		await storage.writeText(sessionFile, '{"type":"session","id":"CURRENT"}\n');
		await storage.writeText(path.join(artifactsDir, "SubTask.jsonl"), '{"type":"session","id":"SubTask"}\n');
		await storage.writeText(
			path.join(artifactsDir, "SubTask", "SubTask.Nested.jsonl"),
			'{"type":"session","id":"Nested"}\n',
		);
		await Bun.write(path.join(artifactsDir, "1.bash.log"), "tool output");
		const otherSecret = `other-session-${crypto.randomUUID()}`;
		await storage.writeText(
			path.join(projectDir, "2026-11-01T00-00-00_OTHER.jsonl"),
			`{"secret":"${otherSecret}"}\n`,
		);

		const result = await createReportBundle({ sessionFile });
		const texts = await archiveTexts(result.path);
		await fs.rm(result.path, { force: true });

		expect(texts.get("session.jsonl")).toBe('{"type":"session","id":"CURRENT"}\n');
		expect(texts.get("artifacts/SubTask.jsonl")).toBe('{"type":"session","id":"SubTask"}\n');
		expect(texts.get("artifacts/SubTask/SubTask.Nested.jsonl")).toBe('{"type":"session","id":"Nested"}\n');
		expect(texts.get("artifacts/1.bash.log")).toBe("tool output");
		expect([...texts.values()].some(text => text.includes(otherSecret))).toBe(false);
	});

	it("reads the viewed session from its own store when the default store is another one", async () => {
		const root = await reportRoot();
		setDefaultSessionStorage(new FileSessionStorage());
		const manager = SessionManager.create(root, path.join(root, "sessions"), await openSql());
		manager.appendMessage({ role: "user", content: "question in the session's store", timestamp: 1 });
		await manager.ensureOnDisk();
		await manager.flush();
		const sessionFile = manager.getSessionFile()!;
		await manager
			.getStorage()
			.writeText(path.join(sessionFile.slice(0, -6), "SubTask.jsonl"), '{"type":"session","id":"SubTask"}\n');
		const tools = new DebugTools(createInteractiveModeContext({ sessionManager: manager }));
		try {
			for (const tool of ["dump", "memory"] as const) {
				await tools.run(tool);
				const [report, ...others] = await fs.readdir(getReportsDir());
				expect(others).toEqual([]);
				const texts = await archiveTexts(path.join(getReportsDir(), report));
				await fs.rm(path.join(getReportsDir(), report));
				expect(texts.get("session.jsonl")).toContain("question in the session's store");
				expect(texts.get("artifacts/SubTask.jsonl")).toBe('{"type":"session","id":"SubTask"}\n');
			}
		} finally {
			await manager.close();
		}
	});

	it("bundles supported relative-key children without loading unrelated session rows", async () => {
		const root = await reportRoot();
		const databasePath = path.join(root, "sessions.db");
		const writerClient = openTestSqlClient(`sqlite:${databasePath}`);
		clients.push(writerClient);
		const writer = await SqlSessionStorage.create({ client: writerClient });
		const project = path.join(root, "project");
		await fs.mkdir(project);
		const cwd = process.cwd();
		process.chdir(project);
		try {
			const here = process.cwd();
			const sessionFile = `.${path.sep}n.jsonl`;
			const children = new Map([
				[`.${path.sep}n${path.sep}Own.jsonl`, '{"type":"session","id":"Own"}\n'],
				[path.join(here, "n", "Abs.jsonl"), '{"type":"session","id":"Abs"}\n'],
				[`n${path.sep}Plain.jsonl`, '{"type":"session","id":"Plain"}\n'],
				[`.${path.sep}n${path.sep}Own${path.sep}Nested.jsonl`, '{"type":"session","id":"Nested"}\n'],
			]);
			const unrelated = path.join(here, "other.jsonl");
			const unrelatedChild = path.join(here, "other", "Child.jsonl");
			const excluded = `${here}${path.sep}odd${path.sep}..${path.sep}n${path.sep}Excluded.jsonl`;
			const escaping = `.${path.sep}n${path.sep}..${path.sep}m${path.sep}Escaping.jsonl`;
			const unlistable =
				path.sep === "/"
					? [
							`.${path.sep}n${path.sep}local\\copied.jsonl`,
							`.${path.sep}n${path.sep}Own${path.sep}local\\..\\escaped.jsonl`,
						]
					: [];
			await writer.writeText(sessionFile, '{"type":"session","id":"RELATIVE"}\n');
			for (const [key, content] of children) await writer.writeText(key, content);
			await writer.writeText(unrelated, '{"type":"session","id":"OTHER"}\n');
			await writer.writeText(unrelatedChild, '{"type":"session","id":"OTHER-CHILD"}\n');
			await writer.writeText(excluded, '{"type":"session","id":"Excluded"}\n');
			await writer.writeText(escaping, '{"type":"session","id":"Escaping"}\n');
			for (const key of unlistable) await writer.writeText(key, '{"type":"session","id":"UNLISTABLE"}\n');
			await Bun.write(path.join(here, "n", "Own", "1.bash.log"), "nested tool output");
			await writer.drain();
			const readerClient = openTestSqlClient(`sqlite:${databasePath}`);
			clients.push(readerClient);
			const loadedPaths: string[] = [];
			const client: SqlSessionStorageClient = {
				options: readerClient.options,
				async unsafe(query, values) {
					const result = await readerClient.unsafe(query, values);
					if (query.startsWith("SELECT path, mtime_ms, byte_len FROM ")) {
						for (const row of result) loadedPaths.push(String(row.path));
					}
					return result;
				},
				transaction: callback => readerClient.transaction(callback),
			};
			const reader = await SqlSessionStorage.create({ client });
			const result = await createReportBundle({ sessionFile, storage: reader });
			const texts = await archiveTexts(result.path);
			await fs.rm(result.path, { force: true });

			expect({
				session: texts.get("session.jsonl"),
				own: texts.get("artifacts/Own.jsonl"),
				absolute: texts.get("artifacts/Abs.jsonl"),
				plain: texts.get("artifacts/Plain.jsonl"),
				nested: texts.get("artifacts/Own/Nested.jsonl"),
				tool: texts.get("artifacts/Own/1.bash.log"),
			}).toEqual({
				session: '{"type":"session","id":"RELATIVE"}\n',
				own: '{"type":"session","id":"Own"}\n',
				absolute: '{"type":"session","id":"Abs"}\n',
				plain: '{"type":"session","id":"Plain"}\n',
				nested: '{"type":"session","id":"Nested"}\n',
				tool: "nested tool output",
			});
			expect(new Set(loadedPaths)).toEqual(new Set([sessionFile, ...children.keys(), escaping, ...unlistable]));
			expect(reader.isLoaded(unrelated)).toBe(false);
			expect(reader.isLoaded(unrelatedChild)).toBe(false);
			expect(reader.isLoaded(excluded)).toBe(false);
			expect(texts.has("artifacts/Excluded.jsonl")).toBe(false);
			expect([...texts.values()].some(text => text.includes('"id":"Escaping"'))).toBe(false);
			expect([...texts.values()].some(text => text.includes('"id":"UNLISTABLE"'))).toBe(false);
			await reader.refresh({ paths: [excluded] });
			expect(reader.isLoaded(excluded)).toBe(true);
			loadedPaths.length = 0;
			const warmResult = await createReportBundle({ sessionFile, storage: reader });
			const warmTexts = await archiveTexts(warmResult.path);
			await fs.rm(warmResult.path, { force: true });
			const coldTree = [...texts].filter(([name]) => name === "session.jsonl" || name.startsWith("artifacts/"));
			const warmTree = [...warmTexts].filter(([name]) => name === "session.jsonl" || name.startsWith("artifacts/"));
			expect(new Map(warmTree)).toEqual(new Map(coldTree));
			expect(warmTexts.has("artifacts/Excluded.jsonl")).toBe(false);
			expect([...warmTexts.values()].some(text => text.includes('"id":"Escaping"'))).toBe(false);
			expect([...warmTexts.values()].some(text => text.includes('"id":"UNLISTABLE"'))).toBe(false);
			expect(new Set(loadedPaths)).toEqual(new Set([sessionFile, ...children.keys(), escaping, ...unlistable]));
			expect(reader.isLoaded(excluded)).toBe(true);
		} finally {
			process.chdir(cwd);
		}
	});

	it("loads only the requested session file and complete tree from another sql client", async () => {
		const root = await reportRoot();
		const databasePath = path.join(root, "sessions.db");
		const writerClient = openTestSqlClient(`sqlite:${databasePath}`);
		clients.push(writerClient);
		const writer = await SqlSessionStorage.create({ client: writerClient });
		const sessionFile = path.join(root, "elsewhere", "2026-11-02T00-00-00_CURRENT.jsonl");
		const artifactsDir = sessionFile.slice(0, -6);
		await writer.writeText(sessionFile, '{"type":"session","id":"CURRENT"}\n');
		await writer.writeText(path.join(artifactsDir, "SubTask.jsonl"), '{"type":"session","id":"SubTask"}\n');
		await writer.writeText(
			path.join(artifactsDir, "SubTask", "SubTask.Nested.jsonl"),
			'{"type":"session","id":"Nested"}\n',
		);
		const unrelated = path.join(root, "elsewhere", "other.jsonl");
		await writer.writeText(unrelated, '{"type":"session","id":"OTHER"}\n');
		const unrelatedTree = path.join(root, "elsewhere", "other", "Child.jsonl");
		await writer.writeText(unrelatedTree, '{"type":"session","id":"OTHER-CHILD"}\n');
		await Bun.write(path.join(artifactsDir, "SubTask", "2.bash.log"), "nested tool output");
		await writer.drain();
		const readerClient = openTestSqlClient(`sqlite:${databasePath}`);
		clients.push(readerClient);
		const loadedPaths: string[] = [];
		const client: SqlSessionStorageClient = {
			options: readerClient.options,
			async unsafe(query, values) {
				const result = await readerClient.unsafe(query, values);
				if (query.startsWith("SELECT path, mtime_ms, byte_len FROM ")) {
					for (const row of result) loadedPaths.push(String(row.path));
				}
				return result;
			},
			transaction: callback => readerClient.transaction(callback),
		};
		const reader = await SqlSessionStorage.create({ client });
		const refresh = spyOn(reader, "refresh");

		const result = await createReportBundle({ sessionFile, storage: reader });
		const texts = await archiveTexts(result.path);
		await fs.rm(result.path, { force: true });

		expect({
			session: texts.get("session.jsonl"),
			child: texts.get("artifacts/SubTask.jsonl"),
			nested: texts.get("artifacts/SubTask/SubTask.Nested.jsonl"),
			tool: texts.get("artifacts/SubTask/2.bash.log"),
		}).toEqual({
			session: '{"type":"session","id":"CURRENT"}\n',
			child: '{"type":"session","id":"SubTask"}\n',
			nested: '{"type":"session","id":"Nested"}\n',
			tool: "nested tool output",
		});
		expect(refresh.mock.calls.filter(([scope]) => scope === undefined)).toEqual([]);
		expect(reader.isLoaded(unrelated)).toBe(false);
		expect(reader.isLoaded(unrelatedTree)).toBe(false);
		expect(reader.isLoaded(sessionFile)).toBe(true);
		expect(reader.isLoaded(path.join(artifactsDir, "SubTask", "SubTask.Nested.jsonl"))).toBe(true);
		expect(loadedPaths).toContain(sessionFile);
		expect(loadedPaths).toContain(path.join(artifactsDir, "SubTask", "SubTask.Nested.jsonl"));
		expect(loadedPaths).not.toContain(unrelated);
		expect(loadedPaths).not.toContain(unrelatedTree);
	});

	it.each(backends)(
		"clears the tool outputs of sessions unused for the given days, by the times the %s storage holds, and keeps every transcript",
		async (name, open) => {
			const root = await reportRoot();
			const storage = await open();
			setDefaultSessionStorage(storage);
			const sessionsDir = path.join(root, "sessions");
			const sessionFile = path.join(sessionsDir, "project", "2026-09-01T00-00-00_OLD.jsonl");
			const artifactsDir = sessionFile.slice(0, -6);
			const recentSessionFile = path.join(sessionsDir, "project", "2026-10-01T00-00-00_NEW.jsonl");
			const recentArtifactsDir = recentSessionFile.slice(0, -6);
			const transcripts = new Map([
				[sessionFile, '{"type":"session","id":"OLD"}\n'],
				[path.join(artifactsDir, "Sub.jsonl"), '{"type":"session","id":"Sub"}\n'],
				[path.join(artifactsDir, "Sub", "Sub.Nested.jsonl"), '{"type":"session","id":"Nested"}\n'],
				[path.join(artifactsDir, "gone.jsonl"), '{"type":"session","id":"Gone"}\n'],
				[recentSessionFile, '{"type":"session","id":"NEW"}\n'],
			]);
			for (const [file, content] of transcripts) await storage.writeText(file, content);
			await storage.drain?.();
			const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
			if (name === "sql") {
				const client = clients.at(-1)!;
				await client.unsafe(`UPDATE omp_session_files SET mtime_ms = ? WHERE path != ?`, [
					fortyDaysAgo.getTime(),
					recentSessionFile,
				]);
				await storage.refresh?.();
			}
			// Transcript sidecars are local files in every mode.
			const sidecars = [
				path.join(artifactsDir, "Sub.jsonl.tombstone"),
				path.join(artifactsDir, "Sub.jsonl.bak"),
				path.join(artifactsDir, ".Sub.jsonl.0123456789abcdef.tmp"),
			];
			for (const sidecar of sidecars) await Bun.write(sidecar, "sidecar");
			const oldArtifacts = [
				path.join(artifactsDir, "1.bash.log"),
				path.join(artifactsDir, "Sub", "2.read.log"),
				path.join(artifactsDir, "gone", "3.bash.log"),
			];
			const recentArtifact = path.join(recentArtifactsDir, "5.bash.log");
			const artifacts = [...oldArtifacts, recentArtifact];
			for (const artifact of artifacts) await Bun.write(artifact, "old tool output");
			// Only the transcript's own time, which the storage holds, tells that the recent session was used.
			for (const entry of await fs.readdir(sessionsDir, { recursive: true })) {
				await fs.utimes(path.join(sessionsDir, entry), fortyDaysAgo, fortyDaysAgo);
			}
			const now = new Date();
			if (name === "file") await fs.utimes(recentSessionFile, now, now);

			const stats = await getArtifactCacheStats(sessionsDir);
			expect(stats.count).toBe(artifacts.length);
			expect(stats.totalSize).toBe(artifacts.length * "old tool output".length);
			const removed = await clearArtifactCache(sessionsDir, 30);

			expect(removed).toEqual({ removed: oldArtifacts.length });
			for (const [file, content] of transcripts) expect(await storage.readText(file)).toBe(content);
			for (const sidecar of sidecars) expect(await Bun.file(sidecar).text()).toBe("sidecar");
			expect(await Bun.file(recentArtifact).text()).toBe("old tool output");
			for (const artifact of oldArtifacts) expect(await Bun.file(artifact).exists()).toBe(false);
			// A subagent spill-root directory the clear emptied goes too.
			const goneExists = await fs.stat(path.join(artifactsDir, "gone")).then(
				() => true,
				() => false,
			);
			expect(goneExists).toBe(false);
		},
	);

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`bundles one body of a subagent transcript another store rewrites after the first chunk (${adapter})`,
			async () => {
				// If this regresses, a debug report of a SQL session whose subagent transcript another process
				// is rewriting silently leaves that transcript out of the bundle.
				const root = await reportRoot();
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = path.join(root, "sessions", "project", "2026-11-02T00-00-00_CURRENT.jsonl");
				const subagent = path.join(sessionFile.slice(0, -6), "SubTask.jsonl");
				const before = paddedTranscript("SubTask", "work", "a", 3);
				const after = paddedTranscript("SubTask", "work", "b", 3);
				const holder = await db.open({ lease: STILL });
				await holder.writeText(sessionFile, '{"type":"session","id":"CURRENT"}\n');
				await holder.writeLinesAtomic(subagent, before);
				await holder.drain();
				const reader = await db.open({ lease: STILL });
				const race = raceAfterFirstChunk(reader, subagent, async () => {
					await holder.writeLinesAtomic(subagent, after, { expectedSize: holder.statSync(subagent).size });
					await holder.drain();
				});

				const result = await createReportBundle({ sessionFile, storage: reader });
				const texts = await archiveTexts(result.path);
				await fs.rm(result.path, { force: true });

				const bundled = texts.get("artifacts/SubTask.jsonl");
				const outcome =
					bundled === undefined
						? "left out"
						: bundled === before.join("")
							? "old body"
							: bundled === after.join("")
								? "new body"
								: "a mix";
				expect(race.ran).toBe(true);
				expect(["old body", "new body"]).toContain(outcome);
			},
			120_000,
		);
	}
});
