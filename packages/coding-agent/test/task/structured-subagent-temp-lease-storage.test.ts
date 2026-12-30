/**
 * A subagent spawned from a session without a session file gets a temporary
 * artifacts lease in the temp dir. Its transcript (`<lease>/<Id>.jsonl`) and
 * its own children's (`<lease>/<Id>/<Id.Sub>.jsonl`) are files in the lease
 * under every configured session store, so whatever cleans the host's temporary
 * directory reclaims them with the folder; under `session.storage: sql` no row
 * is written for them, which nothing would reclaim. Nothing in omp removes the
 * lease: after the run ends, the lease, its tool output and its transcripts stay
 * and stay readable, since a parked agent, `agent://<id>` and `history://<id>`
 * still need them.
 */
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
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
import { resetTemporaryLeasesForTests, temporaryLeasesForTests } from "@oh-my-pi/pi-coding-agent/task/temporary-leases";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { TempDir } from "@oh-my-pi/pi-utils";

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

beforeEach(() => {
	// Other files in the same run leave their leases in this thread's table; rows here remove the ones they made.
	resetTemporaryLeasesForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	// Nothing in omp removes a temporary lease: these rows remove the ones they made.
	for (const dir of temporaryLeasesForTests()) fs.rmSync(dir, { recursive: true, force: true });
	resetTemporaryLeasesForTests();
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
	it.each(backends)(
		"keeps the lease, its tool output and its transcripts as files in it after the run ends under the %s store",
		async (name, open) => {
			// If this regresses, the run's end removes the lease or its transcripts, so a parked agent, `agent://<id>` and
			// `history://<id>` lose them; or the transcripts go to the configured store, where a SQL row outlives the folder.
			const storage = await open();
			setDefaultSessionStorage(storage);
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
			let artifactsDir = "";
			const transcripts: Array<[string, string]> = [];
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				artifactsDir = options.artifactsDir ?? "";
				// Where the executor writes the child's transcript, and the child's session its own children's.
				const store = options.sessionStorage ?? defaultSessionStorage();
				const own = path.join(artifactsDir, `${options.id}.jsonl`);
				const nested = path.join(artifactsDir, options.id, `${options.id}.Helper.jsonl`);
				transcripts.push(
					[own, '{"type":"session","id":"child"}\n'],
					[nested, '{"type":"session","id":"grandchild"}\n'],
				);
				for (const [file, content] of transcripts) await store.writeText(file, content);
				await Bun.write(path.join(artifactsDir, "1.bash.log"), "tool output");
				return result(options.id);
			});

			await runStructuredSubagent({
				session: sessionWithoutFile(),
				invocationKind: "task",
				assignment: "Inspect the target.",
				agent: "worker",
			});
			if (storage instanceof SqlSessionStorage) await storage.drain();

			expect(path.basename(artifactsDir)).toStartWith("omp-task-");
			expect(transcripts).toHaveLength(2);
			expect(transcripts.map(([file]) => [file, fs.existsSync(file) && fs.readFileSync(file, "utf8")])).toEqual(
				transcripts,
			);
			// The configured store holds them only when it is file storage itself. Asked asynchronously: a key-indexed
			// store reads a path it has not loaded by its key.
			const inStore: Array<[string, string]> = [];
			for (const transcript of transcripts) if (await storage.exists(transcript[0])) inStore.push(transcript);
			expect(inStore).toEqual(name === "file" ? transcripts : []);
			expect(fs.readFileSync(path.join(artifactsDir, "1.bash.log"), "utf8")).toBe("tool output");
			expect(temporaryLeasesForTests()).toEqual([artifactsDir]);
		},
	);

	// A --no-session run installs its configured store opened on first use. A
	// subagent's transcript in its temporary lease is a file, so it does not open it.
	it("leaves a store resolved for first use unopened, and keeps the subagent's transcript as a file in its lease after the run ends", async () => {
		// If this regresses, the subagent's transcript becomes rows in the database the first write opens, which
		// nothing reclaims, or the run's end removes it with the lease.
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
		const content = '{"type":"session","id":"child"}\n';
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			artifactsDir = options.artifactsDir ?? "";
			const own = path.join(artifactsDir, `${options.id}.jsonl`);
			await (options.sessionStorage ?? defaultSessionStorage()).writeText(own, content);
			transcripts.push(own);
			return result(options.id);
		});

		await runStructuredSubagent({
			session: sessionWithoutFile(),
			invocationKind: "task",
			assignment: "Inspect the target.",
			agent: "worker",
		});
		await storage.drain();

		expect(transcripts).toHaveLength(1);
		expect(sqliteTables(databasePath)).toEqual([]);
		expect(transcripts.map(file => fs.existsSync(file) && fs.readFileSync(file, "utf8"))).toEqual([content]);
		expect(fs.existsSync(artifactsDir)).toBe(true);
	});
});
