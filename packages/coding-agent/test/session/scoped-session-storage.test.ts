import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	findSessionFiles,
	listAllSessions,
	listAllSessionsForPicker,
	resolveExplicitSessionId,
	resolveResumeTarget,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	SessionIndexScopeError,
	type SessionStorageScope,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getProjectDir, getSessionsDir, isEnoent, setProjectDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { bareSessionOptions } from "../helpers/sdk-bare-session";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const dirs = useTempAgentDir("omp-scoped-storage-");
const clients: SQL[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
	for (const release of releases.splice(0)) release();
	await Promise.all(clients.splice(0).map(client => client.end()));
});

const timestamp = "2026-12-01T00:00:00.000Z";
const localId = "019e84ed-b4cc-7000-9c87-5afe6df992c1";
const peerId = "019e84ed-b4cc-7000-9c87-5afe6df992c2";

function sessionBody(id: string, prompt: string, continuationOf?: string): string {
	return `${serializeTitleSlot({ title: prompt, source: "user", updatedAt: timestamp })}${JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp,
		cwd: dirs.cwd,
		continuationOf,
	})}\n${JSON.stringify({
		type: "message",
		id: "user",
		parentId: null,
		timestamp,
		message: { role: "user", content: prompt, timestamp: 1 },
	})}\n`;
}

interface IndexObservation {
	kind: "metadata" | "keys";
	paths: string[];
	representedContentBytes: number;
}

interface SqlGate {
	started: PromiseWithResolvers<void>;
	release: PromiseWithResolvers<void>;
}

/** A real SQLite store; the gate holds an already-read snapshot, not a fabricated result. */
async function fixture() {
	const raw = new SQL("sqlite::memory:");
	clients.push(raw);
	await raw.unsafe(
		"CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT)",
	);
	const observations: IndexObservation[] = [];
	const statements: string[] = [];
	let hold: SqlGate | undefined;
	let holdKeys: SqlGate | undefined;
	let holdPublish: SqlGate | undefined;
	const client: SqlSessionStorageClient = {
		options: raw.options,
		async unsafe(query, values) {
			statements.push(query);
			if (holdPublish && query.startsWith("INSERT INTO omp_session_files")) {
				const gate = holdPublish;
				holdPublish = undefined;
				gate.started.resolve();
				await gate.release.promise;
			}
			const result = await raw.unsafe(query, values);
			if (query.startsWith("SELECT path")) {
				const rows = result as Array<{ path: string; byte_len?: number }>;
				observations.push({
					kind: query.startsWith("SELECT path,") ? "metadata" : "keys",
					paths: rows.map(row => row.path),
					representedContentBytes: rows.reduce((sum, row) => sum + Number(row.byte_len ?? 0), 0),
				});
				const metadata = query.startsWith("SELECT path,");
				const gate = metadata ? hold : holdKeys;
				if (gate) {
					if (metadata) hold = undefined;
					else holdKeys = undefined;
					gate.started.resolve();
					await gate.release.promise;
				}
			}
			return result;
		},
		transaction: callback => raw.transaction(transaction => callback(transaction)),
	};
	return {
		raw,
		observations,
		statements,
		open: () => SqlSessionStorage.create({ client, createTable: false }),
		async seed(file: string, content: string, mtimeMs = 1) {
			await raw.unsafe("INSERT OR REPLACE INTO omp_session_files(path, content, mtime_ms) VALUES (?, ?, ?)", [
				file,
				content,
				mtimeMs,
			]);
		},
		holdNextIndexRead() {
			const gate = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			hold = gate;
			releases.push(() => gate.release.resolve());
			return gate;
		},
		holdNextKeyRead() {
			const gate = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			holdKeys = gate;
			releases.push(() => gate.release.resolve());
			return gate;
		},
		holdNextPublish() {
			const gate = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			holdPublish = gate;
			releases.push(() => gate.release.resolve());
			return gate;
		},
	};
}

