/**
 * A Vibe restore at startup reads no byte of a worker transcript: it restores each worker the parent session's
 * lifecycle records name from those records, with the transcript's existence as the only check of it, and leaves the
 * transcript's own reads (its session contract) to the worker's revive. Bytes are counted at the storage layer, on
 * file, SQLite and PostgreSQL storage, for sessions read whole and from their newest compaction on, and for worker
 * transcripts whose `session_init` comes first, late or never. A Vibe mode exit of a session read from its cut, with
 * no live worker, loads the history its mode read needs instead of throwing.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type VibeParentSession, VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { countingStorage } from "../helpers/counting-session-storage";
import { fileCliDatabase } from "../helpers/file-cli-database";

const KiB = 1024;

afterEach(() => {
	vi.restoreAllMocks();
	VibeSessionRegistry.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "fixture",
		model: "fresh",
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
}

/** Messages of about `bytes` bytes in all; returns their ids. */
function pad(manager: SessionManager, bytes: number, label: string): string[] {
	const ids: string[] = [];
	for (let n = 0; n * 3 * KiB < bytes; n++) {
		const text = `${label}${n} `.repeat(KiB / 2).slice(0, 3 * KiB);
		ids.push(
			manager.appendMessage(n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text)),
		);
	}
	return ids;
}

/** Appends the lifecycle records of the main agent's worker `id`: its spawn and a settled first turn. */
function spawnSettled(manager: SessionManager, id: string): void {
	const base = { version: VIBE_LIFECYCLE_VERSION, id, ownerId: "Main", parentSessionId: manager.getSessionId() };
	manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
		...base,
		action: "spawn",
		cli: "fast",
		agent: "sonic",
		childSessionFile: `${id}.jsonl`,
		createdAt: 1_700_000_000_000,
	});
	manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base, action: "turn-started", turn: 1 });
	manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, { ...base, action: "turn-settled", turn: 1 });
}

type Backend = { name: "file" | "sqlite" | "postgres"; url: string | undefined };
const BACKENDS: Backend[] = [
	{ name: "file", url: "file" },
	{ name: "sqlite", url: "sqlite" },
	{ name: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
];

/** This file's PostgreSQL database, shared by its tests. */
const postgres = fileCliDatabase("postgres", process.env.OMP_TEST_SQL_POSTGRES_URL);

/** A worker transcript whose `session_init` comes first, after about 600 KiB of messages, or never. */
type InitAt = "early" | "late" | "absent";

function workerTranscript(cwd: string, at: InitAt): string {
	const timestamp = new Date().toISOString();
	const lines: object[] = [{ type: "session", version: 3, id: crypto.randomUUID(), timestamp, cwd }];
	const init = { type: "session_init", id: "init", parentId: null, timestamp, systemPrompt: "worker", tools: [] };
	if (at === "early") lines.push(init);
	let parentId: string | null = at === "early" ? "init" : null;
	for (let n = 0; n < 200; n++) {
		const id = `m${n}`;
		lines.push({
			type: "message",
			id,
			parentId,
			timestamp,
			message: { role: "user", content: `w${n} `.repeat(KiB), timestamp: 1 },
		});
		parentId = id;
	}
	if (at === "late") lines.push({ ...init, parentId });
	return `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
}

describe("a Vibe restore", () => {
	for (const backend of BACKENDS) {
		for (const read of ["cut", "whole"] as const) {
			it.skipIf(!backend.url)(
				`on ${backend.name} storage, of a session read ${read === "cut" ? "from its cut" : "whole"}, reads no worker transcript byte`,
				async () => {
					using dir = TempDir.createSync("@omp-vibe-restore-bytes-");
					await using cleanup = new AsyncDisposableStack();
					let base: SessionStorage = new FileSessionStorage();
					if (backend.name !== "file") {
						const client = new SQL(
							backend.name === "postgres" ? postgres.dsn : `sqlite://${dir.join("sessions.db")}`,
						);
						cleanup.defer(() => client.end());
						const sql = await SqlSessionStorage.create({ client });
						cleanup.defer(() => sql.drain());
						base = sql;
					}
					const sessionDir = dir.join("sessions");
					const writer = SessionManager.create(dir.path(), sessionDir, base, { suppressBreadcrumb: true });
					writer.appendModelChange("fixture/fresh");
					await writer.ensureOnDisk();
					const workers: Record<InitAt, string> = { early: "Early", late: "Late", absent: "Absent" };
					for (const id of Object.values(workers)) spawnSettled(writer, id);
					const kept = pad(writer, read === "cut" ? 1300 * KiB : 60 * KiB, "p");
					writer.appendCompaction("summary", undefined, kept.at(-24)!, 1000);
					writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
					const file = writer.getSessionFile()!;
					await writer.close();
					const artifacts = file.slice(0, -".jsonl".length);
					for (const [at, id] of Object.entries(workers) as [InitAt, string][]) {
						await base.writeText(path.join(artifacts, `${id}.jsonl`), workerTranscript(dir.path(), at));
					}
					await base.drain();

					const counting = countingStorage(base, item => item.startsWith(`${artifacts}${path.sep}`));
					const manager = await SessionManager.open(file, sessionDir, counting.storage, {
						suppressBreadcrumb: true,
					});
					cleanup.defer(() => manager.close());
					// Unit S 5.1: SQL storage reads a cut's entries before the cut at the open, at the revision the open
					// adopts; file storage keeps them unread until a reader needs them.
					const loadedAtOpen = read === "whole" || backend.name !== "file";
					expect(manager.isHistoryLoaded(), "the control: how the open read the session").toBe(loadedAtOpen);
					const parent: VibeParentSession = {
						getAgentId: () => "Main",
						getSessionId: () => manager.getSessionId(),
						getSessionFile: () => manager.getSessionFile() ?? null,
						sessionManager: manager,
						settings: Settings.isolated(),
					};
					counting.reset();
					const restored = await VibeSessionRegistry.global().rehydrate(parent);
					const transcriptReads = { bytes: counting.bytes(), paths: counting.paths() };
					console.log(
						`${backend.name}, session read ${read}: restored ${restored}, worker transcript reads ${JSON.stringify(transcriptReads)}`,
					);
					expect(transcriptReads).toEqual({ bytes: 0, paths: [] });
					expect(restored).toBe(3);
					// Unit S 5.1: SQL storage holds the entries before the cut from the open on.
					expect(manager.isHistoryLoaded()).toBe(loadedAtOpen);
					for (const id of Object.values(workers)) {
						expect(AgentRegistry.global().get(id)).toMatchObject({
							status: "parked",
							parentId: "Main",
							sessionFile: path.join(artifacts, `${id}.jsonl`),
						});
					}
					// The counter sees a worker transcript's bytes: a read of one counts all of it.
					await counting.storage.readText(path.join(artifacts, `${workers.late}.jsonl`));
					expect(counting.bytes()).toBeGreaterThan(500 * KiB);
				},
				60_000,
			);
		}
	}
});

