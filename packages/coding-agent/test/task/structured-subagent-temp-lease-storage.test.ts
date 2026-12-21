/**
 * A subagent spawned from a session without a session file gets a temporary
 * artifacts lease in the temp dir; its transcript (`<lease>/<Id>.jsonl`) and
 * its own children's (`<lease>/<Id>/<Id.Sub>.jsonl`) go to the session
 * storage. Under `session.storage: sql` those are rows, not files, so removing
 * the lease directory alone leaves them in the database forever. Cleanup must
 * remove the transcripts from the storage as well as the local directory, and
 * a subagent kept alive past its run keeps its lease until it is released.
 */
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** The tables of the SQLite file at `databasePath`: none until a store's open has run its DDL. */
function sqliteTables(databasePath: string): string[] {
	if (!fs.existsSync(databasePath)) return [];
	const db = new Database(databasePath, { readonly: true });
	try {
		const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
		return (rows as Array<{ name: string }>).map(row => row.name);
	} finally {
		db.close();
	}
}

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
	tools: ["read"],
};

const previous = defaultSessionStorage();
const clients: SQL[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	resetRegisteredArtifactDirsForTests();
	setDefaultSessionStorage(previous);
	for (const client of clients.splice(0)) await client.end();
});

const backends: Array<[string, () => Promise<SessionStorage>]> = [
	["file", async () => new FileSessionStorage()],
	[
		"sql",
		async () => {
			const client = new SQL("sqlite::memory:");
			clients.push(client);
			return SqlSessionStorage.create({ client });
		},
	],
];

/** A session with no session file: the subagent's artifacts are leased in the temp dir. */
function sessionWithoutFile(): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({ "task.isolation.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => [],
		getPlanModeState: () => undefined,
	} as unknown as ToolSession;
}

function result(id: string): SingleResult {
	return {
		index: 0,
		id,
		agent: "worker",
		agentSource: "bundled",
		task: "Inspect the target.",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
}

describe("temporary subagent artifacts lease", () => {
	it.each(backends)("leaves no transcript in the %s storage after cleanup", async (_name, open) => {
		const storage = await open();
		setDefaultSessionStorage(storage);
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
		let artifactsDir = "";
		const transcripts: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir ?? "";
			const own = path.join(artifactsDir, `${options.id}.jsonl`);
			const nested = path.join(artifactsDir, options.id, `${options.id}.Helper.jsonl`);
			await storage.writeText(own, '{"type":"session","id":"child"}\n');
			await storage.writeText(nested, '{"type":"session","id":"grandchild"}\n');
			transcripts.push(own, nested);
			await Bun.write(path.join(artifactsDir, `1.bash.log`), "tool output");
			return result(options.id);
		});

		await runStructuredSubagent({
			session: sessionWithoutFile(),
			invocationKind: "task",
			assignment: "Inspect the target.",
			agent: "worker",
		});

		expect(path.basename(artifactsDir)).toStartWith("omp-task-");
		expect(transcripts.filter(file => storage.existsSync(file))).toEqual([]);
		expect(fs.existsSync(artifactsDir)).toBe(false);
	});

	// A --no-session run installs its configured store opened on first use: the
	// subagent is that first use, and it ends as it does with a store opened at start-up.
	it("opens a store resolved for first use when the subagent writes, and cleanup still removes the rows", async () => {
		using dir = TempDir.createSync("@omp-temp-lease-first-use-");
		const databasePath = dir.join("sessions.db");
		const dsnFile = dir.join("dsn");
		await Bun.write(dsnFile, `sqlite://${databasePath}\n`);
		const storage = await resolveSessionStorage({
			settings: Settings.isolated(),
			env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
			openOnFirstUse: true,
		});
		setDefaultSessionStorage(storage);
		// Nothing ran on the database yet: no table is made.
		expect(sqliteTables(databasePath)).toEqual([]);
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
		let artifactsDir = "";
		const transcripts: string[] = [];
		const presentDuringRun: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir ?? "";
			const own = path.join(artifactsDir, `${options.id}.jsonl`);
			await storage.writeText(own, '{"type":"session","id":"child"}\n');
			transcripts.push(own);
			if (storage.existsSync(own)) presentDuringRun.push(own);
			return result(options.id);
		});

		await runStructuredSubagent({
			session: sessionWithoutFile(),
			invocationKind: "task",
			assignment: "Inspect the target.",
			agent: "worker",
		});

		expect(presentDuringRun).toEqual(transcripts);
		expect(sqliteTables(databasePath)).toContain("omp_session_files");
		expect(transcripts.filter(file => storage.existsSync(file))).toEqual([]);
		expect(fs.existsSync(artifactsDir)).toBe(false);
		await storage.drain();
	});
});

describe("temporary subagent artifacts lease of a kept-alive subagent", () => {
	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("keeps the lease, where a later turn of the subagent saves, until the subagent is released", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected a bundled model");
		let transcript = "";
		let childManager: SessionManager | undefined;
		// The run ends, with no model, as a kept-alive subagent's run ends: its session stays live and idle, adopted
		// by the agent lifecycle with the run's release hook.
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			transcript = path.join(options.artifactsDir ?? "", `${options.id}.jsonl`);
			const manager = await SessionManager.open(transcript, undefined, options.sessionStorage, {
				initialCwd: "/tmp",
				suppressBreadcrumb: true,
			});
			manager.appendMessage({ role: "user", content: "the first turn", timestamp: 1 });
			await manager.flush();
			childManager = manager;
			const child = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
				sessionManager: manager,
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
			});
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				session: child,
				sessionFile: transcript,
				status: "running",
			});
			await executorModule.finalizeSubagentLifecycle({
				id: options.id,
				session: child,
				aborted: false,
				keepAlive: true,
				isolated: false,
				agentIdleTtlMs: 0,
				reviveSession: null,
				onRelease: options.onRelease,
			});
			return result(options.id);
		});

		const execution = await runStructuredSubagent({
			session: sessionWithoutFile(),
			invocationKind: "task",
			assignment: "Inspect the target.",
			agent: "worker",
			detached: false,
		});
		const manager = childManager;
		if (!manager || !AgentRegistry.global().get(execution.result.id)?.session) {
			throw new Error("expected the subagent to stay live");
		}
		// Read before the later turn, whose write would make the transcript again where a removal took it.
		const firstTurnAfterRun =
			fs.existsSync(transcript) && fs.readFileSync(transcript, "utf8").includes("the first turn");
		manager.appendMessage({ role: "user", content: "a later turn", timestamp: 2 });
		const flushed = await manager.flush().then(
			() => true,
			() => false,
		);
		const laterTurnSaved = fs.existsSync(transcript) && fs.readFileSync(transcript, "utf8").includes("a later turn");
		const leaseWhileLive = fs.existsSync(path.dirname(transcript));
		await AgentLifecycleManager.global().release(execution.result.id);

		expect({
			firstTurnAfterRun,
			flushed,
			laterTurnSaved,
			leaseWhileLive,
			leaseAfterRelease: fs.existsSync(path.dirname(transcript)),
		}).toEqual({
			firstTurnAfterRun: true,
			flushed: true,
			laterTurnSaved: true,
			leaseWhileLive: true,
			leaseAfterRelease: false,
		});
	});
});