describe("scoped session storage", () => {
	it("opens and appends through the SDK without loading another project's metadata; global listings stay complete", async () => {
		const db = await fixture();
		const root = getSessionsDir();
		const localDir = path.join(root, "project");
		const local = path.join(localDir, "current.jsonl");
		const foreign = path.join(root, "foreign", `2026-12-01T00-00-00-000Z_${peerId}.jsonl`);
		const outside = path.join(dirs.dir, "custom", "outside.jsonl");
		await db.seed(local, sessionBody(localId, "local conversation"));
		await db.seed(foreign, sessionBody(peerId, "foreign conversation"), 2);
		await db.seed(outside, sessionBody("custom", "outside managed buckets"), 3);

		const storage = await db.open();
		expect(db.observations).toEqual([]);
		const manager = await SessionManager.open(local, localDir, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: dirs.cwd,
				agentDir: dirs.dir,
				sessionManager: manager,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				settings: Settings.isolated(),
				toolNames: [],
				rules: [],
			});
			try {
				expect(session.messages).toContainEqual(
					expect.objectContaining({ role: "user", content: "local conversation" }),
				);
				expect(manager.getSessionId()).toBe(localId);
				expect(manager.getEntries()).toContainEqual(
					expect.objectContaining({ message: expect.objectContaining({ content: "local conversation" }) }),
				);
				expect(db.observations.flatMap(read => read.paths).every(file => file === local)).toBe(true);
				expect(() => storage.statSync(foreign)).toThrow(SessionIndexScopeError);
				manager.appendMessage({ role: "user", content: "SDK appended turn", timestamp: 2 });
				await manager.flush();
				const rows = (await db.raw.unsafe("SELECT content FROM omp_session_files WHERE path = ?", [
					local,
				])) as Array<{
					content: string;
				}>;
				expect(rows[0].content).toContain("SDK appended turn");
			} finally {
				await session.dispose();
			}
		} finally {
			await manager.close();
			authStorage.close();
		}

		expect((await SessionManager.listAll(storage)).map(session => session.id).sort()).toEqual(
			[localId, peerId].sort(),
		);
		const picker = await listAllSessionsForPicker(storage, new Set(), root);
		expect((await picker.complete).map(session => session.id).sort()).toEqual([localId, peerId].sort());
		expect(await storage.readText(foreign)).toContain("foreign conversation");
	});

	it("keeps drafts and synchronous branches usable across scoped open, runtime fallback, new sessions and moves", async () => {
		const db = await fixture();
		const source = path.join(dirs.dir, "custom-source", "current.jsonl");
		const neighbor = path.join(dirs.dir, "unrelated", "other.jsonl");
		const original = sessionBody(localId, "retained source turn");
		await db.seed(source, original);
		await db.seed(neighbor, "unrelated durable content\n");
		const storage = await db.open();
		const manager = await SessionManager.open(source, path.dirname(source), storage, { suppressBreadcrumb: true });
		try {
			await manager.saveDraft("draft on scoped storage");
			expect(await manager.consumeDraft()).toBe("draft on scoped storage");
			await manager.setCwdWithoutRelocationAsync(dirs.cwd);
			const branch = manager.createBranchedSession("user");
			await manager.flush();
			expect(branch).not.toBe(source);
			expect(await storage.readText(branch!)).toContain("retained source turn");
			expect(await storage.readText(source)).toBe(original);

			const next = await manager.newSession({ sessionDir: path.join(dirs.dir, "new-bucket") });
			expect(manager.isSessionConfirmedOnDisk()).toBe(true);
			manager.appendMessage({ role: "user", content: "new bucket turn", timestamp: 3 });
			await manager.flush();
			await manager.moveTo(dirs.cwd, path.join(dirs.dir, "moved-bucket"));
			expect(await storage.exists(next!)).toBe(false);
			expect(await storage.readText(manager.getSessionFile()!)).toContain("new bucket turn");
			expect(() => storage.statSync(neighbor)).toThrow(SessionIndexScopeError);
			expect(await storage.readText(neighbor)).toBe("unrelated durable content\n");
		} finally {
			await manager.close();
		}
	});

	it("throws for unknown synchronous reads and writes instead of reporting absence or replacing an unseen session", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "scope", "existing.jsonl");
		const missing = path.join(dirs.dir, "scope", "missing.jsonl");
		await db.seed(file, "durable unseen content\n");
		const storage = await db.open();
		for (const operation of [
			() => storage.existsSync(file),
			() => storage.existsConfirmedSync(file),
			() => storage.statSync(file),
			() => storage.listFilesSync(path.dirname(file), "*.jsonl"),
			() => storage.writeTextSync(file, "would erase unseen content\n"),
			() => storage.openWriter(file, { flags: "w" }),
		])
			expect(operation).toThrow(SessionIndexScopeError);
		expect(await storage.readText(file)).toBe("durable unseen content\n");
		expect(db.observations.map(read => read.kind)).toEqual(["metadata"]);
		expect(storage.statSync(file).size).toBe(Buffer.byteLength("durable unseen content\n"));
		expect(() => storage.existsSync(missing)).toThrow(SessionIndexScopeError);
		expect(() => storage.listFilesSync(path.dirname(file), "*.jsonl")).toThrow(SessionIndexScopeError);
		expect(await storage.exists(missing)).toBe(false);
		expect(storage.existsSync(missing)).toBe(false);
		await storage.writeTextAtomic(missing, "new observed path\n", { expectedSize: null });
		expect(await storage.readText(missing)).toBe("new observed path\n");
	});

	it("preserves relative, dot-segment, repeated-separator and trailing-separator keys without reading unrelated metadata", async () => {
		const db = await fixture();
		const directory = path.join(dirs.dir, "aliases");
		const child = path.join(directory, "child");
		const canonical = path.join(directory, "canonical.jsonl");
		const relative = path.relative(process.cwd(), path.join(directory, "relative.jsonl"));
		const dotted = `${child}${path.sep}..${path.sep}dotted.jsonl`;
		const repeated = `${directory}${path.sep}${path.sep}repeated.jsonl`;
		const trailing = `${directory}${path.sep}trailing.jsonl${path.sep}`;
		const dotName = `${child}${path.sep}.`;
		const parentName = `${child}${path.sep}..`;
		const inside = [canonical, relative, dotted, repeated, trailing, dotName, parentName];
		const escaping = `${child}${path.sep}..${path.sep}..${path.sep}elsewhere${path.sep}escaped.jsonl`;
		const outside = [
			path.join(`${directory}-neighbor`, "canonical.jsonl"),
			escaping,
			path.relative(process.cwd(), path.join(`${directory}-neighbor`, "relative.jsonl")),
		];
		for (const key of [...inside, ...outside]) await db.seed(key, `body:${key}\n`);
		const storage = await db.open();
		await storage.load({ type: "directory", path: directory });

		expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual(
			[canonical, relative, dotted, repeated, trailing].sort(),
		);
		expect(storage.listFilesSync(child, ".")).toEqual([dotName]);
		expect(storage.listFilesSync(child, "..")).toEqual([parentName]);
		for (const key of outside) expect(() => storage.statSync(key)).toThrow(SessionIndexScopeError);
		expect(
			db.observations
				.filter(read => read.kind === "metadata")
				.flatMap(read => read.paths)
				.sort(),
		).toEqual(inside.sort());
		expect(db.observations.some(read => read.kind === "keys" && read.paths.includes(escaping))).toBe(true);
		expect(db.statements.some(query => query.startsWith("SELECT content"))).toBe(false);
		for (const key of inside) expect(await storage.readText(key)).toBe(`body:${key}\n`);
	});

	it("reloads cwd-dependent directory completeness after chdir without changing raw relative keys", async () => {
		const db = await fixture();
		const originalCwd = process.cwd();
		const originalProject = getProjectDir();
		const directory = dirs.cwd;
		const child = path.join(directory, "child");
		await fs.mkdir(child);
		const canonical = path.join(directory, "canonical.jsonl");
		const relative = "relative.jsonl";
		const parentRelative = `..${path.sep}comes-here.jsonl`;
		for (const key of [canonical, relative, parentRelative]) await db.seed(key, `body:${key}\n`);
		try {
			setProjectDir(directory);
			const storage = await db.open();
			await storage.load({ type: "directory", path: directory });
			expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual([canonical, relative].sort());
			setProjectDir(child);
			expect(() => storage.listFilesSync(directory, "*.jsonl")).toThrow(SessionIndexScopeError);
			await storage.load({ type: "directory", path: directory });
			expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual([canonical, parentRelative].sort());
			expect(storage.listFilesSync(child, "*.jsonl")).toEqual([relative]);
			expect(await storage.readText(parentRelative)).toBe(`body:${parentRelative}\n`);
		} finally {
			try {
				setProjectDir(originalProject);
			} finally {
				process.chdir(originalCwd);
			}
		}
	});

	it("does not certify a directory from another cwd while its real metadata read is held", async () => {
		const db = await fixture();
		const originalCwd = process.cwd();
		const originalProject = getProjectDir();
		const directory = dirs.cwd;
		const child = path.join(directory, "child");
		await fs.mkdir(child);
		const fromRoot = path.relative(path.parse(directory).root, directory);
		const upwards = fromRoot
			.split(path.sep)
			.map(() => "..")
			.join(path.sep);
		const alias = `${upwards}${path.sep}${fromRoot}${path.sep}fresh.jsonl`;
		const anchor = path.join(directory, "anchor.jsonl");
		await db.seed(anchor, "anchor\n");
		try {
			setProjectDir(directory);
			const storage = await db.open();
			await storage.load({ type: "directory", path: directory });
			await db.seed(alias, "fresh aliased session\n");
			setProjectDir(child);
			const gate = db.holdNextIndexRead();
			const refresh = storage.refresh({ type: "directory", path: directory });
			await gate.started.promise;
			setProjectDir(directory);
			gate.release.resolve();
			await refresh;
			expect(storage.listFilesSync(directory, "*.jsonl").sort()).toEqual([anchor, alias].sort());
			expect(storage.statSync(alias).size).toBe(Buffer.byteLength("fresh aliased session\n"));
		} finally {
			try {
				setProjectDir(originalProject);
			} finally {
				process.chdir(originalCwd);
			}
		}
	});

	it("preserves optimistic async exists when a queued publish later fails in real SQL", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "optimistic", "session.jsonl");
		await db.seed(file, "original durable body\n");
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await db.raw.unsafe(
			"CREATE TRIGGER reject_session_publish BEFORE INSERT ON omp_session_files BEGIN SELECT RAISE(ABORT, 'real SQL publish rejection'); END",
		);
		const gate = db.holdNextPublish();
		storage.writeTextSync(file, "rejected replacement\n");
		type ExistsOutcome =
			| { state: "pending" }
			| { state: "resolved"; value: boolean }
			| { state: "rejected"; error: unknown };
		// Typed as the whole union: the callbacks assign it, which declaration narrowing cannot see.
		let outcome = { state: "pending" } as ExistsOutcome;
		const observed = storage.exists(file).then(
			value => {
				outcome = { state: "resolved", value };
			},
			error => {
				outcome = { state: "rejected", error };
			},
		);
		await gate.started.promise;
		await Promise.resolve();
		const beforePublish = outcome;
		const drained = storage.drain().then(
			() => undefined,
			error => error,
		);
		gate.release.resolve();
		await observed;
		const failure: unknown = await drained;
		expect(beforePublish).toEqual({ state: "resolved", value: true });
		expect(outcome).toEqual({ state: "resolved", value: true });
		expect(failure).toMatchObject({ message: expect.stringContaining("real SQL publish rejection") });
		expect(await storage.readText(file)).toBe("original durable body\n");
	});

	it.each(["load", "refresh", "listing"] as const)(
		"preserves the original queued publish failure for manager flush after %s",
		async operation => {
			const db = await fixture();
			const root = getSessionsDir();
			const directory = path.join(root, "local");
			const file = path.join(directory, "current.jsonl");
			const foreign = path.join(root, "foreign", `foreign_${peerId}.jsonl`);
			const original = sessionBody(localId, "durable local session");
			await db.seed(file, original);
			await db.seed(foreign, sessionBody(peerId, "durable foreign session"));
			const storage = await db.open();
			const manager = await SessionManager.open(file, directory, storage, { suppressBreadcrumb: true });
			try {
				await db.raw.unsafe(
					"CREATE TRIGGER reject_session_publish BEFORE INSERT ON omp_session_files BEGIN SELECT RAISE(ABORT, 'real SQL publish rejection'); END",
				);
				const publishGate = db.holdNextPublish();
				storage.writeTextSync(file, sessionBody(localId, "rejected replacement"));
				await publishGate.started.promise;
				const failedPublish = storage.confirmWrites(file).then(
					() => undefined,
					(error: unknown) => error,
				);
				const readGate = db.holdNextIndexRead();
				const read =
					operation === "listing"
						? listAllSessions(storage, root)
						: operation === "refresh"
							? storage.refresh()
							: storage.load();
				publishGate.release.resolve();
				await readGate.started.promise;
				readGate.release.resolve();
				const result = await read;
				const failure = await failedPublish;
				expect(failure).toMatchObject({ message: expect.stringContaining("real SQL publish rejection") });
				if (operation === "listing") {
					expect(result).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ id: localId }),
							expect.objectContaining({ id: peerId }),
						]),
					);
				}
				expect(await storage.readText(file)).toBe(original);
				expect(storage.statSync(file).size).toBe(Buffer.byteLength(original));
				await expect(manager.flush()).rejects.toBe(failure);
				const rows = (await db.raw.unsafe("SELECT content FROM omp_session_files WHERE path = ?", [
					file,
				])) as Array<{ content: string }>;
				expect(rows[0].content).toBe(original);
			} finally {
				await manager.close().catch(() => {});
			}
		},
	);

	it("keeps scoped readiness independent of an unrelated held publish and retains its eventual error", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "writer", "session.jsonl");
		const readable = path.join(dirs.dir, "reader", "session.jsonl");
		await db.seed(file, "writer durable body\n");
		await db.seed(readable, "reader durable body\n");
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await db.raw.unsafe(
			"CREATE TRIGGER reject_session_publish BEFORE INSERT ON omp_session_files BEGIN SELECT RAISE(ABORT, 'unrelated SQL publish rejection'); END",
		);
		const publishGate = db.holdNextPublish();
		storage.writeTextSync(file, "rejected body\n");
		await publishGate.started.promise;
		const failedPublish = storage.confirmWrites(file).catch((error: unknown) => error);
		const readGate = db.holdNextIndexRead();
		const load = storage.load({ type: "directory", path: path.dirname(readable) });
		await readGate.started.promise;
		readGate.release.resolve();
		await load;
		expect(await storage.readText(readable)).toBe("reader durable body\n");
		publishGate.release.resolve();
		const failure = await failedPublish;
		expect(failure).toMatchObject({ message: expect.stringContaining("unrelated SQL publish rejection") });
		await expect(storage.drain()).rejects.toBe(failure);
		expect(await storage.readText(file)).toBe("writer durable body\n");
	});

	it.each(["path", "directory"] as const)(
		"reads durable metadata after an in-scope failed publish during %s readiness without taking its error",
		async type => {
			const db = await fixture();
			const directory = path.join(dirs.dir, "writer");
			const file = path.join(directory, "session.jsonl");
			await db.seed(file, "durable body\n");
			const storage = await db.open();
			await storage.load({ type: "path", path: file });
			await db.raw.unsafe(
				"CREATE TRIGGER reject_session_publish BEFORE INSERT ON omp_session_files BEGIN SELECT RAISE(ABORT, 'scoped SQL publish rejection'); END",
			);
			const publishGate = db.holdNextPublish();
			const writer = storage.openWriter(file);
			const failedPublish = writer.append("rejected append\n").catch((error: unknown) => error);
			await publishGate.started.promise;
			const readGate = db.holdNextIndexRead();
			const scope: SessionStorageScope = { type, path: type === "path" ? file : directory };
			const read = type === "path" ? storage.refresh(scope) : storage.load(scope);
			publishGate.release.resolve();
			await readGate.started.promise;
			readGate.release.resolve();
			await read;
			expect(storage.statSync(file).size).toBe(Buffer.byteLength("durable body\n"));
			const failure = await failedPublish;
			expect(failure).toMatchObject({ message: expect.stringContaining("scoped SQL publish rejection") });
			await expect(writer.close()).rejects.toBe(failure);
			await expect(storage.drain()).rejects.toBe(failure);
			expect(await storage.readText(file)).toBe("durable body\n");
		},
	);

	it("propagates a real metadata read failure and leaves the failed scope retryable", async () => {
		const db = await fixture();
		const storage = await db.open();
		await db.raw.unsafe("DROP TABLE omp_session_files");
		await expect(storage.load()).rejects.toThrow("no such table");
		expect(() => storage.listAllFilesSync()).toThrow(SessionIndexScopeError);
		await db.raw.unsafe(
			"CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, mtime_ms INTEGER NOT NULL, title TEXT, title_source TEXT, title_updated_at TEXT)",
		);
		const file = path.join(dirs.dir, "repaired", "session.jsonl");
		await db.seed(file, "read after repair\n");
		await storage.load();
		expect(await storage.readText(file)).toBe("read after repair\n");
	});

	it("loads recursive literal directory boundaries without authorizing siblings or treating path punctuation as a glob", async () => {
		const db = await fixture();
		const directory = path.join(dirs.dir, "literal%_![x]*?");
		const own = path.join(directory, "one.jsonl");
		const nested = path.join(directory, "child", "two.jsonl");
		const neighbor = path.join(`${directory}-neighbor`, "three.jsonl");
		const lookalike = path.join(dirs.dir, "literalAA!xZZ", "four.jsonl");
		for (const file of [own, nested, neighbor, lookalike]) await db.seed(file, file);
		const storage = await db.open();
		await storage.load({ type: "directory", path: directory });
		expect(storage.listFilesSync(directory, "*.jsonl")).toEqual([own]);
		expect(await storage.readText(nested)).toBe(nested);
		expect(storage.existsSync(path.join(directory, "missing.jsonl"))).toBe(false);
		expect(() => storage.existsSync(neighbor)).toThrow(SessionIndexScopeError);
		expect(() => storage.existsSync(lookalike)).toThrow(SessionIndexScopeError);
		expect(db.observations.flatMap(read => read.paths).sort()).toEqual([own, nested].sort());
	});

	it("scoped refresh removes covered stale rows, keeps other scopes, and preserves writes committed during its read", async () => {
		const db = await fixture();
		const alpha = path.join(dirs.dir, "alpha");
		const beta = path.join(dirs.dir, "beta");
		const changed = path.join(alpha, "changed.jsonl");
		const deleted = path.join(alpha, "deleted.jsonl");
		const vanished = path.join(alpha, "vanished.jsonl");
		const created = path.join(alpha, "created.jsonl");
		const peerCreated = path.join(alpha, "peer.jsonl");
		const other = path.join(beta, "other.jsonl");
		for (const file of [changed, deleted, vanished, other]) await db.seed(file, "old\n");
		const storage = await db.open();
		await storage.load({ type: "directory", path: alpha });
		await storage.load({ type: "directory", path: beta });
		await db.raw.unsafe("DELETE FROM omp_session_files WHERE path = ?", [vanished]);
		await db.seed(peerCreated, "peer created\n");
		const gate = db.holdNextIndexRead();
		const refresh = storage.refresh({ type: "directory", path: alpha });
		await gate.started.promise;
		storage.writeTextSync(changed, "newer committed local content\n");
		storage.writeTextSync(created, "created during refresh\n");
		await storage.unlink(deleted);
		await storage.drain();
		gate.release.resolve();
		await refresh;

		expect(storage.statSync(changed).size).toBe(Buffer.byteLength("newer committed local content\n"));
		expect(storage.statSync(created).size).toBe(Buffer.byteLength("created during refresh\n"));
		expect(storage.existsSync(deleted)).toBe(false);
		expect(storage.existsSync(vanished)).toBe(false);
		expect(await storage.readText(peerCreated)).toBe("peer created\n");
		expect(storage.statSync(other).size).toBe(4);
		expect(await storage.readText(other)).toBe("old\n");
		expect(await storage.readText(changed)).toBe("newer committed local content\n");
	});

	it("coalesces readiness loads but never substitutes an older in-flight read for an explicit refresh", async () => {
		const db = await fixture();
		const file = path.join(dirs.dir, "freshness", "session.jsonl");
		await db.seed(file, "old\n");
		const storage = await db.open();
		const gate = db.holdNextIndexRead();
		const scope = { type: "path", path: file } as const;
		const first = storage.load(scope);
		await gate.started.promise;
		const second = storage.load(scope);
		await db.seed(file, "new peer version\n", 100);
		const fresh = storage.refresh(scope);
		gate.release.resolve();
		await Promise.all([first, second, fresh]);
		expect(storage.statSync(file).size).toBe(Buffer.byteLength("new peer version\n"));
		expect(storage.statSync(file).mtimeMs).toBe(100);
		expect(await storage.readText(file)).toBe("new peer version\n");
		expect(db.observations.map(read => read.representedContentBytes)).toEqual([
			4,
			Buffer.byteLength("new peer version\n"),
		]);
		await storage.load(scope);
		expect(db.observations).toHaveLength(2);
	});

	it("deletes unseen artifact descendants without touching a neighboring session", async () => {
		const db = await fixture();
		const file = `${dirs.dir.replaceAll(path.sep, "/")}/delete/session.jsonl`;
		const artifact = `${file.slice(0, -6)}/nested/draft.txt`;
		const rawPrefixAlias = `${file.slice(0, -6)}/../raw-prefix-alias.jsonl`;
		const neighbor = `${dirs.dir.replaceAll(path.sep, "/")}/delete/session-other.jsonl`;
		for (const key of [file, artifact, rawPrefixAlias, neighbor]) await db.seed(key, key);
		const storage = await db.open();
		await storage.load({ type: "path", path: file });
		await storage.deleteSessionWithArtifacts(file);
		const rows = (await db.raw.unsafe("SELECT path FROM omp_session_files")) as Array<{ path: string }>;
		expect(rows.map(row => row.path)).toEqual([neighbor]);
		expect(storage.existsSync(artifact)).toBe(false);
		expect(await storage.readText(neighbor)).toBe(neighbor);
	});

	it("global discovery keeps raw basenames when legacy aliases normalize to transcript-looking paths", async () => {
		const db = await fixture();
		const root = getSessionsDir();
		const bucket = path.join(root, "project");
		const canonical = path.join(bucket, `a_${localId}.jsonl`);
		const dotted = `${bucket}${path.sep}child${path.sep}..${path.sep}b_${peerId}.jsonl`;
		const thirdId = "019e84ed-b4cc-7000-9c87-5afe6df992c3";
		const trailing = `${bucket}${path.sep}c_${thirdId}.jsonl${path.sep}`;
		const notAFile = `${bucket}${path.sep}not-a-transcript.jsonl${path.sep}.`;
		await db.seed(canonical, sessionBody(localId, "canonical session"));
		await db.seed(dotted, sessionBody(peerId, "dotted alias"));
		await db.seed(trailing, sessionBody(thirdId, "trailing alias"));
		await db.seed(notAFile, sessionBody("not-a-file", "must not become a global transcript"));
		const storage = await db.open();
		expect((await listAllSessions(storage, root)).map(session => session.id).sort()).toEqual(
			[localId, peerId, thirdId].sort(),
		);
	});

	it("checks global filename collisions without loading unrelated metadata and preserves whole-load filename order", async () => {
		const db = await fixture();
		const root = getSessionsDir();
		const bucket = path.join(root, "project");
		const first = path.join(bucket, `z_${localId}.jsonl`);
		const observed = path.join(bucket, `a_${localId}.jsonl`);
		const dotted = `${bucket}${path.sep}child${path.sep}..${path.sep}b_${localId}.jsonl`;
		const trailing = `${bucket}${path.sep}c_${localId}.jsonl${path.sep}`;
		const nested = path.join(bucket, "child", `nested_${localId}.jsonl`);
		const outside = path.join(dirs.dir, "custom", `outside_${localId}.jsonl`);
		const notAFile = `${bucket}${path.sep}fake_${localId}.jsonl${path.sep}.`;
		const foreign = path.join(root, "foreign", `foreign_${peerId}.jsonl`);
		for (const file of [first, observed, dotted, trailing, nested, outside, notAFile, foreign])
			await db.seed(file, sessionBody(file === foreign ? peerId : localId, `body:${file}`));
		const storage = await db.open();
		await storage.load({ type: "path", path: observed });
		db.observations.length = 0;
		const files = await findSessionFiles(localId, root, storage);
		expect(files).toEqual([observed, first, dotted, trailing]);
		expect(db.observations.every(read => read.kind === "keys")).toBe(true);
		expect(() => storage.statSync(first)).toThrow(SessionIndexScopeError);
		expect(() => storage.listAllFilesSync()).toThrow(SessionIndexScopeError);
		const localDir = path.join(root, "empty");
		expect(await resolveExplicitSessionId(localId, { sessionDir: localDir, resume: "global" }, storage)).toBe(
			"resume",
		);
		await expect(
			resolveExplicitSessionId(localId, { sessionDir: localDir, resume: "local" }, storage),
		).rejects.toThrow("already in use");
		await expect(resolveExplicitSessionId(localId, { sessionDir: bucket, resume: "never" }, storage)).rejects.toThrow(
			"already in use",
		);
		expect(await resolveExplicitSessionId(peerId, { sessionDir: localDir, resume: "global" }, storage)).toBe(
			"resume",
		);
		expect(() => storage.statSync(foreign)).toThrow(SessionIndexScopeError);
		expect(await resolveExplicitSessionId("019e84ed-b4cc-7000-9c87-5afe6df992c9", { resume: "never" }, storage)).toBe(
			"create",
		);
		const eager = await db.open();
		await eager.load({ type: "path", path: observed });
		await eager.load();
		expect(await findSessionFiles(localId, root, eager)).toEqual(files);
	});

	it("keeps filename collision discovery ordered behind pending writes and reconciles mutations during its snapshot", async () => {
		const db = await fixture();
		const root = getSessionsDir();
		const bucket = path.join(root, "project");
		const existing = path.join(bucket, `existing_${localId}.jsonl`);
		const removed = path.join(bucket, `removed_${localId}.jsonl`);
		const created = path.join(bucket, `created_${localId}.jsonl`);
		await db.seed(removed, sessionBody(localId, "removed copy"));
		const storage = await db.open();
		await storage.load({ type: "path", path: existing });
		await storage.load({ type: "path", path: removed });
		await storage.load({ type: "path", path: created });
		const publishGate = db.holdNextPublish();
		storage.writeTextSync(existing, sessionBody(localId, "pending durable copy"));
		await publishGate.started.promise;
		const keyGate = db.holdNextKeyRead();
		const discovery = findSessionFiles(localId, root, storage);
		publishGate.release.resolve();
		await keyGate.started.promise;
		await storage.unlink(removed);
		storage.writeTextSync(created, sessionBody(localId, "created during discovery"));
		await storage.drain();
		keyGate.release.resolve();
		expect(await discovery).toEqual([existing, created]);
		const rows = (await db.raw.unsafe("SELECT path, content FROM omp_session_files")) as Array<{
			path: string;
			content: string;
		}>;
		expect(rows.map(row => row.path).sort()).toEqual([existing, created].sort());
		expect(rows.find(row => row.path === existing)?.content).toContain("pending durable copy");
		expect(rows.find(row => row.path === created)?.content).toContain("created during discovery");
	});

	it("keeps local-first id/prefix/current.jsonl and continuation selection on the scoped SDK lookup path", async () => {
		const db = await fixture();
		const root = getSessionsDir();
		const localDir = path.join(root, "local");
		const local = path.join(localDir, "current.jsonl");
		const foreign = path.join(root, "foreign", `2026-12-01T00-00-00-000Z_${localId}.jsonl`);
		await db.seed(local, sessionBody(localId, "local current wins"));
		await db.seed(foreign, sessionBody(localId, "foreign named copy"), 2);
		const storage = await db.open();
		const found = await resolveResumeTarget(localId.slice(0, 12), dirs.cwd, localDir, undefined, storage);
		expect(found?.session.path).toBe(local);
		expect(found?.session.firstMessage).toBe("local current wins");
		expect(db.observations.flatMap(read => read.paths).every(file => file === local)).toBe(true);
		expect((await resolveResumableSession("foreign", dirs.cwd, localDir, storage))?.session).toBeUndefined();
		const global = await resolveResumableSession(localId, dirs.cwd, path.join(root, "empty"), storage, {
			allowGlobalFallback: true,
		});
		expect(global?.scope).toBe("global");
		expect(global?.session.path).toBe(foreign);

		const continuation = path.join(localDir, `2026-12-02T00-00-00-000Z_${peerId}.jsonl`);
		await db.seed(
			continuation,
			`${sessionBody(peerId, "local current wins", localId)}${JSON.stringify({
				type: "message",
				id: "new-turn",
				parentId: "user",
				timestamp: "2026-12-02T00:00:00.000Z",
				message: { role: "user", content: "continued conversation", timestamp: 2 },
			})}\n`,
			3,
		);
		await storage.refresh({ type: "directory", path: localDir });
		const continued = await resolveResumeTarget(localId, dirs.cwd, localDir, undefined, storage);
		expect(continued?.session.path).toBe(continuation);
		expect(continued?.continuation?.from).toBe(local);
	});
});

