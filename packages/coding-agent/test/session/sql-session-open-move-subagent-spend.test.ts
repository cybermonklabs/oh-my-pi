/**
 * A resume of a session another process holds, on SQL session storage, moves to a sibling at open before anything
 * writes it: the store holds no file at the sibling until the session's first write. The background copy of its
 * artifacts carries its persisted subagents, whose spend counts once that copy lands, with no write and no read
 * after it.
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
import { LeaseProcess, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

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

it("counts the persisted subagents of a session the open moved, once its copy lands and before any write", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const writer = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), await db.open());
	writer.appendMessage(userTurn("the user's turn"));
	writer.appendMessage(createAssistantMessage("the reply"));
	await writer.flush();
	const file = writer.getSessionFile();
	if (!file) throw new Error("the session has no file");
	await writer.close();
	const stem = file.slice(0, -".jsonl".length);
	// Written by a store that claims nothing, as the task tool's transcripts are.
	const unclaimed = await db.open({ claims: false });
	await unclaimed.writeText(path.join(stem, "Worker.jsonl"), pricedTranscript("Worker", 0.2));
	await unclaimed.drain();

	await using holder = await LeaseProcess.start(
		{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
		db.dir.join("holder"),
	);
	expect((await holder.run({ op: "hold", file, sessionDir: path.dirname(file) })).sessionFile).toBe(file);

	const storage = await db.open({ lease: STILL });
	// Hold the copy of `Worker` into the sibling until the session is there to see it land.
	const copied = Promise.withResolvers<void>();
	const exists = storage.exists.bind(storage);
	vi.spyOn(storage, "exists").mockImplementation(async target => {
		if (path.basename(target) === "Worker.jsonl" && !target.startsWith(`${stem}${path.sep}`)) await copied.promise;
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
	const counted = Promise.withResolvers<void>();
	const stop = AgentRegistry.global().onChange(() => {
		if (Math.abs(session.getSubagentTreeSpend().cost - 0.2) < 1e-10) counted.resolve();
	});
	try {
		// The open moved it without a write: the store holds nothing at the sibling yet.
		expect(manager.isSessionOnDisk()).toBe(false);
		copied.resolve();
		// Nothing here writes the session or reads its persisted subagents: only the session's own scan when its copy
		// lands can bring the count to 0.2.
		await counted.promise;
		const own = path.join(sibling.slice(0, -".jsonl".length), "Worker.jsonl");
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(own);
	} finally {
		stop();
		copied.resolve();
		vi.restoreAllMocks();
		await session.dispose();
		AgentRegistry.global().unregister("Worker");
	}
}, 60_000);
