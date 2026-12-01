import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { ReadTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

it("lists a parked SQL transcript without parsing its conversation", async () => {
	using dir = TempDir.createSync("@omp-roster-prefix-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const agentDir = root.slice(0, -".jsonl".length);
	const id = "RosterPrefixWorker";
	const child = path.join(agentDir, `${id}.jsonl`);
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp,
		systemPrompt: ["Review the change."],
		task: "Review the change.",
		tools: ["read"],
	});
	const body = JSON.stringify({
		type: "message",
		id: "m1",
		parentId: "init",
		timestamp,
		message: { role: "user", content: "body-only-marker".repeat(180_000), timestamp: 1 },
	});
	const journal = `${header(crypto.randomUUID())}\n${init}\n${body}\n`;
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(child, journal);
		// Older journals can have their whole body in the head row, not in parts.
		await client`UPDATE omp_session_files SET content = ${journal} WHERE path = ${child}`;
		await client`DELETE FROM omp_session_files_parts WHERE path = ${child}`;
		const tool = new ReadTool({
			cwd,
			hasUI: false,
			getSessionFile: () => root,
			getArtifactsDir: () => agentDir,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			sessionManager: { getStorage: () => storage } as unknown as SessionManager,
		} satisfies ToolSession);
		const parseChunk = Bun.JSONL.parseChunk;
		let parserBytes = 0;
		const parse = spyOn(Bun.JSONL, "parseChunk").mockImplementation(input => {
			parserBytes += typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
			return parseChunk(input);
		});
		try {
			const result = await tool.execute("sql-roster-prefix", { path: "history://" });
			const text = result.content.find(part => part.type === "text");
			expect(text?.text).toMatch(/\| RosterPrefixWorker \| parked \|/);
			expect(parserBytes).toBeLessThan(16 * 1024);
		} finally {
			parse.mockRestore();
		}
	} finally {
		await client.end();
	}
});

it("registers a parked SQL advisor transcript without reading past its header", async () => {
	using dir = TempDir.createSync("@omp-roster-advisor-prefix-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const advisorFile = path.join(root.slice(0, -".jsonl".length), "__advisor.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	// What the advisor recorder writes: a header, then messages and no `session_init`.
	// Fewer records than the metadata cap, so a scan that looks for an init reads them all.
	const turns = Array.from({ length: 40 }, (_, index) =>
		JSON.stringify({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? null : `m${index - 1}`,
			timestamp,
			message: {
				role: "user",
				content: "advisor-turn-marker".repeat(3_500),
				timestamp: index,
				synthetic: true,
				attribution: "agent",
			},
		}),
	);
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(advisorFile, `${[header(crypto.randomUUID()), ...turns].join("\n")}\n`);
		const registry = new AgentRegistry();
		const parseChunk = Bun.JSONL.parseChunk;
		let parserBytes = 0;
		const parse = spyOn(Bun.JSONL, "parseChunk").mockImplementation(input => {
			parserBytes += typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
			return parseChunk(input);
		});
		try {
			// The scan the persisted roster runs (`ensurePersistedRoster`).
			await registerPersistedSubagents(registry, root, { hydrateHistory: false, storage });
			const advisor = registry.get(`${MAIN_AGENT_ID}/advisor`);
			expect(advisor?.kind).toBe("advisor");
			expect(advisor?.status).toBe("parked");
			expect(advisor?.createdAt).toBe(Date.parse(timestamp));
			expect(parserBytes).toBeLessThan(16 * 1024);
		} finally {
			parse.mockRestore();
		}
	} finally {
		await client.end();
	}
});
