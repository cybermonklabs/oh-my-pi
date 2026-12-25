/**
 * A subagent session (a non-main session: it counts its subagent tree by the transcripts under its own file's
 * artifacts directory) whose parent another process holds forks to a session of its own beside the parent at its
 * first write, and copies its artifacts there in the background. Only SQL session storage claims a subagent
 * transcript under its parent's lease, so only there does the transcript fork.
 */
import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LeaseProcess, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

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

it("counts a forked subagent session's own subagents while the copy of its artifacts is held", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const writer = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), await db.open());
	writer.appendMessage(userTurn("parent's turn"));
	writer.appendMessage(createAssistantMessage("parent's reply"));
	await writer.flush();
	const parent = writer.getSessionFile();
	if (!parent) throw new Error("the parent session has no file");
	await writer.close();
	const stem = parent.slice(0, -".jsonl".length);
	const child = path.join(stem, "Worker.jsonl");
	// Written by a store that claims nothing, as the task tool's transcripts are.
	const unclaimed = await db.open({ claims: false });
	await unclaimed.writeText(child, transcript("Worker", "work"));
	await unclaimed.writeText(path.join(stem, "Worker", "Grand.jsonl"), pricedTranscript("Grand", 0.2));
	await unclaimed.drain();

	await using holder = await LeaseProcess.start(
		{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
		db.dir.join("holder"),
	);
	expect((await holder.run({ op: "hold", file: parent, sessionDir: path.dirname(parent) })).sessionFile).toBe(parent);

	const storage = await db.open({ lease: STILL });
	// Hold the fork's copy of `Grand`: the copy writes it under the fork's stem, never under the parent's.
	const copied = Promise.withResolvers<void>();
	const exists = storage.exists.bind(storage);
	vi.spyOn(storage, "exists").mockImplementation(async file => {
		if (path.basename(file) === "Grand.jsonl" && !file.startsWith(`${stem}${path.sep}`)) await copied.promise;
		return exists(file);
	});
	const model = getBundledModel("github-copilot", "claude-sonnet-4.5");
	if (!model) throw new Error("Expected a bundled Copilot Claude model");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: await SessionManager.open(child, undefined, storage, { suppressBreadcrumb: true }),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
		evalToolSession: { cwd: db.dir.path(), taskDepth: 1 } as ToolSession,
	});
	try {
		const forked = Promise.withResolvers<string>();
		session.sessionManager.onPersistenceNotice(notice => forked.resolve(notice.to));
		session.sessionManager.appendMessage(userTurn("subagent's turn"));
		const fork = await forked.promise;
		expect(path.dirname(fork)).toBe(path.dirname(parent));

		// The scan a main session of this tree runs, over the parent's file.
		await registerPersistedSubagents(AgentRegistry.global(), parent, { storage: await db.open({ claims: false }) });
		expect(session.getSubagentTreeSpend().cost).toBeCloseTo(0.2, 10);
	} finally {
		copied.resolve();
		vi.restoreAllMocks();
		await session.dispose();
		for (const ref of AgentRegistry.global().list()) {
			if (ref.sessionFile?.startsWith(stem)) AgentRegistry.global().unregister(ref.id);
		}
	}
});
