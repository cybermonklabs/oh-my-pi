/**
 * A seance consult of a session kept in SQL. The consult's transcript is a row of the source's store, under the
 * source's key; its header names the source, and it revives only under its own read-only contract. SQLite always
 * runs; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a throwaway database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, agentTranscriptStorage } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	CURRENT_SESSION_VERSION,
	MODEL_CANDIDATES_ENTRY_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import { LEASE_BACKENDS, openLeaseDb } from "../session/sql-session-lease-fixture";

const MOCK_API_SOURCE = "seance-sql-store-test";
const TIMESTAMP = "2026-10-01T00:00:00.000Z";
/** What the source's one model call cost; a consult copies that turn but never pays for it. */
const SOURCE_COST = 2.5;
const READ_ONLY_TOOLS = ["glob", "grep", "read"];

const sourceInit = {
	type: "session_init",
	id: "host-init",
	parentId: null,
	timestamp: TIMESTAMP,
	systemPrompt: ["host-only startup contract"],
	task: "host task",
	tools: ["read", "write", "task"],
	agent: "task",
	spawns: "*",
};

/** The consulted session: an unrestricted task agent's contract, its list candidates, and one paid turn. */
function sourceRecords(cwd: string): object[] {
	return [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: "host-session", timestamp: TIMESTAMP, cwd },
		sourceInit,
		{
			type: "custom",
			customType: MODEL_CANDIDATES_ENTRY_TYPE,
			id: "host-candidates",
			parentId: "host-init",
			timestamp: TIMESTAMP,
			data: ["mock/source-only"],
		},
		{
			type: "message",
			id: "host-request",
			parentId: "host-candidates",
			timestamp: TIMESTAMP,
			message: { role: "user", content: "historical request", timestamp: 1 },
		},
		{
			type: "message",
			id: "host-reply",
			parentId: "host-request",
			timestamp: TIMESTAMP,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "historical answer" }],
				api: "mock",
				provider: "mock",
				model: "mock-model",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 1, output: 1.5, cacheRead: 0, cacheWrite: 0, total: SOURCE_COST },
				},
				stopReason: "stop",
				timestamp: 2,
			},
		},
	];
}

const jsonl = (records: readonly object[]) => `${records.map(record => JSON.stringify(record)).join("\n")}\n`;

interface Fixture {
	cwd: string;
	sourceFile: string;
	artifactsDir: string;
	authStorage: AuthStorage;
	model: MockModel;
	modelRegistry: ModelRegistry;
	settings: Settings;
}

async function fixture(tempDir: TempDir, reply: string): Promise<Fixture> {
	const cwd = path.join(tempDir.path(), "project");
	await fs.mkdir(cwd, { recursive: true });
	const sourceFile = path.join(tempDir.path(), "sessions", "host.jsonl");
	const model = createMockModel({ handler: () => ({ content: [reply] }) });
	registerMockApi(MOCK_API_SOURCE);
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime(model.provider, "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	vi.spyOn(modelRegistry, "getAvailableForProviders").mockReturnValue([model]);
	vi.spyOn(modelRegistry, "getAll").mockReturnValue([model]);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === model.provider && id === model.id ? model : undefined,
	);
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
	});
	return {
		cwd,
		sourceFile,
		artifactsDir: sourceFile.slice(0, -".jsonl".length),
		authStorage,
		model,
		modelRegistry,
		settings,
	};
}

/** Write the source into the store, as a session saved there. */
async function saveSource(store: SqlSessionStorage, f: Fixture): Promise<string> {
	const text = jsonl(sourceRecords(f.cwd));
	await store.writeText(f.sourceFile, text);
	await store.drain();
	return text;
}

/** Run one consult of the source through the executor, as `task` with `sourceSession` does. */
async function consult(store: SqlSessionStorage, f: Fixture, id: string): Promise<string> {
	const agent = getBundledAgent("seance");
	if (!agent) throw new Error("Expected the bundled seance agent");
	const result = await runSubprocess({
		cwd: f.cwd,
		agent,
		task: "Consult the host session.",
		assignment: "Read the saved context and answer.",
		index: 0,
		id,
		settings: f.settings,
		modelRegistry: f.modelRegistry,
		authStorage: f.authStorage,
		getApiKey: async () => "test-key",
		modelOverride: [`${f.model.provider}/${f.model.id}`],
		preparedSession: {
			fork: { sourceFile: f.sourceFile },
			promptSuffix: model => `Consulting host-session with ${model ?? "the saved model"}.`,
		},
		artifactsDir: f.artifactsDir,
		sessionStorage: store,
		enableLsp: false,
		enableMCP: false,
		parentAgentId: "Main",
	});
	expect(result.exitCode).toBe(0);
	await AgentLifecycleManager.global().park(id);
	await store.drain();
	return path.join(f.artifactsDir, `${id}.jsonl`);
}