/**
 * A Vibe mode exit with no live worker reads the newest mode change on the branch, which can lie before the newest
 * compaction's cut of a session a resume read from there: the exit loads the history it needs instead of throwing.
 */
describe("a Vibe mode exit with no live worker, of a session read from its cut", () => {
	for (const [modes, killed] of [
		[["vibe"], "a count"],
		[["vibe", "none"], 0],
	] as const) {
		it(`with the mode changes ${modes.join(", ")} before the cut, resolves (${killed})`, async () => {
			using dir = TempDir.createSync("@omp-vibe-exit-from-cut-");
			await using cleanup = new AsyncDisposableStack();
			const storage = new FileSessionStorage();
			const sessionDir = dir.join("sessions");
			const writer = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
			writer.appendModelChange("fixture/fresh");
			await writer.ensureOnDisk();
			for (const mode of modes) writer.appendModeChange(mode);
			const kept = pad(writer, 1300 * KiB, "p");
			writer.appendCompaction("summary", undefined, kept.at(-24)!, 1000);
			writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
			const file = writer.getSessionFile()!;
			await writer.close();

			const manager = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
			cleanup.defer(() => manager.close());
			expect(manager.isHistoryLoaded(), "the control: the open read the session from its cut").toBe(false);
			const parent: VibeParentSession = {
				getAgentId: () => "Main",
				getSessionId: () => manager.getSessionId(),
				getSessionFile: () => manager.getSessionFile() ?? null,
				sessionManager: manager,
				settings: Settings.isolated(),
			};
			const result = await VibeSessionRegistry.global().killAll(parent);
			if (killed === 0) expect(result).toBe(0);
			else expect(typeof result).toBe("number");
		}, 60_000);
	}
});

/**
 * A worker restored parked whose transcript holds no session contract cannot be revived. Its first follow-up fails, and
 * the parent session then records its end (an `unrecoverable` tombstone), so the next restore no longer lists it. A
 * worker with a contract whose revive fails as well (no reviver registered here) keeps its place: the control.
 */
