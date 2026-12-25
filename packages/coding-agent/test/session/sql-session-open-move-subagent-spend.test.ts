/**
 * A resume of a session another process holds, on SQL session storage, moves to a sibling at open before anything
 * writes it: the store holds no file at the sibling until the session's first write. The copy of its artifacts carries
 * its persisted subagents, whose spend each host's first read counts once the copy has landed, and whose Vibe children
 * stay Vibe's.
 */
import { afterEach, beforeAll, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { pendingArtifactCopyInto } from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "../../src/ui/theme/service";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal } from "../helpers/mode-terminal";
import { type LeaseDb, LeaseProcess, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

const WORKER_COST = 0.2;
const WORKER_NANO = 7_000_000;

beforeAll(() => initTheme());
afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const id of ["Child", "Worker"]) AgentRegistry.global().unregister(id);
});

/** Transcript `id`: one turn whose reply cost `cost` dollars and `nano` AI credits. */
function pricedTranscript(id: string, cost: number, nano: number): string {
	const timestamp = new Date().toISOString();
	const reply = createAssistantMessage("done");
	const user = { role: "user", content: "probe", timestamp: 1 };
	const priced = { ...reply, usage: { ...reply.usage, cost: { ...reply.usage.cost, total: cost }, aiu: { nano } } };
	return `${[
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: "/project" },
		{ type: "message", id: "m1", parentId: null, timestamp, message: user },
		{ type: "message", id: "m2", parentId: "m1", timestamp, message: priced },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/**
 * A session stored in `db`, with `record` writing its entries and `subagents` its persisted subagents (id → the cost
 * of their one call), each a transcript under the session's artifacts folder, held by another process.
 */
async function heldSession(
	db: LeaseDb,
	record: (writer: SessionManager) => void,
	subagents: Record<string, number>,
): Promise<{ file: string; holder: LeaseProcess }> {
	const writer = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), await db.open());
	writer.appendMessage(userTurn("the user's turn"));
	writer.appendMessage(createAssistantMessage("the reply"));
	record(writer);
	await writer.flush();
	const file = writer.getSessionFile();
	if (!file) throw new Error("the session has no file");
	await writer.close();
	// Written by a store that claims nothing, as the task tool's transcripts are.
	const unclaimed = await db.open({ claims: false });
	for (const [id, cost] of Object.entries(subagents)) {
		const transcript = pricedTranscript(id, cost, cost > 0 ? WORKER_NANO : 0);
		await unclaimed.writeText(path.join(file.slice(0, -".jsonl".length), `${id}.jsonl`), transcript);
	}
	await unclaimed.drain();
	const holder = await LeaseProcess.start(
		{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
		db.dir.join("holder"),
	);
	expect((await holder.run({ op: "hold", file, sessionDir: path.dirname(file) })).sessionFile).toBe(file);
	return { file, holder };
}

/**
 * Opens `file` as a resume does, which moves it with no write, and waits for the move's copy to land. Nothing reads
 * the sibling's key from the store here: the first call that needs it does.
 */
async function openMoved(db: LeaseDb, file: string): Promise<{ manager: SessionManager; sibling: string }> {
	const manager = await SessionManager.open(file, path.dirname(file), await db.open({ lease: STILL, load: false }), {
		suppressBreadcrumb: true,
	});
	await manager.claimOpenedSession();
	const sibling = manager.getSessionFile();
	if (!sibling || sibling === file) throw new Error("the open did not move the held session");
	await pendingArtifactCopyInto(sibling);
	return { manager, sibling };
}

function sessionOn(manager: SessionManager): AgentSession {
	return new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({ responses: [] }).stream,
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
	});
}

it("interactive: the host's first read of a session the open moved counts the moved tree's spend before any write", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(db, () => {}, { Worker: WORKER_COST });
	await using _holder = holder;
	await Settings.init({ inMemory: true, cwd: db.dir.path() });
	const { manager, sibling } = await openMoved(db, file);
	const session = sessionOn(manager);
	const scans: Array<Promise<void>> = [];
	const hydrate = session.hydratePersistedSubagents.bind(session);
	vi.spyOn(session, "hydratePersistedSubagents").mockImplementation(() => {
		const scan = hydrate();
		scans.push(scan);
		return scan;
	});
	const terminal = createModeTerminal({ columns: 120, rows: 36 });
	const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, terminal.frame);
	try {
		await mode.init({ suppressWelcomeIntro: true });
		expect(scans.length).toBeGreaterThan(0);
		await Promise.all(scans);
		// The host's next read after its first read's scan settled shows what that scan registered.
		mode.syncRunningSubagentBadge();
		expect(mode.statusLine.facts().subagentTreeCost ?? 0).toBeCloseTo(WORKER_COST, 10);
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(
			path.join(sibling.slice(0, -".jsonl".length), "Worker.jsonl"),
		);
		expect(await manager.isSessionOnDisk()).toBe(false);
	} finally {
		mode.stop();
		await mode.shell.stop();
		terminal.dispose();
		await session.dispose();
	}
}, 60_000);

it("rpc: the host's first get_session_stats of a session the open moved counts the moved tree's AI credits", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(db, () => {}, { Worker: WORKER_COST });
	await using _holder = holder;
	const client = new RpcClient({
		command: [
			process.execPath,
			path.join(import.meta.dir, "..", "fixtures", "sql-open-move-rpc-agent.ts"),
			JSON.stringify({ root: db.dir.path(), dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, file }),
		],
		cwd: db.dir.path(),
		env: { PI_CODING_AGENT_DIR: db.dir.join("rpc-agent"), PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		const stats = await client.getSessionStats();
		expect(stats.aiu, client.getStderr()).toEqual({ nano: WORKER_NANO, unknownCalls: 0 });
	} finally {
		await client.stop();
	}
}, 60_000);

it("leaves the Vibe children of a session the open moved to Vibe on a read before its first write", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(
		db,
		writer =>
			writer.appendCustomEntry("vibe-session-lifecycle", {
				version: 1,
				ownerId: "Main",
				parentSessionId: writer.getSessionId(),
				action: "spawn",
				id: "Child",
				cli: "fast",
				agent: "sonic",
				childSessionFile: "Child.jsonl",
				createdAt: 1,
			}),
		{ Child: 0, Worker: WORKER_COST },
	);
	await using _holder = holder;
	const { manager } = await openMoved(db, file);
	const session = sessionOn(manager);
	try {
		await session.hydratePersistedSubagents();
		expect({
			child: AgentRegistry.global().get("Child")?.sessionFile,
			workerRoot: AgentRegistry.global().get("Worker")?.history?.rootSessionId,
		}).toEqual({ child: undefined, workerRoot: manager.getSessionId() });
		expect(await manager.isSessionOnDisk()).toBe(false);
	} finally {
		await session.dispose();
	}
}, 60_000);

it("leaves a Vibe child the session spawned after the open moved it to Vibe on a read before that spawn is stored", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(db, () => {}, { Worker: WORKER_COST });
	await using _holder = holder;
	const { manager, sibling } = await openMoved(db, file);
	// Built before the spawn, as a host is: a scan must not take the session's Vibe children as they were at the move.
	const session = sessionOn(manager);
	// The store has not read the sibling's key, so the spawn record's write waits for that load, which lands only once
	// the read below is done.
	const storage = manager.getStorage();
	expect(storage.isLoaded?.(sibling)).toBe(false);
	const load = storage.load!.bind(storage);
	const loaded = Promise.withResolvers<void>();
	vi.spyOn(storage, "load").mockImplementation(async scope => {
		if (scope.paths?.some(at => path.resolve(at) === path.resolve(sibling))) await loaded.promise;
		return load(scope);
	});
	try {
		manager.appendCustomEntry("vibe-session-lifecycle", {
			version: 1,
			ownerId: "Main",
			parentSessionId: manager.getSessionId(),
			action: "spawn",
			id: "Child",
			cli: "fast",
			agent: "sonic",
			childSessionFile: "Child.jsonl",
			createdAt: 1,
		});
		// The child's own store writes its transcript under the sibling's artifacts.
		const unclaimed = await db.open({ claims: false });
		await unclaimed.writeText(
			path.join(sibling.slice(0, -".jsonl".length), "Child.jsonl"),
			pricedTranscript("Child", 0, 0),
		);
		await unclaimed.drain();
		expect(await manager.isSessionOnDisk()).toBe(false);
		await session.hydratePersistedSubagents();
		expect({
			child: AgentRegistry.global().get("Child")?.sessionFile,
			workerRoot: AgentRegistry.global().get("Worker")?.history?.rootSessionId,
		}).toEqual({ child: undefined, workerRoot: manager.getSessionId() });
		expect(await manager.isSessionOnDisk()).toBe(false);
	} finally {
		loaded.resolve();
		await session.dispose();
	}
}, 60_000);

it("leaves a Vibe child spawned while a moved-root scan loads its artifacts to Vibe", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(db, () => {}, { Worker: WORKER_COST });
	await using _holder = holder;
	const { manager, sibling } = await openMoved(db, file);
	const session = sessionOn(manager);
	const storage = manager.getStorage();
	const artifacts = sibling.slice(0, -".jsonl".length);
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const load = storage.load!.bind(storage);
	vi.spyOn(storage, "load").mockImplementation(async scope => {
		if (scope.dirs?.some(dir => path.resolve(dir) === path.resolve(artifacts))) {
			reached.resolve();
			await released.promise;
		}
		return load(scope);
	});
	let scan: Promise<void> | undefined;
	try {
		expect(await manager.isSessionOnDisk()).toBe(false);
		scan = session.hydratePersistedSubagents();
		await reached.promise;
		manager.appendCustomEntry("vibe-session-lifecycle", {
			version: 1,
			ownerId: "Main",
			parentSessionId: manager.getSessionId(),
			action: "spawn",
			id: "Child",
			cli: "fast",
			agent: "sonic",
			childSessionFile: "Child.jsonl",
			createdAt: 1,
		});
		await storage.writeText(path.join(artifacts, "Child.jsonl"), pricedTranscript("Child", 0.7, 9_000_000));
		await storage.drain();
		released.resolve();
		await scan;
		await session.hydratePersistedSubagents();
		expect({
			child: AgentRegistry.global().get("Child")?.sessionFile,
			workerRoot: AgentRegistry.global().get("Worker")?.history?.rootSessionId,
			spend: session.getSubagentTreeSpend().cost,
		}).toEqual({ child: undefined, workerRoot: manager.getSessionId(), spend: WORKER_COST });
	} finally {
		released.resolve();
		await scan;
		await session.dispose();
	}
}, 60_000);
