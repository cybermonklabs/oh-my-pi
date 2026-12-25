/**
 * Throwaway (P2 run): a resume of a session another process holds, on SQL storage, moves at open; the move's copy of
 * the persisted subagent `Worker` (cost 0.2, 7e6 nano AI credits) settles before the AgentSession is built. Each host's
 * own tree-spend read then reports the moved tree's spend: interactive (`syncRunningSubagentBadge`), RPC
 * (`get_session_stats`), ACP (`#sessionTreeCost`, through its end-of-turn `usage_update`).
 */
import { afterEach, beforeAll, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";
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
	AgentRegistry.global().unregister("Worker");
});

function workerTranscript(): string {
	const timestamp = new Date().toISOString();
	const reply = createAssistantMessage("done");
	const user = { role: "user", content: "probe", timestamp: 1 };
	const priced = {
		...reply,
		usage: { ...reply.usage, cost: { ...reply.usage.cost, total: WORKER_COST }, aiu: { nano: WORKER_NANO } },
	};
	return `${[
		{ type: "session", version: CURRENT_SESSION_VERSION, id: "Worker", timestamp, cwd: "/project" },
		{ type: "message", id: "m1", parentId: null, timestamp, message: user },
		{ type: "message", id: "m2", parentId: "m1", timestamp, message: priced },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

/** A stored session with the persisted subagent `Worker`, held by another process. */
async function heldSession(db: LeaseDb): Promise<{ file: string; holder: LeaseProcess }> {
	const writer = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), await db.open());
	writer.appendMessage(userTurn("the user's turn"));
	writer.appendMessage(createAssistantMessage("the reply"));
	await writer.flush();
	const file = writer.getSessionFile();
	if (!file) throw new Error("the session has no file");
	await writer.close();
	const unclaimed = await db.open({ claims: false });
	await unclaimed.writeText(path.join(file.slice(0, -".jsonl".length), "Worker.jsonl"), workerTranscript());
	await unclaimed.drain();
	const holder = await LeaseProcess.start(
		{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
		db.dir.join("holder"),
	);
	expect((await holder.run({ op: "hold", file, sessionDir: path.dirname(file) })).sessionFile).toBe(file);
	return { file, holder };
}

/** Opens `file` as a resume does (it moves at open) and waits for the move's copy to settle. */
async function movedWithSettledCopy(db: LeaseDb, file: string): Promise<{ manager: SessionManager; sibling: string }> {
	const manager = await SessionManager.open(file, path.dirname(file), await db.open({ lease: STILL }), {
		suppressBreadcrumb: true,
	});
	await manager.claimOpenedSession();
	const sibling = manager.getSessionFile();
	const copy = manager.artifactCopy();
	if (!sibling || sibling === file || !copy) throw new Error("the open did not move the held session");
	await copy.done;
	expect({ settled: copy.settled, stored: manager.isSessionOnDisk() }).toEqual({ settled: true, stored: false });
	return { manager, sibling };
}

function sessionOn(manager: SessionManager, streamFn = createMockModel({ responses: [] }).stream): AgentSession {
	return new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn,
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
	});
}

const copiedWorker = (sibling: string) => path.join(sibling.slice(0, -".jsonl".length), "Worker.jsonl");

it("interactive: the first badge sync's scan shows the moved tree's spend in the status line", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(db);
	await using _holder = holder;
	await Settings.init({ inMemory: true, cwd: db.dir.path() });
	const { manager, sibling } = await movedWithSettledCopy(db, file);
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
	const shown = Promise.withResolvers<number>();
	const sync = mode.syncRunningSubagentBadge.bind(mode);
	vi.spyOn(mode, "syncRunningSubagentBadge").mockImplementation(() => {
		const changed = sync();
		const cost = mode.statusLine.facts().subagentTreeCost ?? 0;
		if (Math.abs(cost - WORKER_COST) < 1e-10) shown.resolve(cost);
		return changed;
	});
	try {
		await mode.init({ suppressWelcomeIntro: true });
		const firstRead = mode.statusLine.facts().subagentTreeCost ?? 0;
		expect(scans.length).toBeGreaterThan(0);
		await Promise.all(scans);
		// The scan's registry events schedule the host's next sync, which shows the tree.
		expect(await shown.promise).toBeCloseTo(WORKER_COST, 10);
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(copiedWorker(sibling));
		console.log(`P2 interactive: firstRead=${firstRead} scans=${scans.length} shown=${WORKER_COST}`);
	} finally {
		mode.stop();
		await mode.shell.stop();
		terminal.dispose();
		await session.dispose();
	}
}, 60_000);

it("rpc: get_session_stats reports the moved tree's AI credits", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(db);
	await using _holder = holder;
	const client = new RpcClient({
		command: [
			process.execPath,
			path.join(import.meta.dir, "..", "fixtures", "p2-settled-copy-rpc-agent.scratch.ts"),
			JSON.stringify({ root: db.dir.path(), dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, file }),
		],
		cwd: db.dir.path(),
		env: { PI_CODING_AGENT_DIR: db.dir.join("rpc-agent"), PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		const stats = await client.getSessionStats();
		console.log(`P2 rpc: ${client.getStderr().trim()} aiu=${JSON.stringify(stats.aiu)}`);
		expect(stats.aiu).toEqual({ nano: WORKER_NANO, unknownCalls: 0 });
	} finally {
		await client.stop();
	}
}, 60_000);

it("acp: the end-of-turn usage_update counts the moved tree's spend", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const { file, holder } = await heldSession(db);
	await using _holder = holder;
	const agentDir = db.dir.join("acp-agent");
	setAgentDir(agentDir);
	await Settings.init({ agentDir, inMemory: true });
	const { manager, sibling } = await movedWithSettledCopy(db, file);
	const session = sessionOn(manager, createMockModel({ responses: [{ content: ["pong"] }] }).stream);
	const updates: SessionNotification[] = [];
	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			updates.push(notification);
		},
		extNotification: async () => {},
		requestPermissionWithCancel: () => ({
			promise: Promise.resolve({ outcome: { outcome: "cancelled" } }),
			cancel: () => {},
		}),
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const agent = new AcpAgent(connection, async () => ({ session, setToolUIContext: () => {} }));
	try {
		const created = await agent.newSession({ cwd: manager.getCwd(), mcpServers: [] });
		await agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "ping" }] });
		const usage = updates
			.filter(n => n.sessionId === created.sessionId && n.update.sessionUpdate === "usage_update")
			.map(n => n.update as { cost?: { amount: number } });
		console.log(`P2 acp: usage_updates=${JSON.stringify(usage)}`);
		expect(usage.at(-1)?.cost?.amount).toBeCloseTo(WORKER_COST, 10);
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(copiedWorker(sibling));
	} finally {
		await session.dispose();
	}
}, 60_000);