describe("a follow-up to a restored worker without a session contract", () => {
	it("tombstones that worker once its revive fails; the next restore lists only the worker with a contract", async () => {
		using dir = TempDir.createSync("@omp-vibe-no-contract-");
		await using cleanup = new AsyncDisposableStack();
		const storage = new FileSessionStorage();
		const sessionDir = dir.join("sessions");
		const writer = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
		writer.appendModelChange("fixture/fresh");
		await writer.ensureOnDisk();
		for (const id of ["Absent", "Early"]) spawnSettled(writer, id);
		writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
		const file = writer.getSessionFile()!;
		await writer.close();
		const artifacts = file.slice(0, -".jsonl".length);
		await storage.writeText(path.join(artifacts, "Absent.jsonl"), workerTranscript(dir.path(), "absent"));
		await storage.writeText(path.join(artifacts, "Early.jsonl"), workerTranscript(dir.path(), "early"));

		const restoreFrom = async () => {
			const manager = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
			const jobs = new AsyncJobManager({ onJobComplete: () => {} });
			const parent = {
				cwd: dir.path(),
				settings: Settings.isolated(),
				asyncJobManager: jobs,
				getAgentId: () => "Main",
				getSessionId: () => manager.getSessionId(),
				getSessionFile: () => manager.getSessionFile() ?? null,
				getArtifactsDir: () => artifacts,
				sessionManager: manager,
				taskDepth: 0,
				enableLsp: false,
			} as unknown as ToolSession;
			const restored = await VibeSessionRegistry.global().rehydrate(parent);
			return { manager, jobs, parent, restored };
		};

		const first = await restoreFrom();
		cleanup.defer(async () => {
			await first.jobs.dispose({ timeoutMs: 100 });
			await first.manager.close();
		});
		expect(first.restored).toBe(2);
		for (const id of ["Absent", "Early"]) {
			const sent = await VibeSessionRegistry.global().send(first.parent, { session: id, message: "next" });
			expect(sent.mode).toBe("turn");
			// The turn fails: neither worker can be revived here.
			await first.jobs.getJob((sent as { jobId: string }).jobId)?.promise.catch(() => {});
		}
		await first.manager.flush();

		// The next resume: a fresh manager and registries.
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		const next = await restoreFrom();
		cleanup.defer(async () => {
			await next.jobs.dispose({ timeoutMs: 100 });
			await next.manager.close();
		});
		const tombstones = next.manager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE)
			.map(entry => (entry as { data: { id: string; action: string; reason?: string } }).data)
			.filter(data => data.action === "tombstone")
			.map(data => ({ id: data.id, reason: data.reason }));
		const shown = JSON.stringify({ tombstones, restored: next.restored });
		expect(tombstones, shown).toEqual([{ id: "Absent", reason: "unrecoverable" }]);
		expect(next.restored, shown).toBe(1);
		expect(AgentRegistry.global().get("Early")?.status, shown).toBe("parked");
		expect(AgentRegistry.global().get("Absent")?.status, shown).not.toBe("parked");
	}, 60_000);

	it("leaves a worker that a revive brought back while its contract was read", async () => {
		using dir = TempDir.createSync("@omp-vibe-no-contract-live-");
		await using cleanup = new AsyncDisposableStack();
		const storage = new FileSessionStorage();
		const sessionDir = dir.join("sessions");
		const writer = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
		writer.appendModelChange("fixture/fresh");
		await writer.ensureOnDisk();
		spawnSettled(writer, "Absent");
		writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
		const file = writer.getSessionFile()!;
		await writer.close();
		const artifacts = file.slice(0, -".jsonl".length);
		await storage.writeText(path.join(artifacts, "Absent.jsonl"), workerTranscript(dir.path(), "absent"));
		const manager = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
		const jobs = new AsyncJobManager({ onJobComplete: () => {} });
		cleanup.defer(async () => {
			await jobs.dispose({ timeoutMs: 100 });
			await manager.close();
		});
		const parent = {
			cwd: dir.path(),
			settings: Settings.isolated(),
			asyncJobManager: jobs,
			getAgentId: () => "Main",
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => manager.getSessionFile() ?? null,
			getArtifactsDir: () => artifacts,
			sessionManager: manager,
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;
		expect(await VibeSessionRegistry.global().rehydrate(parent)).toBe(1);
		// While the failed turn reads the worker's transcript, a revive brings the worker back: as the SDK does, it
		// attaches the live session and marks the ref `running` before the lifecycle settles it.
		const peek = SessionManager.peekSessionInit.bind(SessionManager);
		const live = { isStreaming: false, dispose: async () => {} } as unknown as AgentSession;
		vi.spyOn(SessionManager, "peekSessionInit").mockImplementation(async (filePath, peekStorage) => {
			const registry = AgentRegistry.global();
			const ref = registry.get("Absent");
			if (ref?.status === "parked") {
				registry.attachSession("Absent", live, ref.sessionFile ?? null, ref);
				registry.setStatus("Absent", "running", ref);
			}
			return peek(filePath, peekStorage);
		});
		const sent = await VibeSessionRegistry.global().send(parent, { session: "Absent", message: "next" });
		await jobs.getJob((sent as { jobId: string }).jobId)?.promise.catch(() => {});
		await manager.flush();
		const tombstones = manager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE)
			.map(entry => (entry as { data: { action: string } }).data)
			.filter(data => data.action === "tombstone");
		expect(tombstones).toEqual([]);
		expect(AgentRegistry.global().get("Absent")?.status).toBe("running");
		expect(AgentRegistry.global().get("Absent")?.session).toBe(live);
	}, 60_000);
});

