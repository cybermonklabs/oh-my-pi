import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	registerPersistedSubagents,
	requirePersistedRoster,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { registerPersistedRootChild } from "@oh-my-pi/pi-coding-agent/registry/persisted-scan";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type LeaseDb, openLeaseDb, userTurn } from "./sql-session-lease-fixture";

const WORKER_COST = 0.2;

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const id of ["Child", "Worker", "Main"]) AgentRegistry.global().unregister(id);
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

/** A stored root whose session spawned the Vibe child `Child`, with the transcripts of `Child` and of the subagents. */
async function storedRootWithChildren(db: LeaseDb, workers: readonly string[] = ["Worker"]): Promise<string> {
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
	for (const worker of workers) {
		await unclaimed.writeText(
			path.join(file.slice(0, -".jsonl".length), `${worker}.jsonl`),
			pricedTranscript(worker, WORKER_COST),
		);
	}
	await unclaimed.drain();
	return file;
}

/** Every read of the root's bytes a scan could make: its records (Vibe children) and its head (the root's id). */
function recordRootReads(storage: SessionStorage, file: string): string[] {
	const rootReads: string[] = [];
	const scanLines = storage.scanLines!.bind(storage);
	vi.spyOn(storage, "scanLines").mockImplementation((read, visit, headBytes) => {
		if (read === file) rootReads.push("scanLines");
		return scanLines(read, visit, headBytes);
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
	return rootReads;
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

it("scans a stored root's subagents without reading the root again: its id and Vibe children come from the session", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = await storedRootWithChildren(db);
	const storage = await db.open();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	expect(manager.getSessionFile()).toBe(file);
	const rootReads = recordRootReads(storage, file);
	const session = sessionOn(manager);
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

it("lists a stored root's subagents without reading the root while this thread runs the root's session", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = await storedRootWithChildren(db);
	const storage = await db.open();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const session = sessionOn(manager);
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		status: "running",
		sessionFile: file,
		session,
	});
	const rootReads = recordRootReads(storage, file);
	try {
		// A listing the roster runs, twice: the Vibe child stays unregistered, so each listing asks which ids are Vibe's.
		for (let listing = 0; listing < 2; listing++) {
			await registerPersistedSubagents(AgentRegistry.global(), file, { hydrateHistory: false, storage });
		}
		expect({
			rootReads,
			child: AgentRegistry.global().get("Child")?.sessionFile,
			workerRoot: AgentRegistry.global().get("Worker")?.history?.rootSessionId,
		}).toEqual({ rootReads: [], child: undefined, workerRoot: manager.getSessionId() });
	} finally {
		await session.dispose();
	}
}, 60_000);

it("reads a stored root for a listing when the session this thread runs writes another file", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = await storedRootWithChildren(db);
	const storage = await db.open();
	const other = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), storage);
	other.appendMessage(userTurn("another session's turn"));
	await other.flush();
	expect(other.getSessionFile()).not.toBe(file);
	const session = sessionOn(other);
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		status: "running",
		sessionFile: other.getSessionFile(),
		session,
	});
	const rootReads = recordRootReads(storage, file);
	try {
		await registerPersistedSubagents(AgentRegistry.global(), file, { hydrateHistory: false, storage });
		expect({
			read: rootReads.includes("scanLines"),
			child: AgentRegistry.global().get("Child")?.sessionFile,
			worker: AgentRegistry.global().get("Worker")?.sessionFile,
		}).toEqual({ read: true, child: undefined, worker: path.join(file.slice(0, -".jsonl".length), "Worker.jsonl") });
	} finally {
		await session.dispose();
	}
}, 60_000);

it("reads each subagent transcript's head once when a listing starts while the start's scan runs", async () => {
	const workers = ["Worker", "Alpha", "Bravo", "Charlie", "Delta", "Echo"];
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = await storedRootWithChildren(db, workers);
	const storage = await db.open();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const session = sessionOn(manager);
	// The metadata reads: the only scan of a transcript that names a head size.
	const headReads = new Map<string, number>();
	const scanLines = storage.scanLines!.bind(storage);
	vi.spyOn(storage, "scanLines").mockImplementation((read, visit, headBytes) => {
		if (headBytes !== undefined) headReads.set(path.basename(read), (headReads.get(path.basename(read)) ?? 0) + 1);
		return scanLines(read, visit, headBytes);
	});
	try {
		await Promise.all([
			session.hydratePersistedSubagents(),
			requirePersistedRoster(AgentRegistry.global(), file, storage),
		]);
		expect({
			headReads: Object.fromEntries(headReads),
			registered: workers.filter(id => AgentRegistry.global().get(id)?.sessionFile !== undefined),
			cost: session.getSubagentTreeSpend().cost,
		}).toEqual({
			headReads: Object.fromEntries(workers.map(id => [`${id}.jsonl`, 1])),
			registered: workers,
			cost: expect.closeTo(WORKER_COST * workers.length, 10),
		});
	} finally {
		await session.dispose();
		for (const id of workers) AgentRegistry.global().unregister(id);
	}
}, 60_000);

it("registers one stored child without reading the root while this thread runs the root's session", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const file = await storedRootWithChildren(db);
	const storage = await db.open();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const session = sessionOn(manager);
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		status: "running",
		sessionFile: file,
		session,
	});
	const rootReads = recordRootReads(storage, file);
	try {
		// The lookup a message to one ended helper makes instead of the scan.
		const id = await registerPersistedRootChild(AgentRegistry.global(), file, "Worker", {
			storage,
			vibeChildIds: () => new Set(["Child"]),
		});
		expect({ id, rootReads, workerRoot: AgentRegistry.global().get("Worker")?.history?.rootSessionId }).toEqual({
			id: "Worker",
			rootReads: [],
			workerRoot: manager.getSessionId(),
		});
	} finally {
		await session.dispose();
	}
}, 60_000);
