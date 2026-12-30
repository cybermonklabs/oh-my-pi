/**
 * VibeSessionRegistry.rehydrate on a session `SessionManager.open` read from its newest compaction's cut on (`omp
 * --resume`, or `/resume`, of a session whose newest compaction carries a resume record): the lifecycle records before
 * the cut restore the workers a whole read restores. If this regresses, rehydrate throws
 * SessionHistoryNotLoadedError in interactive mode's mode reconcile: after `/resume` goal, Vibe and plan mode do not
 * come back, and an interactive start where nothing before the reconcile read the older entries fails.
 */
import { afterAll, afterEach, beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VIBE_CLI_AGENT, type VibeParentSession, VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistant, FullReadStorage, user } from "./session/resume-tail-fixture";
import { readFromCutInThisFile } from "./helpers/read-from-cut";

// These tests exercise opens that read a session from its newest compaction's cut, off in production (INFRA-9191).
readFromCutInThisFile();

/** A worker the session spawned and ran a turn of: a restore registers it parked. */
const PARKED = "VibeParked";
/** A worker the session spawned, ran a turn of, then killed: a restore registers it aborted. */
const KILLED = "VibeKilled";
const MiB = 1024 * 1024;

let tempDir: TempDir;

beforeAll(async () => {
	resetSettingsForTest();
	tempDir = TempDir.createSync("@omp-vibe-rehydrate-partial-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
});

afterEach(() => {
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();
});

afterAll(() => {
	tempDir?.removeSync();
	resetSettingsForTest();
});

function lifecycle(manager: SessionManager, id: string, fields: object): void {
	manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
		version: VIBE_LIFECYCLE_VERSION,
		id,
		ownerId: MAIN_AGENT_ID,
		parentSessionId: manager.getSessionId(),
		...fields,
	});
}

/** The spawn and first settled turn of worker `id`, and beside `file` the transcript a restore accepts for it. */
async function spawnWorker(manager: SessionManager, file: string, id: string): Promise<void> {
	lifecycle(manager, id, {
		action: "spawn",
		cli: "good",
		agent: VIBE_CLI_AGENT.good,
		childSessionFile: `${id}.jsonl`,
		createdAt: 1,
	});
	lifecycle(manager, id, { action: "turn-settled", turn: 1 });
	const childFile = path.join(file.slice(0, -".jsonl".length), `${id}.jsonl`);
	await fs.mkdir(path.dirname(childFile), { recursive: true });
	const timestamp = "2026-11-02T00:00:00.000Z";
	await Bun.write(
		childFile,
		[
			{ type: "session", version: 3, id, timestamp, cwd: path.dirname(file) },
			{ type: "session_init", id: "i1", parentId: null, timestamp, systemPrompt: "", task: "work", tools: [] },
		]
			.map(record => `${JSON.stringify(record)}\n`)
			.join(""),
	);
}

/**
 * A session of about 1.25 MiB whose records of {@link PARKED} and {@link KILLED} lie before its newest compaction's
 * cut: those, request and reply pairs of about 3.9 KB each, then a compaction that keeps the last 100 KiB.
 */
async function longSession(dir: string): Promise<string> {
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-sonnet-4-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	await spawnWorker(manager, file, PARKED);
	await spawnWorker(manager, file, KILLED);
	lifecycle(manager, KILLED, { action: "tombstone", reason: "explicit-kill" });
	const size = () => new FileSessionStorage().statSync(file).size;
	const offsets: { id: string; at: number }[] = [];
	for (let n = 0; size() < 1.25 * MiB; n++) {
		const at = size();
		const text = `pad${n} `.repeat(500);
		offsets.push({ id: manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")), at });
	}
	const kept = offsets.findLast(entry => entry.at <= size() - 100 * 1024) ?? offsets[0]!;
	manager.appendCompaction("summary of the padding", undefined, kept.id, 1000);
	await manager.close();
	return file;
}

/** What rehydrate restores from `file` opened on `storage`: the count and the status of each worker it registered. */
async function restore(file: string, dir: string, storage: SessionStorage) {
	const manager = await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
	try {
		const partial = !manager.isHistoryLoaded();
		const parent: VibeParentSession = {
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => file,
			sessionManager: manager as unknown as VibeParentSession["sessionManager"],
			settings: Settings.isolated(),
		};
		const count = await VibeSessionRegistry.global().rehydrate(parent);
		const workers = AgentRegistry.global()
			.list()
			.filter(ref => ref.id === PARKED || ref.id === KILLED)
			.map(ref => [ref.id, ref.status]);
		return { partial, count, workers: Object.fromEntries(workers) };
	} finally {
		await manager.close();
	}
}

it("restores the Vibe workers recorded before the cut of a partially opened session, as a whole read does", async () => {
	const dir = tempDir.join("sessions");
	const file = await longSession(dir);
	const whole = await restore(file, dir, new FullReadStorage());
	expect(whole).toEqual({ partial: false, count: 1, workers: { [PARKED]: "parked", [KILLED]: "aborted" } });
	AgentRegistry.resetGlobalForTests();
	VibeSessionRegistry.resetGlobalForTests();

	const loads = SessionManager.transcriptLoads.history;
	const partial = await restore(file, dir, new FileSessionStorage());
	expect(partial).toEqual({ ...whole, partial: true });
	// The records lie before the cut: the restore read the entries before it, once.
	expect(SessionManager.transcriptLoads.history).toBe(loads + 1);
}, 60_000);