/**
 * The two other readers of the parent session's lifecycle records, on a session read from its newest compaction on
 * whose worker records lie before the cut: a spawn reserves the ids those records name, and a kill of a restored
 * worker checks the tombstone in force before it appends one. Both read the reducer's stored state; neither loads the
 * older history or meets the cut. (A mode exit writes its tombstones and mode change in one whole-file replace, which
 * reads the older history to write it, as before this change; it checks no tombstone first.)
 */
describe("the Vibe readers of a session read from its cut", () => {
	/** A session over 1 MiB whose worker `Early` spawned and settled before the newest compaction's cut. */
	async function seedCut(dir: TempDir) {
		const storage = new FileSessionStorage();
		const sessionDir = dir.join("sessions");
		const writer = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
		writer.appendModelChange("fixture/fresh");
		await writer.ensureOnDisk();
		spawnSettled(writer, "Early");
		const kept = pad(writer, 1300 * KiB, "p");
		writer.appendCompaction("summary", undefined, kept.at(-24)!, 1000);
		writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
		const file = writer.getSessionFile()!;
		await writer.close();
		const artifacts = file.slice(0, -".jsonl".length);
		await storage.writeText(path.join(artifacts, "Early.jsonl"), workerTranscript(dir.path(), "early"));
		const manager = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
		return { manager, artifacts };
	}

	function parentOf(dir: TempDir, manager: SessionManager, artifacts: string, extra: Record<string, unknown> = {}) {
		return {
			cwd: dir.path(),
			settings: Settings.isolated(),
			asyncJobManager: new AsyncJobManager({ onJobComplete: () => {} }),
			getAgentId: () => "Main",
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => manager.getSessionFile() ?? null,
			getArtifactsDir: () => artifacts,
			sessionManager: manager,
			taskDepth: 0,
			enableLsp: false,
			...extra,
		} as unknown as ToolSession;
	}

	it("a spawn reserves the ids the records before the cut name, without loading the older history", async () => {
		using dir = TempDir.createSync("@omp-vibe-spawn-from-cut-");
		const { manager, artifacts } = await seedCut(dir);
		try {
			expect(manager.isHistoryLoaded(), "the control: the open read the session from its cut").toBe(false);
			let reserved: string[] | undefined;
			const stop = new Error("the test stops the spawn once it reserved its ids");
			const parent = parentOf(dir, manager, artifacts, {
				agentOutputManager: {
					reserve: async (ids: Iterable<string>) => {
						reserved = [...ids];
						throw stop;
					},
					allocate: async (name: string) => name,
				},
			});
			await expect(VibeSessionRegistry.global().spawn(parent, { cli: "fast", prompt: "work" })).rejects.toBe(stop);
			expect(reserved).toContain("Early");
			expect(manager.isHistoryLoaded()).toBe(false);
		} finally {
			await manager.close();
		}
	}, 60_000);

	it("a kill of a restored worker appends its tombstone, without loading the older history", async () => {
		using dir = TempDir.createSync("@omp-vibe-kill-from-cut-");
		const { manager, artifacts } = await seedCut(dir);
		try {
			expect(manager.isHistoryLoaded(), "the control: the open read the session from its cut").toBe(false);
			const parent = parentOf(dir, manager, artifacts);
			expect(await VibeSessionRegistry.global().rehydrate(parent)).toBe(1);
			await VibeSessionRegistry.global().kill(parent, "Early");
			const tombstones = manager
				.getBranchFromCut()
				.filter(entry => entry.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE)
				.map(entry => (entry as { data: { id: string; action: string } }).data)
				.filter(data => data.action === "tombstone")
				.map(data => data.id);
			expect(tombstones).toEqual(["Early"]);
			expect(manager.isHistoryLoaded()).toBe(false);
		} finally {
			await manager.close();
		}
	}, 60_000);
});