describe("legacy SessionStorageBackend compatibility", () => {
	it("loads the whole index once for synchronous callers and reloads on explicit scoped refresh", async () => {
		const memory = new MemorySessionStorage();
		const existing = path.join(dirs.dir, "legacy", "existing.jsonl");
		await memory.writeText(existing, "existing legacy session\n");
		let loads = 0;
		const backend: SessionStorageBackend = {
			init: async () => {},
			async loadIndex() {
				loads++;
				return memory.listAllFilesSync().map(file => ({ path: file, ...memory.statSync(file) }));
			},
			readFull: file =>
				memory.readText(file).catch((error: unknown) => {
					if (isEnoent(error)) return null;
					throw error;
				}),
			readSlices: (file, head, tail) => memory.readTextSlices(file, head, tail),
			writeFull: (file, content) => memory.writeText(file, content),
			async append(file, line) {
				const writer = memory.openWriter(file);
				try {
					await writer.append(line);
				} finally {
					await writer.close();
				}
			},
			updateSessionTitle: (file, title) => memory.updateSessionTitle(file, title),
			truncate: file => memory.writeText(file, ""),
			remove: async files => {
				for (const file of files) await memory.unlink(file);
			},
			move: (source, destination) => memory.rename(source, destination),
		};
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		expect(storage.statSync(existing).size).toBe(Buffer.byteLength("existing legacy session\n"));
		await storage.load({ type: "path", path: path.join(dirs.dir, "other", "missing") });
		await storage.load({ type: "directory", path: path.join(dirs.dir, "third") });
		const writer = storage.openWriter(existing);
		await writer.append("legacy append\n");
		await writer.close();
		expect(await memory.readText(existing)).toBe("existing legacy session\nlegacy append\n");
		expect(loads).toBe(1);
		await memory.writeText(existing, "peer changed legacy session\n");
		await storage.refresh({ type: "path", path: existing });
		expect(storage.statSync(existing).size).toBe(Buffer.byteLength("peer changed legacy session\n"));
		expect(loads).toBe(2);
	});
});
