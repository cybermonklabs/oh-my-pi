import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { openLeaseDb, userTurn } from "./sql-session-lease-fixture";

const WORKER_COST = 0.2;

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const id of ["Child", "Worker"]) AgentRegistry.global().unregister(id);
});

function pricedTranscript(id: string, cost: number): string {
	const timestamp = new Date().toISOString();
	const reply = createAssistantMessage("done");
	const priced = { ...reply, usage: { ...reply.usage, cost: { ...reply.usage.cost, total: cost } } };
	return `${[
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: "/project" },
		{ type: "message", id: "m1", parentId: null, timestamp, message: userTurn("probe") },
		{ type: "message", id: "m2", parentId: "m1", timestamp, message: priced },
	]
		.map(entry => JSON.stringify(entry))
		.join("\n")}\n`;
}

it("scans a stored root's subagents without reading the root again: its id and Vibe children come from the session", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const writer = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), await db.open());
	writer.appendMessage(userTurn("the user's turn"));
	writer.appendMessage(createAssistantMessage("the reply"));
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
	});
	await writer.flush();
	const file = writer.getSessionFile();
	if (!file) throw new Error("the session has no file");
	await writer.close();
	// Written by a store that claims nothing, as the task tool's transcripts are.
	const unclaimed = await db.open({ claims: false });
	await unclaimed.writeText(path.join(file.slice(0, -".jsonl".length), "Child.jsonl"), pricedTranscript("Child", 0));
	await unclaimed.writeText(
		path.join(file.slice(0, -".jsonl".length), "Worker.jsonl"),
		pricedTranscript("Worker", WORKER_COST),
	);
	await unclaimed.drain();

	const storage = await db.open();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	expect(manager.getSessionFile()).toBe(file);
	// Every read of the root's bytes the scan could make: its records (Vibe children) and its head (the root's id).
	const rootReads: string[] = [];
	const scanLines = storage.scanLines.bind(storage);
	vi.spyOn(storage, "scanLines").mockImplementation((read, visit) => {
		if (read === file) rootReads.push("scanLines");
		return scanLines(read, visit);
	});
	const readTextSlices = storage.readTextSlices.bind(storage);
	vi.spyOn(storage, "readTextSlices").mockImplementation((read, headBytes, tailBytes) => {
		if (read === file) rootReads.push("readTextSlices");
		return readTextSlices(read, headBytes, tailBytes);
	});
	const readText = storage.readText.bind(storage);
	vi.spyOn(storage, "readText").mockImplementation((read: string) => {
		if (read === file) rootReads.push("readText");
		return readText(read);
	});
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({ responses: [] }).stream,
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
	});
	try {
		await session.hydratePersistedSubagents();
		expect({
			rootReads,
			child: AgentRegistry.global().get("Child")?.sessionFile,
			workerRoot: AgentRegistry.global().get("Worker")?.history?.rootSessionId,
			cost: session.getSubagentTreeSpend().cost,
		}).toEqual({ rootReads: [], child: undefined, workerRoot: manager.getSessionId(), cost: WORKER_COST });
	} finally {
		await session.dispose();
	}
}, 60_000);