/** The root session a cold revive reads its store and cwd from. */
function revivalParent(f: Fixture, store: SqlSessionStorage): AgentSession {
	return {
		sessionFile: f.sourceFile,
		sessionManager: {
			getCwd: () => f.cwd,
			getArtifactManager: () => undefined,
			getSessionId: () => "host-session",
			getStorage: () => store,
		},
		effectiveExtensionRoots: { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" },
		preparedExtensions: [],
	} as unknown as AgentSession;
}

function coldReviver(f: Fixture, store: SqlSessionStorage) {
	return createPersistedSubagentReviverFactory({
		session: revivalParent(f, store),
		authStorage: f.authStorage,
		modelRegistry: f.modelRegistry,
		settings: f.settings,
		enableLsp: false,
	});
}

/** Drop what this process knows of agents, as a new process starts without it. */
async function forgetAgents(): Promise<void> {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
}

const records = (text: string) =>
	text
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as { type?: string; customType?: string; seanceSource?: string; id?: string });

beforeEach(() => {
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(async () => {
	await AgentLifecycleManager.global()
		.dispose()
		.catch(() => {});
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
});

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a seance consult of a session in SQL (${adapter})`, () => {
		it("(a) revives a consult this build ran and one an earlier build wrote, read-only, and no failed start", async () => {
			await using db = await openLeaseDb(adapter, url!);
			using tempDir = TempDir.createSync("@omp-seance-sql-revive-");
			const previousAgentDir = getAgentDir();
			setAgentDir(path.join(tempDir.path(), "agent"));
			const f = await fixture(tempDir, "consult answer");
			try {
				const store = await db.open({ load: false });
				const sourceText = await saveSource(store, f);
				const liveFile = await consult(store, f, "LiveConsult");
				const liveHeader = records((await db.row(liveFile))!.content).find(record => record.type === "session");
				expect(liveHeader?.seanceSource).toBe(f.sourceFile);

				// An earlier build's consult: the source's init copied inert, then its own read-only contract and turn.
				const header = { type: "session", version: CURRENT_SESSION_VERSION, timestamp: TIMESTAMP, cwd: f.cwd };
				const copied = sourceRecords(f.cwd).slice(1);
				copied[0] = {
					type: "custom",
					customType: "source_session_init",
					id: "host-init",
					parentId: null,
					timestamp: TIMESTAMP,
					data: sourceInit,
				};
				const oldFile = path.join(f.artifactsDir, "OldConsult.jsonl");
				await store.writeText(
					oldFile,
					jsonl([
						{ ...header, id: "old-consult", seanceSource: f.sourceFile },
						...copied,
						{
							type: "session_init",
							id: "old-init",
							parentId: "host-reply",
							timestamp: TIMESTAMP,
							systemPrompt: ["You consult one saved session, read-only."],
							task: "Consult the host session.",
							tools: [...READ_ONLY_TOOLS, "write"],
							agent: "seance",
							resolvedModel: `${f.model.provider}/${f.model.id}`,
							restrictToolNames: true,
						},
						{
							type: "message",
							id: "old-request",
							parentId: "old-init",
							timestamp: TIMESTAMP,
							message: { role: "user", content: "Consult the host session.", timestamp: 3 },
						},
						{
							type: "message",
							id: "old-reply",
							parentId: "old-request",
							timestamp: TIMESTAMP,
							message: {
								role: "assistant",
								content: [{ type: "text", text: "old consult answer" }],
								api: "mock",
								provider: "mock",
								model: "mock-model",
								usage: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 0,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
								stopReason: "stop",
								timestamp: 4,
							},
						},
					]),
				);
				// A start that failed after its fork wrote no contract of its own. One that kept the source's init as
				// copied must not revive under it either: that contract is an unrestricted task agent's.
				const failedFile = path.join(f.artifactsDir, "FailedConsult.jsonl");
				const failedText = jsonl([
					{ ...header, id: "failed-consult", seanceSource: f.sourceFile },
					...sourceRecords(f.cwd).slice(1),
				]);
				await store.writeText(failedFile, failedText);
				await store.drain();
				await forgetAgents();

				const laterStore = await db.open({ load: false });
				await ensurePersistedRoster(AgentRegistry.global(), f.sourceFile, laterStore);
				const factory = coldReviver(f, laterStore);
				for (const id of ["LiveConsult", "OldConsult"]) {
					const parked = AgentRegistry.global().get(id)!;
					expect(parked.status).toBe("parked");
					expect(agentTranscriptStorage(parked)).toBe(laterStore);
					const revive = await factory(parked);
					if (typeof revive !== "function") throw new Error(`${id} not revivable: ${JSON.stringify(revive)}`);
					const revived = localSession(await revive(parked));
					try {
						expect(revived.getActiveToolNames().toSorted()).toEqual(READ_ONLY_TOOLS);
						expect(revived.sessionManager.getCwd()).toBe(f.cwd);
						expect(revived.sessionManager.getStorage()).toBe(laterStore);
					} finally {
						await revived.dispose();
					}
				}
				const failed = AgentRegistry.global().get("FailedConsult")!;
				expect(failed.status).toBe("parked");
				expect(await factory(failed)).toBeUndefined();
				await laterStore.drain();
				expect((await db.row(failedFile))?.content).toBe(failedText);
				expect((await db.row(f.sourceFile))?.content).toBe(sourceText);
			} finally {
				f.authStorage.close();
				setAgentDir(previousAgentDir);
			}
		}, 60_000);

		it("(b) charges the consult only its own spend, never the source turn it copied", async () => {
			await using db = await openLeaseDb(adapter, url!);
			using tempDir = TempDir.createSync("@omp-seance-sql-cost-");
			const previousAgentDir = getAgentDir();
			setAgentDir(path.join(tempDir.path(), "agent"));
			const f = await fixture(tempDir, "consult answer");
			try {
				const store = await db.open({ load: false });
				await saveSource(store, f);
				const consultFile = await consult(store, f, "CostConsult");
				await forgetAgents();

				const laterStore = await db.open({ load: false });
				const source = await SessionManager.open(f.sourceFile, undefined, laterStore);
				const copy = await SessionManager.open(consultFile, undefined, laterStore);
				try {
					// The source pays for its turn, so a zero below is the consult's own spend, not an unread cost.
					expect(source.getUsageStatistics().cost).toBe(SOURCE_COST);
					expect(copy.getEntries()).toContainEqual(expect.objectContaining({ id: "host-reply" }));
					expect(copy.getUsageStatistics().cost).toBe(0);
				} finally {
					await copy.close();
					await source.close();
				}
			} finally {
				f.authStorage.close();
				setAgentDir(previousAgentDir);
			}
		}, 60_000);

		it("(c) keeps the source's contract and model candidates inert in the consult", async () => {
			await using db = await openLeaseDb(adapter, url!);
			using tempDir = TempDir.createSync("@omp-seance-sql-candidates-");
			const previousAgentDir = getAgentDir();
			setAgentDir(path.join(tempDir.path(), "agent"));
			const f = await fixture(tempDir, "consult answer");
			try {
				const store = await db.open({ load: false });
				const sourceText = await saveSource(store, f);
				const consultFile = await consult(store, f, "CandidatesConsult");
				const copied = records((await db.row(consultFile))!.content);
				const byId = (id: string) => copied.find(record => record.id === id);
				// Same tree position, but no reader takes them for the consult's own.
				expect(byId("host-candidates")).toMatchObject({
					type: "custom",
					customType: `source_${MODEL_CANDIDATES_ENTRY_TYPE}`,
				});
				expect(byId("host-init")).toMatchObject({ type: "custom", customType: "source_session_init" });
				expect(copied.filter(record => record.customType === MODEL_CANDIDATES_ENTRY_TYPE)).toEqual([]);
				// The one live contract is the consult's own read-only one.
				const inits = copied.filter(record => record.type === "session_init") as Array<{ agent?: string }>;
				expect(inits.map(init => init.agent)).toEqual(["seance"]);
				expect((await db.row(f.sourceFile))?.content).toBe(sourceText);
			} finally {
				f.authStorage.close();
				setAgentDir(previousAgentDir);
			}
		}, 60_000);
	});
}
