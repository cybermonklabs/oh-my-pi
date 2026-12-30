/**
 * Contracts: history:// protocol handler (rework-contracts.md §6), resolved
 * through `InternalUrlRouter.instance().resolve(...)` like real callers.
 *
 * - Bare `history://` renders an index listing registered agent ids.
 * - `history://<id>` with a live ref renders the in-memory transcript.
 * - A parked ref (session null, sessionFile retained) renders read-only from
 *   the JSONL session file.
 * - An unknown id fails with an error listing the known ids.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type InternalResource, InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getInternalUrlSuggestions } from "@oh-my-pi/pi-tui/prompt/internal-url-autocomplete";
import {
	formatCurrentBranchFullHistory,
	HistoryProtocolHandler,
} from "@oh-my-pi/pi-coding-agent/internal-urls/history-protocol";
import {
	hasResolvableTranscript,
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	ensurePersistedRoster,
	lookOnceMore,
	setRosterLookupWaitForTests,
	settledRosterRevision,
} from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, sessionWriterClaimGeneration } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";

import { cfgCompactionExperimentalContextManagement } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { nestedChainJson } from "../../../ai/test/helpers/deep-nesting";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "history-protocol-"));
	try {
		return await fn(dir);
	} finally {
		await removeWithRetries(dir);
	}
}

function fakeLiveSession(messages: unknown[]): AgentSession {
	return { messages } as unknown as AgentSession;
}

function makeToolSession(
	cwd: string,
	sessionFile: string = path.join(cwd, "session.jsonl"),
	overrides: Partial<ToolSession> = {},
): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async toolType => ({
			id: "history-read",
			path: path.join(cwd, "artifacts", `history-read.${toolType}.log`),
		}),
		settings: Settings.isolated(),
		...overrides,
	};
}

/** Minimal current-version session JSONL: header + a linear user/assistant chain. */
function sessionFixtureJsonl(userText = "parked hello", headerId = "fixture-session"): string {
	const timestamp = new Date().toISOString();
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: headerId,
		timestamp,
		cwd: "/tmp",
	};
	const userEntry = {
		type: "message",
		id: "m1",
		parentId: null,
		timestamp,
		message: { role: "user", content: userText, timestamp: 1 },
	};
	const assistantEntry = {
		type: "message",
		id: "m2",
		parentId: "m1",
		timestamp,
		message: {
			role: "assistant",
			content: [{ type: "text", text: "parked reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			usage: {},
			stopReason: "stop",
			timestamp: 2,
		},
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(userEntry)}\n${JSON.stringify(assistantEntry)}\n`;
}

interface SqliteForeignLookup {
	dir: string;
	database: string;
	rootFile: string;
	callerDir: string;
	localWorker: string;
	storage: SqlSessionStorage;
	registry: AgentRegistryApi;
	read(): Promise<InternalResource>;
}

async function withSqliteForeignLookup(run: (fixture: SqliteForeignLookup) => Promise<void>): Promise<void> {
	await withTempDir(async dir => {
		const database = `sqlite://${path.join(dir, "sessions.db")}`;
		const client = new SQL(database);
		try {
			const storage = await SqlSessionStorage.create({ client });
			const rootFile = path.join(dir, "a", "main.jsonl");
			const callerDir = path.join(dir, "a", "main");
			const foreign = path.join(dir, "b", "main", "Worker.jsonl");
			await storage.writeText(rootFile, sessionFixtureJsonl("caller", "root-a"));
			await storage.writeText(
				foreign,
				sessionFixtureJsonl("foreign", "worker-b").replace("parked reply", "foreign worker progress"),
			);
			const registry = AgentRegistry.global();
			registry.register({ id: "Main", displayName: "main", kind: "main", session: null, sessionFile: rootFile });
			registry.register({
				id: "Worker",
				displayName: "foreign worker",
				kind: "sub",
				session: null,
				sessionFile: foreign,
				status: "parked",
				storage,
			});
			const router = InternalUrlRouter.instance();
			await run({
				dir,
				database,
				rootFile,
				callerDir,
				localWorker: path.join(callerDir, "Worker.jsonl"),
				storage,
				registry,
				read: () => router.resolve("agent://Worker", { sessionFile: rootFile, storage }),
			});
		} finally {
			await client.end();
		}
	});
}

/** Write `body` to `file` from another process, which this process's directory stamps must notice. */
function writeInChild(dir: string, file: string, body: string): void {
	const script = path.join(dir, `write-${Bun.nanoseconds()}.ts`);
	nodeFs.writeFileSync(script, "const [file, body] = process.argv.slice(2);\nawait Bun.write(file, body);\n");
	const child = Bun.spawnSync([process.execPath, script, file, body]);
	expect({ status: child.exitCode, error: child.stderr.toString() }).toEqual({ status: 0, error: "" });
}

function currentBranchFixture(): SessionEntry[] {
	const timestamp = new Date().toISOString();
	return [
		{
			type: "message",
			id: "before-first-compaction",
			parentId: null,
			timestamp,
			message: { role: "user", content: "oldest raw request survives", timestamp: 1 },
		},
		{
			type: "compaction",
			id: "first-compaction",
			parentId: "before-first-compaction",
			timestamp,
			summary: "first compacted window",
			firstKeptEntryId: "between-compactions",
			tokensBefore: 100,
		},
		{
			type: "message",
			id: "between-compactions",
			parentId: "first-compaction",
			timestamp,
			message: { role: "user", content: "middle raw request survives", timestamp: 2 },
		},
		{
			type: "compaction",
			id: "second-compaction",
			parentId: "between-compactions",
			timestamp,
			summary: "second compacted window",
			firstKeptEntryId: "latest-entry",
			tokensBefore: 200,
		},
		{
			type: "reset_boundary",
			id: "window-reset",
			parentId: "second-compaction",
			timestamp,
		},
		{
			type: "message",
			id: "latest-entry",
			parentId: "window-reset",
			timestamp,
			message: { role: "user", content: "latest raw request survives", timestamp: 3 },
		},
	] as unknown as SessionEntry[];
}

