/**
 * A resume of a session another process holds, on SQL session storage, moves to a sibling at open before anything
 * writes it: the store holds no file at the sibling until the session's first write. The background copy of its
 * artifacts carries its persisted subagents, whose spend counts once that copy lands, with no write and no read
 * after it, and whose Vibe children stay Vibe's, as a scan of the stored file leaves them.
 */
import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type LeaseDb, LeaseProcess, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

/** Transcript `id`: one turn whose reply cost `cost`. */
function pricedTranscript(id: string, cost: number): string {
	const timestamp = new Date().toISOString();
	const reply = createAssistantMessage("done");
	const user = { role: "user", content: "probe", timestamp: 1 };
	const priced = { ...reply, usage: { ...reply.usage, cost: { ...reply.usage.cost, total: cost } } };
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
 * of their one call), each a transcript under the session's artifacts folder. Returns the session's file.
 */
async function storedSession(
	db: LeaseDb,
	record: (writer: SessionManager) => void,
	subagents: Record<string, number>,
): Promise<string> {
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
		await unclaimed.writeText(path.join(file.slice(0, -".jsonl".length), `${id}.jsonl`), pricedTranscript(id, cost));
	}
	await unclaimed.drain();
	return file;
}

/**
 * Open `file`, which another process holds, as a resume does: the open moves it to a sibling with no write. The copy
 * of `Worker` into the sibling waits for `copied`, so the session is built while the copy is pending.
 */
async function openMoved(
	db: LeaseDb,
	file: string,
	copied: Promise<void>,
): Promise<{ manager: SessionManager; sibling: string; session: AgentSession }> {
	const stem = file.slice(0, -".jsonl".length);
	const storage = await db.open({ lease: STILL });
	const exists = storage.exists.bind(storage);
	vi.spyOn(storage, "exists").mockImplementation(async target => {
		if (path.basename(target) === "Worker.jsonl" && !target.startsWith(`${stem}${path.sep}`)) await copied;
		return exists(target);
	});
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	await manager.claimOpenedSession();
	const sibling = manager.getSessionFile();
	if (!sibling || sibling === file) throw new Error("the open did not move the held session");
	const model = getBundledModel("github-copilot", "claude-sonnet-4.5");
	if (!model) throw new Error("Expected a bundled Copilot Claude model");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
	});
	return { manager, sibling, session };
}

/** Resolves on the registry event after which `session`'s tree spend reads `cost`. */
function spendReaches(session: AgentSession, cost: number): { reached: Promise<void>; stop: () => void } {
	const { promise, resolve } = Promise.withResolvers<void>();
	const stop = AgentRegistry.global().onChange(() => {
		if (Math.abs(session.getSubagentTreeSpend().cost - cost) < 1e-10) resolve();
	});
	return { reached: promise, stop };
}

it("counts the persisted subagents of a session the open moved, once its copy lands and before any write", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = await storedSession(db, () => {}, { Worker: 0.2 });
	await using holder = await LeaseProcess.start(
		{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
		db.dir.join("holder"),
	);
	expect((await holder.run({ op: "hold", file, sessionDir: path.dirname(file) })).sessionFile).toBe(file);
	const copied = Promise.withResolvers<void>();
	const { manager, sibling, session } = await openMoved(db, file, copied.promise);
	const spend = spendReaches(session, 0.2);
	try {
		// An unstored sibling is the case under test: once stored, the scan would read the session's id from its file.
		expect(manager.isSessionOnDisk()).toBe(false);
		copied.resolve();
		// Nothing here writes the session or reads its persisted subagents: only the session's own scan when its copy
		// lands can bring the count to 0.2.
		await spend.reached;
		const own = path.join(sibling.slice(0, -".jsonl".length), "Worker.jsonl");
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(own);
	} finally {
		spend.stop();
		copied.resolve();
		vi.restoreAllMocks();
		await session.dispose();
		AgentRegistry.global().unregister("Worker");
	}
}, 60_000);

it("leaves the Vibe children of a session the open moved to Vibe, and names the session in its records", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = await storedSession(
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
		{ Child: 0, Worker: 0.2 },
	);
	await using holder = await LeaseProcess.start(
		{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
		db.dir.join("holder"),
	);
	expect((await holder.run({ op: "hold", file, sessionDir: path.dirname(file) })).sessionFile).toBe(file);
	const copied = Promise.withResolvers<void>();
	const { manager, session } = await openMoved(db, file, copied.promise);
	const spend = spendReaches(session, 0.2);
	try {
		expect(manager.isSessionOnDisk()).toBe(false);
		copied.resolve();
		// The scan registers every transcript before it reads any spend, so `Child` is settled by then.
		await spend.reached;
		expect({
			child: AgentRegistry.global().get("Child")?.sessionFile,
			workerRoot: AgentRegistry.global().get("Worker")?.history?.rootSessionId,
		}).toEqual({ child: undefined, workerRoot: manager.getSessionId() });
	} finally {
		spend.stop();
		copied.resolve();
		vi.restoreAllMocks();
		await session.dispose();
		for (const id of ["Child", "Worker"]) AgentRegistry.global().unregister(id);
	}
}, 60_000);