describe("history:// protocol", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
	});

	afterEach(() => {
		InternalUrlRouter.resetForTests();
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
	});

	it("bare history:// renders an index listing registered agents", async () => {
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([]),
			status: "idle",
		});

		const resource = await InternalUrlRouter.instance().resolve("history://");

		expect(resource.contentType).toBe("text/markdown");
		expect(resource.content).toContain("# Agents");
		expect(resource.content).toContain("| HubAgent | idle | sub |");
	});

	it("history://<id> renders a live ref's in-memory transcript", async () => {
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([{ role: "user", content: "hello from live", timestamp: 1 }]),
			status: "idle",
		});

		const resource = await InternalUrlRouter.instance().resolve("history://HubAgent");

		expect(resource.content).toContain("# HubAgent (idle)");
		expect(resource.content).toContain("## user");
		expect(resource.content).toContain("hello from live");
		expect(resource.notes).toContain("Source: live session");
	});

	it("preserves the existing bare history://current named-agent route", async () => {
		AgentRegistry.global().register({
			id: "current",
			displayName: "named current",
			kind: "sub",
			session: fakeLiveSession([{ role: "user", content: "named current transcript", timestamp: 1 }]),
			status: "idle",
		});

		const resource = await InternalUrlRouter.instance().resolve("history://current");

		expect(resource.content).toContain("named current transcript");
	});

	it("renders full execution output and metadata in current-branch history", () => {
		const content = formatCurrentBranchFullHistory([
			{
				type: "message",
				id: "bash-entry",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: {
					role: "bashExecution",
					command: "git status",
					output: "working tree clean",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 1,
				},
			},
			{
				type: "message",
				id: "python-entry",
				parentId: "bash-entry",
				timestamp: new Date().toISOString(),
				message: {
					role: "pythonExecution",
					code: "print('ok')",
					output: "ok",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 2,
				},
			},
		] as unknown as SessionEntry[]);

		expect(content).toContain("working tree clean");
		expect(content).toContain('"truncated": false');
		expect(content).toContain("print('ok')");
		expect(content).toContain("Output:");
	});

	it("retains every assistant block variant in current-branch full history", () => {
		const longPayload = `research finding ${"x".repeat(5200)}`;
		const content = formatCurrentBranchFullHistory([
			{
				type: "message",
				id: "assistant-entry",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "answer text" },
						{ type: "thinking", thinking: "visible reasoning" },
						{ type: "redactedThinking", data: "ENCRYPTED-BLOB" },
						{
							type: "anthropicServerTool",
							block: {
								type: "server_tool_use",
								id: "srvtoolu_1",
								name: "web_search",
								input: { query: "release migration guide" },
								caller: "assistant",
							},
						},
						{
							type: "anthropicServerTool",
							block: {
								type: "web_search_tool_result",
								tool_use_id: "srvtoolu_1",
								content: [
									{
										type: "web_search_result",
										url: "https://example.com",
										title: "result",
										encrypted_index: 0,
									},
								],
								result: longPayload,
							},
						},
						{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
						{ type: "fallback", from: { model: "claude-primary" }, to: { model: "claude-backup" } },
					],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "test-model",
					usage: {},
					stopReason: "stop",
					timestamp: 3,
				},
			},
		] as unknown as SessionEntry[]);

		expect(content).toContain("answer text");
		expect(content).toContain("visible reasoning");
		// Redacted reasoning stays opaque: the marker is present, the blob is not.
		expect(content).toContain("[redacted thinking:");
		expect(content).not.toContain("ENCRYPTED-BLOB");
		// The complete retained server block survives, including non-core
		// metadata like `caller`, with no truncation of long payloads.
		expect(content).toContain("#### server tool: server_tool_use");
		expect(content).toContain('"caller": "assistant"');
		expect(content).toContain("release migration guide");
		expect(content).toContain("#### server tool: web_search_tool_result");
		expect(content).toContain(longPayload);
		// Image blocks render as metadata without base64 bytes.
		expect(content).toContain("[image: image/png,");
		expect(content).not.toContain("aGVsbG8=");
		expect(content).toContain("[provider fallback: claude-primary to claude-backup]");
	});

	it("renders the caller-bound branch's full pre-compaction transcript without a disk source", async () => {
		const branch = currentBranchFixture();
		const siblingOnly = "sibling branch text must not leak";
		const resource = await InternalUrlRouter.instance().resolve("history://current/full", {
			experimentalContextManagement: true,
			getSessionBranch: () => branch,
		});

		expect(resource.content).toContain("oldest raw request survives");
		expect(resource.content).toContain("middle raw request survives");
		expect(resource.content).toContain("latest raw request survives");
		expect(resource.content).toContain("Entry first-compaction · compaction");
		expect(resource.content).toContain("Entry window-reset · reset_boundary");
		expect(resource.content).not.toContain(siblingOnly);
		expect(resource.sourcePath).toBeUndefined();
	});

	// A branch's entries nest as deep as JSON.parse reads (400,000 levels); JSON.stringify gives out at 40,000.
	it("renders entries nested deeper than JSON.stringify recurses, without indentation", async () => {
		const deepText = nestedChainJson();
		const timestamp = new Date(0).toISOString();
		const branch = [
			{
				type: "message",
				id: "deep-call",
				parentId: null,
				timestamp,
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "call-1", name: "inspect", arguments: { tree: JSON.parse(deepText) } },
					],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "test-model",
					usage: {},
					stopReason: "toolUse",
					timestamp: 1,
				},
			},
			{
				type: "custom",
				id: "deep-custom",
				parentId: "deep-call",
				timestamp,
				customType: "probe",
				data: JSON.parse(deepText),
			},
		] as unknown as SessionEntry[];

		const resource = await InternalUrlRouter.instance().resolve("history://current/full", {
			experimentalContextManagement: true,
			getSessionBranch: () => branch,
		});

		const fence = (json: string): string => `\`\`\`json\n${json}\n\`\`\``;
		expect(resource.content).toContain("#### tool call: inspect (call-1)");
		expect(resource.content).toContain(fence(`{"tree":${deepText}}`));
		const custom = `{"type":"custom","id":"deep-custom","parentId":"deep-call","timestamp":"${timestamp}","customType":"probe","data":${deepText}}`;
		expect(resource.content).toContain(fence(custom));
	}, 20_000);

	it("rejects current/full when disabled or without a caller-bound branch", async () => {
		await expect(
			InternalUrlRouter.instance().resolve("history://current/full", {
				experimentalContextManagement: false,
				getSessionBranch: currentBranchFixture,
			}),
		).rejects.toThrow("experimentalContextManagement");
		await expect(
			InternalUrlRouter.instance().resolve("history://current/full", {
				experimentalContextManagement: true,
			}),
		).rejects.toThrow("bound live session branch");
	});

	it("rejects malformed current history routes without consulting agent history", async () => {
		await expect(
			InternalUrlRouter.instance().resolve("history://current/full?unexpected=true", {
				experimentalContextManagement: true,
				getSessionBranch: currentBranchFixture,
			}),
		).rejects.toThrow("Invalid history://current route");
		await expect(
			InternalUrlRouter.instance().resolve("history://current/extra", {
				experimentalContextManagement: true,
				getSessionBranch: currentBranchFixture,
			}),
		).rejects.toThrow("Invalid history://current route");
	});

	it("read applies selectors to caller-bound full history", async () => {
		const settings = Settings.isolated();
		cfgCompactionExperimentalContextManagement.set(settings, true);
		const branch = currentBranchFixture();
		const manager = {
			getBranch: () => branch,
			getSessionId: () => "current-session",
		} as unknown as NonNullable<ToolSession["sessionManager"]>;
		// The caller's session file and artifacts sit in a dir of this case's own: under the shared temp dir
		// the lookup would list `<tmp>/session/`, where another process's transcript could answer for an agent.
		using tmp = TempDir.createSync("@history-protocol-caller-");
		const tool = new ReadTool(
			makeToolSession(tmp.path(), undefined, {
				settings,
				getSessionId: () => "current-session",
				sessionManager: manager,
			}),
		);

		const result = await tool.execute("current-history-range", { path: "history://current/full:1-1" });
		const output = result.content.find(content => content.type === "text");

		expect(output?.type).toBe("text");
		if (output?.type !== "text") throw new Error("Expected text output");
		expect(output.text).toContain("# Current branch — full history");
		expect(output.text).not.toContain("oldest raw request survives");
	});

	it("read applies line selectors to history transcripts", async () => {
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([{ role: "user", content: "hello from live", timestamp: 1 }]),
			status: "idle",
		});
		using tmp = TempDir.createSync("@history-protocol-caller-");
		const tool = new ReadTool(makeToolSession(tmp.path()));

		const result = await tool.execute("history-range", { path: "history://HubAgent:1-1" });
		const output = result.content.find(content => content.type === "text");

		expect(output?.type).toBe("text");
		if (output?.type !== "text") throw new Error("Expected text output");
		expect(output.text).toContain("# HubAgent (idle)");
		expect(output.text).not.toContain("hello from live");
	});

	it("reads a closed raw history range without appending paging text", async () => {
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([{ role: "user", content: "hello from live", timestamp: 1 }]),
			status: "idle",
		});
		const resource = await InternalUrlRouter.instance().resolve("history://HubAgent");
		using tmp = TempDir.createSync("@history-protocol-caller-");
		const result = await new ReadTool(makeToolSession(tmp.path())).execute("history-raw-range", {
			path: "history://HubAgent:raw:1-2",
		});
		const output = result.content.find(content => content.type === "text");

		expect(output?.type).toBe("text");
		if (output?.type !== "text") throw new Error("Expected text output");
		expect(output.text).toBe(resource.content.split("\n").slice(0, 2).join("\n"));
	});

	it("resolves agent ids case-insensitively", async () => {
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([{ role: "user", content: "hello from live", timestamp: 1 }]),
			status: "idle",
		});

		const resource = await InternalUrlRouter.instance().resolve("history://hubagent");
		expect(resource.content).toContain("# HubAgent (idle)");
	});

	it("history://<id> renders a parked ref read-only from its session file", async () => {
		await withTempDir(async dir => {
			const sessionFile = path.join(dir, "parked.jsonl");
			await Bun.write(sessionFile, sessionFixtureJsonl());
			AgentRegistry.global().register({
				id: "Sleeper",
				displayName: "task",
				kind: "sub",
				session: null,
				sessionFile,
				status: "parked",
			});

			const resource = await InternalUrlRouter.instance().resolve("history://Sleeper");

			expect(resource.content).toContain("# Sleeper (parked)");
			expect(resource.content).toContain("parked hello");
			expect(resource.content).toContain("parked reply");
			expect(resource.sourcePath).toBe(sessionFile);
			expect(resource.notes?.join("\n")).toContain("read-only");
		});
	});

	it("rejects an unknown id with the list of known agents", async () => {
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([]),
			status: "idle",
		});

		const error = await InternalUrlRouter.instance()
			.resolve("history://Nope")
			.then(
				() => null,
				err => err as Error,
			);

		expect(error).toBeInstanceOf(Error);
		expect(error?.message).toContain("Unknown agent: Nope");
		expect(error?.message).toContain("HubAgent");
	});

	it("rejects a ref with neither session nor session file", async () => {
		AgentRegistry.global().register({
			id: "Husk",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: null,
			status: "aborted",
		});

		const error = await InternalUrlRouter.instance()
			.resolve("history://Husk")
			.then(
				() => null,
				err => err as Error,
			);

		expect(error?.message).toContain("no transcript");
	});

	it("history://<id> reports a just-registered running worker instead of erroring", async () => {
		AgentRegistry.global().register({
			id: "FreshWorker",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: null,
			status: "running",
			createdAt: Date.now() - 5_000,
		});

		const resource = await InternalUrlRouter.instance().resolve("history://FreshWorker");

		expect(resource.contentType).toBe("text/markdown");
		expect(resource.content).toContain("# FreshWorker (running)");
		expect(resource.content).toContain("No transcript has been written yet.");
		expect(resource.content).toMatch(/Started \d+s ago\./);
		expect(resource.notes).toContain("Source: agent registry (no transcript yet)");
	});

	it("hides advisor transcripts from the index and direct lookup", async () => {
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([]),
			status: "idle",
		});
		AgentRegistry.global().register({
			id: "Main/advisor",
			displayName: "advisor",
			kind: "advisor",
			session: fakeLiveSession([{ role: "user", content: "should stay hidden", timestamp: 1 }]),
			status: "parked",
		});
		AgentRegistry.global().register({
			id: "AdvisorProbe",
			displayName: "advisor",
			kind: "advisor",
			session: fakeLiveSession([{ role: "user", content: "should stay hidden", timestamp: 1 }]),
			status: "parked",
		});

		// Index lists the subagent but never the advisor.
		const index = await InternalUrlRouter.instance().resolve("history://");
		expect(index.content).toContain("HubAgent");
		expect(index.content).not.toContain("advisor");

		// Direct lookup of an advisor-kind ref is reported as unknown — the driving
		// agent must not be able to read it via history://.
		const error = await InternalUrlRouter.instance()
			.resolve("history://AdvisorProbe")
			.then(
				() => null,
				err => err as Error,
			);
		expect(error).toBeInstanceOf(Error);
		expect(error?.message).toContain("Unknown agent");
	});

	it("omits advisor refs from history:// completions", async () => {
		// Completion lists every ref's `<sessionFile minus .jsonl>/` dir: this one is the case's own.
		using tmp = TempDir.createSync("@history-protocol-advisor-");
		AgentRegistry.global().register({
			id: "HubAgent",
			displayName: "task",
			kind: "sub",
			session: fakeLiveSession([]),
			status: "idle",
		});
		AgentRegistry.global().register({
			id: "AdvisorProbe",
			displayName: "advisor",
			kind: "advisor",
			session: null,
			sessionFile: tmp.join("x", "__advisor.jsonl"),
			status: "parked",
		});

		const completions = await new HistoryProtocolHandler().complete();
		const values = completions.map(c => c.value);
		expect(values).toContain("HubAgent");
		expect(values).not.toContain("AdvisorProbe");
	});

	it("history://<id> serves an unregistered subagent's transcript from disk", async () => {
		await withTempDir(async dir => {
			const sessionFile = path.join(dir, "session.jsonl");
			const artifactsDir = sessionFile.slice(0, -6);
			await fs.mkdir(artifactsDir, { recursive: true });
			await Bun.write(path.join(artifactsDir, "Sub1.jsonl"), sessionFixtureJsonl());
			// Only Main is registered; Sub1 exists solely on disk.
			AgentRegistry.global().register({
				id: "Main",
				displayName: "main",
				kind: "main",
				session: {
					messages: [],
					sessionManager: { getArtifactsDir: () => artifactsDir },
				} as unknown as AgentSession,
				sessionFile,
				status: "idle",
			});

			const resource = await InternalUrlRouter.instance().resolve("history://Sub1");
			expect(resource.content).toContain("# Sub1 (on disk)");
			expect(resource.content).toContain("parked hello");
			expect(resource.sourcePath).toBe(path.join(artifactsDir, "Sub1.jsonl"));
			expect(resource.notes?.join("\n")).toContain("unregistered");
		});
	});

	it("resolves an on-disk-only transcript case-insensitively", async () => {
		await withTempDir(async dir => {
			const sessionFile = path.join(dir, "session.jsonl");
			const artifactsDir = sessionFile.slice(0, -6);
			await fs.mkdir(artifactsDir, { recursive: true });
			await Bun.write(path.join(artifactsDir, "AuthLoader.jsonl"), sessionFixtureJsonl());
			AgentRegistry.global().register({
				id: "Main",
				displayName: "main",
				kind: "main",
				session: {
					messages: [],
					sessionManager: { getArtifactsDir: () => artifactsDir },
				} as unknown as AgentSession,
				sessionFile,
				status: "idle",
			});

			const resource = await InternalUrlRouter.instance().resolve("history://authloader");
			expect(resource.content).toContain("# AuthLoader (on disk)");
		});
	});

	it("bare history:// and completions include on-disk agents but never advisor transcripts", async () => {
		await withTempDir(async dir => {
			const sessionFile = path.join(dir, "session.jsonl");
			const artifactsDir = sessionFile.slice(0, -6);
			await fs.mkdir(artifactsDir, { recursive: true });
			await Bun.write(path.join(artifactsDir, "Sub1.jsonl"), sessionFixtureJsonl());
			await Bun.write(path.join(artifactsDir, "__advisor.jsonl"), sessionFixtureJsonl());
			AgentRegistry.global().register({
				id: "Main",
				displayName: "main",
				kind: "main",
				session: {
					messages: [],
					sessionManager: { getArtifactsDir: () => artifactsDir },
				} as unknown as AgentSession,
				sessionFile,
				status: "idle",
			});

			const index = await InternalUrlRouter.instance().resolve("history://");
			expect(index.content).toContain("| Sub1 | on disk |");
			expect(index.content).not.toContain("__advisor");

			const completions = await new HistoryProtocolHandler().complete();
			const values = completions.map(c => c.value);
			expect(values).toContain("Sub1");
			expect(values).not.toContain("__advisor");
		});
	});

	it("resolves a nested child transcript one level deeper on disk", async () => {
		await withTempDir(async dir => {
			const sessionFile = path.join(dir, "session.jsonl");
			const artifactsDir = sessionFile.slice(0, -6);
			const childDir = path.join(artifactsDir, "Parent");
			await fs.mkdir(childDir, { recursive: true });
			await Bun.write(path.join(childDir, "Parent.Child.jsonl"), sessionFixtureJsonl());
			AgentRegistry.global().register({
				id: "Main",
				displayName: "main",
				kind: "main",
				session: {
					messages: [],
					sessionManager: { getArtifactsDir: () => artifactsDir },
				} as unknown as AgentSession,
				sessionFile,
				status: "idle",
			});

			const resource = await InternalUrlRouter.instance().resolve("history://Parent.Child");
			expect(resource.content).toContain("# Parent.Child (on disk)");
		});
	});

	it("serves a seance only the consulted source's transcript tree, read in place", async () => {
		using tempDir = TempDir.createSync("@omp-history-seance-");
		const dir = tempDir.path();
		const cwd = path.join(dir, "project");
		const sourceArtifacts = path.join(dir, "source", "source");
		const childFile = path.join(sourceArtifacts, "Sub1.jsonl");
		const grandchildFile = path.join(sourceArtifacts, "Sub1", "Sub1.Grandchild.jsonl");
		await Bun.write(childFile, sessionFixtureJsonl("source child history"));
		await Bun.write(grandchildFile, sessionFixtureJsonl("source grandchild history", "grandchild"));
		const externalArtifacts = path.join(dir, "external-artifacts");
		await Bun.write(path.join(externalArtifacts, "ExternalOnly.jsonl"), sessionFixtureJsonl("external transcript"));
		registerArtifactsDir(externalArtifacts);
		AgentRegistry.global().register({
			id: "ForeignOnly",
			displayName: "foreign only",
			kind: "sub",
			session: fakeLiveSession([{ role: "user", content: "outside the source", timestamp: 1 }]),
			status: "running",
		});
		const forkFile = path.join(dir, "forks", "Seance.jsonl");
		const context = {
			session: makeToolSession(cwd, forkFile, { seanceSourceArtifactsDir: sourceArtifacts }),
			sessionFile: forkFile,
		};
		const router = InternalUrlRouter.instance();

		const child = await router.resolve("history://Sub1", context);
		expect(child.content).toContain("source child history");
		expect(child.sourcePath).toBe(childFile);
		expect(await router.locate("history://Sub1.Grandchild", context)).toBe(grandchildFile);
		const index = await router.resolve("history://", context);
		expect(index.content).toContain("| Sub1 | on disk |");
		expect(index.content).toContain("| Sub1.Grandchild | on disk |");
		expect(index.content).not.toContain("ForeignOnly");
		expect(index.content).not.toContain("ExternalOnly");
		await expect(router.resolve("history://ForeignOnly", context)).rejects.toThrow("Unknown agent: ForeignOnly");
		await expect(router.resolve("history://ExternalOnly", context)).rejects.toThrow("Unknown agent: ExternalOnly");

		// The editor binds the seance scope as a scalar, without a tool session.
		const seanceSuggestions = await getInternalUrlSuggestions("history://", cwd, undefined, () => ({
			cwd,
			sessionFile: forkFile,
			seanceSourceArtifactsDir: sourceArtifacts,
		}));
		expect(seanceSuggestions?.items.map(item => item.value).toSorted()).toEqual([
			"history://Sub1",
			"history://Sub1.Grandchild",
		]);
		const ordinarySuggestions = await getInternalUrlSuggestions("history://", cwd, undefined, () => ({ cwd }));
		const ordinaryValues = ordinarySuggestions?.items.map(item => item.value) ?? [];
		expect(ordinaryValues).toContain("history://ForeignOnly");
		expect(ordinaryValues).toContain("history://ExternalOnly");
	});

	it("keeps a seance fork's foreign source children out of the parent's history", async () => {
		using tempDir = TempDir.createSync("@omp-history-seance-parent-");
		const dir = tempDir.path();
		const cwd = path.join(dir, "project");
		const foreignSource = path.join(dir, "foreign", "source.jsonl");
		await Bun.write(foreignSource, sessionFixtureJsonl("foreign root history", "foreign-root"));
		await Bun.write(
			path.join(dir, "foreign", "source", "ForeignChild.jsonl"),
			sessionFixtureJsonl("foreign child history"),
		);
		const parentFile = path.join(dir, "parent", "main.jsonl");
		await Bun.write(parentFile, sessionFixtureJsonl("parent history", "parent-root"));
		const seance = await SessionManager.forkFrom(foreignSource, cwd, undefined, undefined, {
			seance: true,
			suppressBreadcrumb: true,
			sessionFile: path.join(dir, "parent", "main", "Seance.jsonl"),
		});
		await seance.close();

		const context = { session: makeToolSession(cwd, parentFile), sessionFile: parentFile };
		const router = InternalUrlRouter.instance();
		const index = await router.resolve("history://", context);
		expect(index.content).toMatch(/\| Seance \| parked \|/);
		expect(index.content).not.toContain("ForeignChild");
		await expect(router.resolve("history://ForeignChild", context)).rejects.toThrow("Unknown agent: ForeignChild");
	});

	it("does not infer seance scope from a custom agent name", async () => {
		await withTempDir(async dir => {
			const cwd = path.join(dir, "project");
			await fs.mkdir(cwd, { recursive: true });
			const rootFile = path.join(dir, "ordinary-root.jsonl");
			await Bun.write(rootFile, sessionFixtureJsonl("ordinary root history", "ordinary-root"));
			AgentRegistry.global().register({
				id: "ForeignOnly",
				displayName: "foreign",
				kind: "sub",
				session: fakeLiveSession([{ role: "user", content: "outside the fork", timestamp: 1 }]),
				status: "running",
			});

			const session = Object.assign(makeToolSession(cwd, rootFile), {
				agentName: "seance",
				restrictToolNames: true,
			});
			const context = { session, sessionFile: rootFile };
			const index = await InternalUrlRouter.instance().resolve("history://", context);
			expect(index.content).toContain("| ForeignOnly | running");
			const transcript = await InternalUrlRouter.instance().resolve("history://ForeignOnly", context);
			expect(transcript.content).toContain("outside the fork");
			const completions = await new HistoryProtocolHandler().complete(undefined, context);
			expect(completions.map(completion => completion.value)).toContain("ForeignOnly");
		});
	});

	it("skips a registered artifact candidate that is a file", async () => {
		await withTempDir(async dir => {
			const candidate = path.join(dir, "not-a-directory");
			await Bun.write(candidate, "not a directory");
			registerArtifactsDir(candidate);

			await expect(new HistoryProtocolHandler().complete()).resolves.toEqual([]);
		});
	});

	it("read history:// refreshes the caller root before resolving a shared parked id", async () => {
		await withTempDir(async dir => {
			const rootA = path.join(dir, "a", "main.jsonl");
			const rootB = path.join(dir, "b", "main.jsonl");
			const childA = path.join(dir, "a", "main", "Worker.jsonl");
			const childB = path.join(dir, "b", "main", "Worker.jsonl");
			const header = (id: string) =>
				JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id,
					timestamp: new Date().toISOString(),
					cwd: "/tmp",
				});
			const transcript = (secret: string) =>
				`${header(`fixture-${secret}`)}\n${JSON.stringify({
					type: "message",
					id: `m-${secret}`,
					parentId: null,
					timestamp: new Date().toISOString(),
					message: { role: "user", content: `hello from root ${secret}`, timestamp: 1 },
				})}\n`;
			await Bun.write(rootA, `${header("a")}\n`);
			await Bun.write(rootB, `${header("b")}\n`);
			await Bun.write(childA, transcript("A"));
			await Bun.write(childB, transcript("B"));
			AgentRegistry.global().register({
				id: "Main",
				displayName: "main",
				kind: "main",
				session: null,
				sessionFile: rootA,
				status: "running",
			});
			// B's scan ran first: the process-global Worker ref targets B's file.
			AgentRegistry.global().register({
				id: "Worker",
				displayName: "task",
				kind: "sub",
				session: null,
				sessionFile: childB,
				status: "parked",
			});

			// The read threads the caller session file into the resolver, which
			// refreshes the caller root and replaces the stale parked ref.
			const tool = new ReadTool(makeToolSession(dir, rootA));
			const result = await tool.execute("history-root-a", { path: "history://Worker" });
			const output = result.content.find(part => part.type === "text");
			expect(output?.type).toBe("text");
			if (output?.type !== "text") throw new Error("Expected text output");
			expect(output.text).toContain("hello from root A");
			expect(output.text).not.toContain("hello from root B");
			expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childA);
		});
	});

	it("keeps a listed foreign parked transcript readable after Main switches roots", async () => {
		await withTempDir(async dir => {
			const rootA = path.join(dir, "a", "main.jsonl");
			const rootB = path.join(dir, "b", "main.jsonl");
			const foreignFile = path.join(dir, "b", "main", "OnlyForeign.jsonl");
			await Bun.write(rootA, sessionFixtureJsonl("root A", "a"));
			await Bun.write(rootB, sessionFixtureJsonl("root B", "b"));
			await Bun.write(foreignFile, sessionFixtureJsonl("retained text from B", "only-foreign"));
			const registry = AgentRegistry.global();
			registry.register({
				id: "OnlyForeign",
				displayName: "foreign child",
				kind: "sub",
				session: null,
				sessionFile: foreignFile,
				status: "parked",
			});
			// Main now points to A. No registry artifact directory lists the parent of B's transcript.
			registry.register({ id: "Main", displayName: "main", kind: "main", session: null, sessionFile: rootA });

			const context = { sessionFile: rootA };
			const router = InternalUrlRouter.instance();
			const index = await router.resolve("history://", context);
			expect(index.content).toContain("| OnlyForeign | parked |");
			expect(await hasResolvableTranscript("OnlyForeign")).toBe(true);
			for (const id of ["OnlyForeign", "onlyforeign"]) {
				expect(await router.locate(`history://${id}`, context)).toBe(foreignFile);
				expect(await router.resolve(`history://${id}`, context)).toMatchObject({
					sourcePath: foreignFile,
					content: expect.stringContaining("retained text from B"),
				});
			}
		});
	});

	it("prefers a caller transcript that a refreshed roster cannot register to a foreign parked ref", async () => {
		await withTempDir(async dir => {
			const rootFile = path.join(dir, "a", "main.jsonl");
			const localFile = path.join(dir, "a", "main", "Worker.jsonl");
			const foreignFile = path.join(dir, "b", "main", "Worker.jsonl");
			await Bun.write(rootFile, sessionFixtureJsonl("root A", "a"));
			await Bun.write(foreignFile, sessionFixtureJsonl("foreign worker", "foreign-worker"));
			const registry = AgentRegistry.global();
			registry.register({ id: "Main", displayName: "main", kind: "main", session: null, sessionFile: rootFile });
			registry.register({
				id: "Worker",
				displayName: "foreign worker",
				kind: "sub",
				session: null,
				sessionFile: foreignFile,
				status: "parked",
			});
			const storage = new FileSessionStorage();
			const context = { sessionFile: rootFile, storage };
			const router = InternalUrlRouter.instance();
			expect(await router.locate("history://Worker", context)).toBe(foreignFile);
			const revision = settledRosterRevision(registry, rootFile);
			expect(revision).toBeDefined();

			// A header-only transcript is readable but is not offered as a parked agent.
			// Every bun test process shares one lease directory: claim an id no other run uses.
			const localId = `local-worker-${path.basename(dir)}`;
			const [header] = sessionFixtureJsonl("", localId).split("\n", 1);
			await Bun.write(localFile, `${header}\n`);
			const release = storage.claimSession(localId, localFile, { writer: true });
			if (!release) throw new Error("Writer claim failed");
			release();
			await lookOnceMore(registry, () => undefined, context);
			const refreshed = settledRosterRevision(registry, rootFile);
			expect(refreshed ?? 0).toBeGreaterThan(revision ?? 0);
			expect(await router.locate("history://Worker", context)).toBe(localFile);
			expect(await router.resolve("history://Worker", context)).toMatchObject({
				sourcePath: localFile,
				content: expect.not.stringContaining("foreign worker"),
			});
			expect(registry.get("Worker")?.sessionFile).toBe(foreignFile);
		});
	});

	it("serves an exact caller transcript written by another process before a case-insensitive caller ref", async () => {
		await withTempDir(async dir => {
			const rootFile = path.join(dir, "a", "main.jsonl");
			const lowerLocal = path.join(dir, "a", "main", "worker.jsonl");
			const exactLocal = path.join(dir, "a", "main", "Worker.jsonl");
			await Bun.write(rootFile, sessionFixtureJsonl("root A", "a"));
			await Bun.write(lowerLocal, sessionFixtureJsonl("lower worker", "lower"));
			const registry = AgentRegistry.global();
			registry.register({ id: "Main", displayName: "main", kind: "main", session: null, sessionFile: rootFile });
			const context = { sessionFile: rootFile, storage: new FileSessionStorage() };
			const router = InternalUrlRouter.instance();
			expect(await router.locate("history://Worker", context)).toBe(lowerLocal);
			expect(registry.get("worker")?.sessionFile).toBe(lowerLocal);
			expect(settledRosterRevision(registry, rootFile)).toBeDefined();

			writeInChild(dir, exactLocal, sessionFixtureJsonl("exact worker", "exact"));
			expect(await router.locate("history://Worker", context)).toBe(exactLocal);
			expect((await router.resolve("history://Worker", context)).sourcePath).toBe(exactLocal);
			expect(await router.locate("history://worker", context)).toBe(lowerLocal);
		});
	});

	it.each([
		["history", "root", "file"],
		["history", "nested", "file"],
		["history", "new root directory", "file"],
		["agent", "nested", "file"],
		["agent", "nested", "sqlite"],
		["history", "root", "sqlite"],
		["agent", "root", "sqlite"],
	] as const)(
		"finds a caller transcript added by another process after a foreign %s:// read (%s, %s)",
		async (scheme, layout, backend) => {
			await withTempDir(async dir => {
				const rootFile = path.join(dir, "a", "main.jsonl");
				const id = layout === "nested" ? "Lead.Worker" : "Worker";
				const localDir = layout === "nested" ? path.join(dir, "a", "main", "Lead") : path.join(dir, "a", "main");
				const localFile = path.join(localDir, `${id}.jsonl`);
				const foreignFile = path.join(dir, "b", "main", `${id}.jsonl`);
				const database = backend === "sqlite" ? `sqlite://${path.join(dir, "sessions.db")}` : undefined;
				const client = database ? new SQL(database) : undefined;
				try {
					const storage = client ? await SqlSessionStorage.create({ client }) : new FileSessionStorage();
					await storage.writeText(rootFile, sessionFixtureJsonl("root A", "a"));
					if (!client && layout !== "new root directory") await fs.mkdir(localDir, { recursive: true });
					if (layout === "nested") {
						await storage.writeText(
							path.join(dir, "a", "main", "Lead.jsonl"),
							sessionFixtureJsonl("lead A", "lead-a"),
						);
					}
					await storage.writeText(
						foreignFile,
						sessionFixtureJsonl("foreign worker", "foreign-worker").replace(
							"parked reply",
							"foreign worker progress",
						),
					);
					const registry = AgentRegistry.global();
					registry.register({
						id: "Main",
						displayName: "main",
						kind: "main",
						session: null,
						sessionFile: rootFile,
					});
					registry.register({
						id,
						displayName: "foreign worker",
						kind: "sub",
						session: null,
						sessionFile: foreignFile,
						status: "parked",
					});

					if (storage instanceof SqlSessionStorage) await storage.drain();
					const listFiles = spyOn(storage, "listFilesSync");
					try {
						const context = { sessionFile: rootFile, storage };
						const router = InternalUrlRouter.instance();
						const url = `${scheme}://${id}`;
						const before = await router.resolve(url, context);
						if (scheme === "history") expect(before.sourcePath).toBe(foreignFile);
						expect(before.content).toContain("foreign worker");
						expect(listFiles.mock.calls.length).toBeGreaterThan(0);
						listFiles.mockClear();
						if (scheme === "agent" && storage instanceof SqlSessionStorage) {
							const revision = settledRosterRevision(registry, rootFile);
							expect(revision).toBeDefined();
							const refresh = spyOn(storage, "refresh");
							try {
								expect((await router.resolve(url, context)).content).toContain("foreign worker");
								expect(refresh).toHaveBeenCalledWith({ dirs: [path.join(dir, "a", "main")] });
								expect(refresh).toHaveBeenCalledTimes(1);
								expect(listFiles.mock.calls).toHaveLength(0);
								expect(settledRosterRevision(registry, rootFile)).toBe(revision);
							} finally {
								refresh.mockRestore();
							}
						}

						const modulePath = path.join(import.meta.dir, "../../src/session/session-storage.ts");
						const sqlModulePath = path.join(import.meta.dir, "../../src/session/sql-session-storage.ts");
						const headerId = `worker-${path.basename(dir)}`;
						const transcript = sessionFixtureJsonl("new caller transcript", headerId).replace(
							"parked reply",
							"new caller transcript",
						);
						const generation = sessionWriterClaimGeneration();
						const script = path.join(dir, "write-session.ts");
						await Bun.write(
							script,
							`import { FileSessionStorage, sessionWriterClaimGeneration } from ${JSON.stringify(modulePath)};
import { SqlSessionStorage } from ${JSON.stringify(sqlModulePath)};
const [file, id, body, database] = process.argv.slice(2);
if (database) {
	const client = new Bun.SQL(database);
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(file, body);
		await storage.drain();
	} finally {
		await client.end();
	}
} else {
	const storage = new FileSessionStorage();
	const before = sessionWriterClaimGeneration();
	const release = storage.claimSession(id, file, { writer: true });
	if (!release) throw new Error("Writer claim failed");
	try {
		storage.writeTextSync(file, body);
	} finally {
		release();
	}
	if (sessionWriterClaimGeneration() <= before) throw new Error("Writer generation did not advance");
}
`,
						);
						const child = Bun.spawnSync(
							[process.execPath, script, localFile, headerId, transcript, database ?? ""],
							{
								env: process.env,
							},
						);
						expect({ status: child.exitCode, error: child.stderr.toString() }).toEqual({ status: 0, error: "" });
						if (database) {
							expect(await Bun.file(localFile).exists()).toBe(false);
							expect(storage.existsSync(localFile)).toBe(false);
						} else {
							expect(await Bun.file(localFile).text()).toBe(transcript);
						}
						expect(sessionWriterClaimGeneration()).toBe(generation);

						const after = await router.resolve(url, context);
						expect(after.content).toContain("new caller transcript");
						if (scheme === "history") {
							expect(after.sourcePath).toBe(localFile);
							expect(await router.locate(url, context)).toBe(localFile);
						} else {
							expect(registry.get(id)?.sessionFile).toBe(localFile);
						}
						expect(listFiles.mock.calls.length).toBeGreaterThan(0);
					} finally {
						listFiles.mockRestore();
					}
				} finally {
					await client?.end();
				}
			});
		},
	);

	describe("indexed lookup reuse", () => {
		it("does not rescan when a registered caller journal grows", async () => {
			await withSqliteForeignLookup(async ({ callerDir, storage, registry, rootFile, read }) => {
				const busy = path.join(callerDir, "Busy.jsonl");
				await storage.writeText(busy, sessionFixtureJsonl("busy", "busy-a"));
				registry.register({
					id: "Busy",
					displayName: "busy caller agent",
					kind: "sub",
					session: fakeLiveSession([]),
					sessionFile: busy,
					status: "running",
					storage,
				});
				expect((await read()).content).toContain("foreign worker progress");
				const revision = settledRosterRevision(registry, rootFile);
				expect(revision).toBeDefined();
				const size = storage.statSync(busy).size;
				const writer = storage.openWriter(busy);
				try {
					const turn = {
						type: "message",
						id: "m3",
						parentId: "m2",
						timestamp: new Date().toISOString(),
						message: { role: "user", content: "another turn", timestamp: 3 },
					};
					await writer.append(`${JSON.stringify(turn)}\n`);
				} finally {
					await writer.close();
				}
				await storage.drain();
				expect(storage.statSync(busy).size).toBeGreaterThan(size);

				const listings = spyOn(storage, "listFilesSync");
				try {
					expect((await read()).content).toContain("foreign worker progress");
					expect(listings.mock.calls).toHaveLength(0);
					expect(settledRosterRevision(registry, rootFile)).toBe(revision);
				} finally {
					listings.mockRestore();
				}
			});
		});

		it("discovers a previously unregistered journal after another process appends its first message", async () => {
			await withSqliteForeignLookup(async ({ dir, database, rootFile, localWorker, storage, registry, read }) => {
				const [header] = sessionFixtureJsonl("", "worker-a").split("\n", 1);
				await storage.writeText(localWorker, `${header}\n`);
				// The roster does not offer a header-only journal, but it is the
				// caller tree's own Worker: it answers, not B's parked Worker.
				expect((await read()).content).toStartWith("# Worker (on disk)");
				expect(registry.get("Worker")?.sessionFile).not.toBe(localWorker);
				const revision = settledRosterRevision(registry, rootFile);
				expect(revision).toBeDefined();
				const before = storage.statSync(localWorker);
				const generation = sessionWriterClaimGeneration();

				const script = path.join(dir, "first-indexed-turn.ts");
				const modulePath = path.join(import.meta.dir, "../../src/session/sql-session-storage.ts");
				const message = {
					type: "message",
					id: "first",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: {
						role: "assistant",
						content: [{ type: "text", text: "new caller progress" }],
						stopReason: "stop",
						timestamp: 1,
					},
				};
				await Bun.write(
					script,
					`import { SqlSessionStorage } from ${JSON.stringify(modulePath)};
const [database, file, entry] = process.argv.slice(2);
const client = new Bun.SQL(database);
try {
	const storage = await SqlSessionStorage.create({ client });
	await storage.load({ paths: [file] });
	const writer = storage.openWriter(file);
	try { await writer.append(entry); } finally { await writer.close(); }
	await storage.drain();
} finally { await client.end(); }
`,
				);
				const child = Bun.spawnSync(
					[process.execPath, script, database, localWorker, `${JSON.stringify(message)}\n`],
					{
						env: process.env,
					},
				);
				expect({ status: child.exitCode, error: child.stderr.toString() }).toEqual({ status: 0, error: "" });
				expect(sessionWriterClaimGeneration()).toBe(generation);
				expect(storage.statSync(localWorker).size).toBe(before.size);

				const listings = spyOn(storage, "listFilesSync");
				try {
					expect((await read()).content).toContain("new caller progress");
					expect(registry.get("Worker")?.sessionFile).toBe(localWorker);
					expect(listings.mock.calls).toHaveLength(1);
					expect(settledRosterRevision(registry, rootFile)).not.toBe(revision);
				} finally {
					listings.mockRestore();
				}
			});
		});

		it("rescans after a previously registered indexed key is deleted", async () => {
			await withSqliteForeignLookup(async ({ callerDir, database, storage, registry, rootFile, read }) => {
				const old = path.join(callerDir, "Old.jsonl");
				await storage.writeText(old, sessionFixtureJsonl("old", "old-a"));
				expect((await read()).content).toContain("foreign worker progress");
				expect(registry.get("Old")?.sessionFile).toBe(old);
				const revision = settledRosterRevision(registry, rootFile);
				expect(revision).toBeDefined();

				const client = new SQL(database);
				try {
					const other = await SqlSessionStorage.create({ client });
					await other.unlink(old);
					await other.drain();
				} finally {
					await client.end();
				}
				expect(storage.existsSync(old)).toBe(true);

				const listings = spyOn(storage, "listFilesSync");
				try {
					expect((await read()).content).toContain("foreign worker progress");
					expect(storage.existsSync(old)).toBe(false);
					// The rescan, and the check that the rescanned caller tree has no
					// Worker before B's answers.
					expect(listings.mock.calls).toHaveLength(2);
					expect(settledRosterRevision(registry, rootFile)).not.toBe(revision);
				} finally {
					listings.mockRestore();
				}
			});
		});

		it("rechecks the roster revision after an unchanged indexed refresh", async () => {
			await withSqliteForeignLookup(async ({ callerDir, storage, registry, rootFile, read }) => {
				const parentFile = path.join(callerDir, "Lead.jsonl");
				const output = path.join(callerDir, "Lead", "Worker.md");
				await storage.writeText(parentFile, sessionFixtureJsonl("caller lead", "lead-a"));
				expect((await read()).content).toContain("foreign worker progress");
				expect(registry.get("Lead")?.sessionFile).toBe(parentFile);
				expect(settledRosterRevision(registry, rootFile)).toBeDefined();

				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const refreshOriginal = storage.refresh.bind(storage);
				const refresh = spyOn(storage, "refresh").mockImplementation(async scope => {
					entered.resolve();
					await release.promise;
					await refreshOriginal(scope);
				});
				const lookup = read();
				try {
					await Promise.race([
						entered.promise,
						lookup.then(() => {
							throw new Error("The lookup completed without checking the index");
						}),
					]);
					expect(registry.unregister("Lead")).toBe(true);
					await Bun.write(output, "new caller output");
					expect(settledRosterRevision(registry, rootFile)).toBeUndefined();
					release.resolve();
					expect(await lookup).toMatchObject({ content: "new caller output", sourcePath: output });
					expect(registry.get("Lead")?.sessionFile).toBe(parentFile);
				} finally {
					release.resolve();
					await lookup.catch(() => {});
					refresh.mockRestore();
				}
			});
		});

		it.each(["parked", "idle"] as const)(
			"checks a refreshed caller index, without listing the caller tree again, on repeated history:// reads of a foreign %s agent",
			async status => {
				await withSqliteForeignLookup(async ({ storage, registry, rootFile }) => {
					if (status === "idle") {
						expect(
							registry.attachSession("Worker", fakeLiveSession([]), registry.get("Worker")!.sessionFile),
						).toBe(true);
						expect(registry.setStatus("Worker", "idle")).toBe(true);
					}
					const router = InternalUrlRouter.instance();
					const context = { sessionFile: rootFile, storage };
					await router.resolve("history://Worker", context);
					const refresh = spyOn(storage, "refresh");
					const listings = spyOn(storage, "listFilesSync");
					try {
						await router.resolve("history://Worker", context);
						expect({ refreshes: refresh.mock.calls.length, listings: listings.mock.calls.length }).toEqual({
							refreshes: 1,
							listings: 0,
						});
					} finally {
						refresh.mockRestore();
						listings.mockRestore();
					}
				});
			},
		);

		it.each(["idle agent", "parked agent with an output"] as const)(
			"reuses the lookup's index check and caller listing on repeated agent:// reads of a foreign %s",
			async shape => {
				await withSqliteForeignLookup(async ({ dir, storage, registry, read }) => {
					if (shape === "idle agent") {
						expect(
							registry.attachSession("Worker", fakeLiveSession([]), registry.get("Worker")!.sessionFile),
						).toBe(true);
						expect(registry.setStatus("Worker", "idle")).toBe(true);
					} else {
						await Bun.write(path.join(dir, "b", "main", "Worker.md"), "foreign output");
					}
					await read();
					const refresh = spyOn(storage, "refresh");
					const listings = spyOn(storage, "listFilesSync");
					try {
						await read();
						expect({ refreshes: refresh.mock.calls.length, listings: listings.mock.calls.length }).toEqual({
							refreshes: 1,
							listings: 0,
						});
					} finally {
						refresh.mockRestore();
						listings.mockRestore();
					}
				});
			},
		);

		it.each([
			["history", "parked"],
			["history", "idle"],
			["agent", "parked"],
			["agent", "idle"],
		] as const)(
			"reports a held caller-index refresh as pending, within the lookup bound, on a foreign %s:// read of a %s Worker",
			async (scheme, status) => {
				await withSqliteForeignLookup(async ({ storage, registry, rootFile }) => {
					if (status === "idle") {
						expect(
							registry.attachSession("Worker", fakeLiveSession([]), registry.get("Worker")!.sessionFile),
						).toBe(true);
						expect(registry.setStatus("Worker", "idle")).toBe(true);
					}
					const router = InternalUrlRouter.instance();
					const context = { sessionFile: rootFile, storage };
					const url = `${scheme}://Worker`;
					await router.resolve(url, context);

					const release = Promise.withResolvers<void>();
					const refreshOriginal = storage.refresh.bind(storage);
					const refresh = spyOn(storage, "refresh").mockImplementation(async scope => {
						await release.promise;
						await refreshOriginal(scope);
					});
					setRosterLookupWaitForTests(15);
					const lookup = router.resolve(url, context).then(
						result => result.content,
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					);
					// The lookup's deadline is a production timer, so this runs on real time.
					// The watchdog only ends the wait if the read ignores that deadline.
					const watchdog = Promise.withResolvers<string>();
					const timer = setTimeout(() => watchdog.resolve("blocked on the held refresh"), 5_000);
					try {
						// A refresh that has not settled says nothing about the caller's
						// tree: it is not a miss, so B's Worker does not answer.
						expect({
							outcome: await Promise.race([lookup, watchdog.promise]),
							refreshes: refresh.mock.calls.length,
						}).toEqual({ outcome: expect.stringContaining("session index refresh is pending"), refreshes: 1 });
					} finally {
						clearTimeout(timer);
						setRosterLookupWaitForTests(undefined);
						release.resolve();
						await lookup;
						refresh.mockRestore();
					}
				});
			},
		);

		/**
		 * Read history://Worker, hold the `hold`th call of `storage[method]`, and
		 * meanwhile register the caller's live Worker in place of any other Worker
		 * ref. Its journal key does not change, so the index still matches.
		 */
		async function readWhileCallerWorkerGoesLive(
			{ localWorker, storage, registry, rootFile }: SqliteForeignLookup,
			method: "refresh" | "load",
			hold: number,
		): Promise<InternalResource> {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const original = storage[method].bind(storage) as (scope?: unknown) => Promise<void>;
			let calls = 0;
			const held = spyOn(storage, method).mockImplementation((async (scope?: unknown) => {
				if (++calls === hold) {
					entered.resolve();
					await release.promise;
				}
				await original(scope);
			}) as never);
			const lookup = InternalUrlRouter.instance().resolve("history://Worker", { sessionFile: rootFile, storage });
			try {
				await Promise.race([
					entered.promise,
					lookup.then(() => {
						throw new Error(`The read finished without the held ${method}`);
					}),
				]);
				registry.unregister("Worker");
				registry.register({
					id: "Worker",
					displayName: "caller worker",
					kind: "sub",
					session: fakeLiveSession([{ role: "user", content: "live caller progress", timestamp: 1 }]),
					sessionFile: localWorker,
					status: "running",
					storage,
				});
				release.resolve();
				return await lookup;
			} finally {
				release.resolve();
				await lookup.catch(() => {});
				held.mockRestore();
			}
		}

		it("serves a caller ref that replaces the foreign ref while the caller index refresh waits", async () => {
			await withSqliteForeignLookup(async fixture => {
				const { localWorker, storage, registry, rootFile } = fixture;
				// The caller's Worker journal has only its header, so the roster does not offer it.
				const [header] = sessionFixtureJsonl("", "worker-a").split("\n", 1);
				await storage.writeText(localWorker, `${header}\n`);
				expect(
					await InternalUrlRouter.instance().locate("history://Worker", { sessionFile: rootFile, storage }),
				).toBe(localWorker);
				const revision = settledRosterRevision(registry, rootFile);
				expect(revision).toBeDefined();

				const resource = await readWhileCallerWorkerGoesLive(fixture, "refresh", 1);
				expect(resource.content).toContain("live caller progress");
				expect(resource.notes).toContain("Source: live session");
				expect(settledRosterRevision(registry, rootFile)).toBe(revision);
			});
		});

		it("serves a caller ref that replaces the foreign ref while the caller listing waits", async () => {
			await withSqliteForeignLookup(async fixture => {
				const { localWorker, storage, registry, rootFile } = fixture;
				const [header] = sessionFixtureJsonl("", "worker-a").split("\n", 1);
				await storage.writeText(localWorker, `${header}\n`);
				// Settle the roster without a history read, so the next read lists the caller tree.
				await ensurePersistedRoster(registry, rootFile, storage);

				const resource = await readWhileCallerWorkerGoesLive(fixture, "load", 1);
				expect(resource.content).toContain("live caller progress");
				expect(resource.notes).toContain("Source: live session");
			});
		});

		it("serves an exact caller ref registered while the listing for a case-insensitive caller ref waits", async () => {
			await withSqliteForeignLookup(async fixture => {
				const { callerDir, storage, registry, rootFile } = fixture;
				expect(registry.unregister("Worker")).toBe(true);
				await storage.writeText(path.join(callerDir, "worker.jsonl"), sessionFixtureJsonl("lower worker", "lower"));
				await ensurePersistedRoster(registry, rootFile, storage);
				expect(registry.get("worker")?.sessionFile).toBe(path.join(callerDir, "worker.jsonl"));

				const resource = await readWhileCallerWorkerGoesLive(fixture, "refresh", 1);
				expect(resource.content).toContain("live caller progress");
				expect(resource.notes).toContain("Source: live session");
			});
		});
	});

	it("reports a pending SQLite refresh instead of serving a foreign agent after the lookup deadline", async () => {
		await withTempDir(async dir => {
			const database = `sqlite://${path.join(dir, "sessions.db")}`;
			const client = new SQL(database);
			try {
				const storage = await SqlSessionStorage.create({ client });
				const rootFile = path.join(dir, "a", "main.jsonl");
				const localFile = path.join(dir, "a", "main", "Worker.jsonl");
				const foreignFile = path.join(dir, "b", "main", "Worker.jsonl");
				await storage.writeText(rootFile, sessionFixtureJsonl("root A", "a"));
				await storage.writeText(
					foreignFile,
					sessionFixtureJsonl("foreign worker", "foreign-worker").replace(
						"parked reply",
						"foreign worker progress",
					),
				);
				const registry = AgentRegistry.global();
				registry.register({
					id: "Main",
					displayName: "main",
					kind: "main",
					session: null,
					sessionFile: rootFile,
					storage,
				});
				registry.register({
					id: "Worker",
					displayName: "foreign worker",
					kind: "sub",
					session: null,
					sessionFile: foreignFile,
					status: "parked",
					storage,
				});
				const router = InternalUrlRouter.instance();
				const context = { sessionFile: rootFile, storage };
				const url = "agent://Worker";
				expect((await router.resolve(url, context)).content).toContain("foreign worker progress");

				const writer = new SQL(database);
				try {
					const other = await SqlSessionStorage.create({ client: writer });
					await other.writeText(
						localFile,
						sessionFixtureJsonl("caller worker", "caller-worker").replace(
							"parked reply",
							"new caller transcript",
						),
					);
					await other.drain();
				} finally {
					await writer.end();
				}
				expect(storage.existsSync(localFile)).toBe(false);

				const release = Promise.withResolvers<void>();
				const refreshFinished = Promise.withResolvers<void>();
				const refreshOriginal = storage.refresh.bind(storage);
				const refresh = spyOn(storage, "refresh").mockImplementation(async scope => {
					await release.promise;
					try {
						await refreshOriginal(scope);
					} finally {
						refreshFinished.resolve();
					}
				});
				setRosterLookupWaitForTests(15);
				const lookup = router.resolve(url, context).then(
					result => ({ content: result.content }),
					(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
				);
				// Exercise the production timer while the gate holds the refresh.
				// The watchdog only releases cleanup if the lookup ignores its deadline.
				const watchdog = Promise.withResolvers<string>();
				const timer = setTimeout(() => watchdog.resolve("lookup still blocked on the refresh"), 5_000);
				try {
					expect(await Promise.race([lookup, watchdog.promise])).toEqual({
						error: expect.stringContaining("session index refresh is pending"),
					});
					expect(refresh).toHaveBeenCalledTimes(1);
					expect(storage.existsSync(localFile)).toBe(false);
				} finally {
					clearTimeout(timer);
					setRosterLookupWaitForTests(undefined);
					release.resolve();
					await lookup;
					if (refresh.mock.calls.length > 0) await refreshFinished.promise;
					refresh.mockRestore();
				}

				expect(storage.existsSync(localFile)).toBe(true);
				expect((await router.resolve(url, context)).content).toContain("new caller transcript");
				expect(registry.get("Worker")?.sessionFile).toBe(localFile);
			} finally {
				await client.end();
			}
		});
	});

	it("bare read history:// lists the caller root's persisted agents like history://<id> finds them", async () => {
		await withTempDir(async dir => {
			const rootA = path.join(dir, "a", "main.jsonl");
			const rootB = path.join(dir, "b", "main.jsonl");
			const header = JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "fixture",
				timestamp: new Date().toISOString(),
				cwd: "/tmp",
			});
			await Bun.write(rootA, `${header}\n`);
			await Bun.write(rootB, `${header}\n`);
			await Bun.write(path.join(dir, "a", "main", "Scanner.jsonl"), sessionFixtureJsonl());
			// The process-global Main ref belongs to another root; the caller is root A.
			AgentRegistry.global().register({
				id: "Main",
				displayName: "main",
				kind: "main",
				session: null,
				sessionFile: rootB,
				status: "running",
			});

			const tool = new ReadTool(makeToolSession(dir, rootA));
			const result = await tool.execute("history-index-a", { path: "history://" });
			const output = result.content.find(part => part.type === "text");
			if (output?.type !== "text") throw new Error("Expected text output");
			expect(output.text).toMatch(/\| Scanner \| parked \|/);
		});
	});
});
