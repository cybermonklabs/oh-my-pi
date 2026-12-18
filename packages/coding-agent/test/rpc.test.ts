import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort, type TextContent } from "@oh-my-pi/pi-ai";
import {
	type CompactionEntry,
	type FileEntry,
	parseSessionEntries,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { BashExecutionMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { type MessagesRequest, streamedAnswer, textOf } from "./helpers/anthropic-gateway";
import { rejectionOf } from "./helpers/rejection";

type MessageEndEvent = Extract<AgentEvent, { type: "message_end" }>;

const isMessageEndEvent = (event: AgentEvent): event is MessageEndEvent => event.type === "message_end";

const isAssistantMessage = (message: AgentMessage): message is AssistantMessage => message.role === "assistant";

const isSessionMessageEntry = (entry: FileEntry): entry is SessionMessageEntry => entry.type === "message";

const isCompactionEntry = (entry: FileEntry): entry is CompactionEntry => entry.type === "compaction";

/**
 * A local server speaking the Anthropic Messages API: each `/v1/messages` request is recorded, and the `n`th is answered
 * with a streamed `scripted reply <n>`. The RPC agent reaches it through the `models.yml` of its agent directory, so its
 * whole provider path (request building, the HTTP call, SSE parsing) runs, with no key. The agent inherits the test's
 * environment (`RpcClient`), so it carries the preload's `PI_TEST_RUNTIME=1`, and its model registry's online discovery
 * is a stub that rejects (`ModelRegistry`'s test-runtime fetch): in a traced run of this file, every Internet-socket
 * connect call went to this server.
 */
class ScriptedAnthropicServer {
	readonly requests: MessagesRequest[] = [];
	readonly #server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			if (new URL(request.url).pathname !== "/v1/messages") return new Response("not found", { status: 404 });
			this.requests.push((await request.json()) as MessagesRequest);
			const turn = this.requests.length;
			return streamedAnswer(
				turn,
				{ type: "text", text: "" },
				[{ type: "text_delta", text: `scripted reply ${turn}` }],
				"end_turn",
				{ inputTokens: 100 },
			);
		},
	});

	/** The `models.yml` that sends the built-in `anthropic` provider's every catalog model to this server. */
	modelsYml(): string {
		return `providers:\n  anthropic:\n    baseUrl: http://127.0.0.1:${this.#server.port}\n    api: anthropic-messages\n    auth: apiKey\n    apiKey: scripted-test-key\n`;
	}

	stop(): Promise<void> {
		return this.#server.stop(true);
	}
}

/**
 * The agent inherits the test's environment (`RpcClient`), proxy variables included: the release's test preload keeps
 * the lower-case ones, and a preload that sets a proxy for every test process sets both spellings. A proxy whose
 * bypass list does not name loopback would take the agent's requests to {@link ScriptedAnthropicServer}, so the agent
 * gets its own loopback bypass in both spellings.
 */
const LOOPBACK_DIRECT_ENV = { NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };

/**
 * RPC mode tests, end to end: the agent process speaks RPC over stdio and calls {@link ScriptedAnthropicServer}.
 */
describe("RPC mode", () => {
	let client: RpcClient;
	let sessionDir: string;
	let backend: ScriptedAnthropicServer;

	beforeEach(() => {
		sessionDir = path.join(os.tmpdir(), `omp-rpc-test-${Snowflake.next()}`);
		fs.mkdirSync(sessionDir, { recursive: true });
		// A one-turn session fits in the default recent-history budget, which leaves the compaction test nothing to compact.
		fs.writeFileSync(path.join(sessionDir, "config.yml"), "compaction:\n  keepRecentTokens: 1\n");
		backend = new ScriptedAnthropicServer();
		fs.writeFileSync(path.join(sessionDir, "models.yml"), backend.modelsYml());
		client = new RpcClient({
			// The package's own entry, as its `bin` names it: dist/cli.js exists only after `prepack`.
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			// Run in the test's own directory: a default export path, such as export_html's, lands in the cwd.
			cwd: sessionDir,
			// The developer's home and caches are not part of the contract, as in the Fireworks suite below.
			env: {
				HOME: path.join(sessionDir, "home"),
				XDG_CONFIG_HOME: path.join(sessionDir, "config"),
				XDG_DATA_HOME: path.join(sessionDir, "data"),
				XDG_CACHE_HOME: path.join(sessionDir, "cache"),
				PI_CODING_AGENT_DIR: sessionDir,
				...LOOPBACK_DIRECT_ENV,
			},
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		});
	});

	afterEach(async () => {
		// The agent runs in sessionDir: it exits before the directory goes.
		await client.stop();
		await backend.stop();
		if (sessionDir && fs.existsSync(sessionDir)) {
			removeSyncWithRetries(sessionDir);
		}
	});

	test("should get state", async () => {
		await client.start();
		const state = await client.getState();

		expect(state.model).toBeDefined();
		expect(state.model?.provider).toBe("anthropic");
		expect(state.model?.id).toBe("claude-sonnet-4-5");
		expect(state.isStreaming).toBe(false);
		expect(state.messageCount).toBe(0);
		expect(state.tokensPerSecond).toBeNull();
	}, 30000);

	test("should set fast mode and expose enabled/active state", async () => {
		await client.start();

		const enabled = await client.setFastMode(true);
		expect(enabled).toEqual({ enabled: true, active: true });

		const stateWhileEnabled = await client.getState();
		expect(stateWhileEnabled.fastModeEnabled).toBe(true);
		expect(stateWhileEnabled.fastModeActive).toBe(true);

		const disabled = await client.setFastMode(false);
		expect(disabled).toEqual({ enabled: false, active: false });

		const stateWhileDisabled = await client.getState();
		expect(stateWhileDisabled.fastModeEnabled).toBe(false);
		expect(stateWhileDisabled.fastModeActive).toBe(false);
	}, 30000);

	test("should save messages to session file", async () => {
		await client.start();

		// Send prompt and wait for completion
		const events = await client.promptAndWait("Reply with just the word 'hello'");

		// Should have message events
		const messageEndEvents = events.filter(e => e.type === "message_end");
		expect(messageEndEvents.length).toBeGreaterThanOrEqual(2); // user + assistant

		// SessionManager appends each JSONL entry synchronously before the RPC response completes.

		// Verify session file
		const sessionsPath = path.join(sessionDir, "sessions");
		expect(fs.existsSync(sessionsPath)).toBe(true);

		const sessionDirs = fs.readdirSync(sessionsPath);
		expect(sessionDirs.length).toBeGreaterThan(0);

		const cwdSessionDir = path.join(sessionsPath, sessionDirs[0]);
		const sessionFiles = fs.readdirSync(cwdSessionDir).filter(f => f.endsWith(".jsonl"));
		expect(sessionFiles.length).toBe(1);

		const sessionContent = await Bun.file(path.join(cwdSessionDir, sessionFiles[0])).text();
		const entries = parseSessionEntries(sessionContent);

		// First entry should be session header
		expect(entries[0].type).toBe("session");

		// Should have user and assistant messages
		const messages = entries.filter(isSessionMessageEntry);
		expect(messages.length).toBeGreaterThanOrEqual(2);

		const roles = messages.map(message => message.message.role);
		expect(roles).toContain("user");
		expect(roles).toContain("assistant");
	}, 90000);

	test("should handle manual compaction", async () => {
		await client.start();

		// First send a prompt to have messages to compact
		await client.promptAndWait("Say hello");

		// Compact
		const result = await client.compact();
		expect(result.summary).toBeDefined();
		expect(result.tokensBefore).toBeGreaterThan(0);

		// Compaction persistence is synchronous with the completed RPC command.

		// Verify compaction in session file
		const sessionsPath = path.join(sessionDir, "sessions");
		const sessionDirs = fs.readdirSync(sessionsPath);
		const cwdSessionDir = path.join(sessionsPath, sessionDirs[0]);
		const sessionFiles = fs.readdirSync(cwdSessionDir).filter(f => f.endsWith(".jsonl"));
		const sessionContent = await Bun.file(path.join(cwdSessionDir, sessionFiles[0])).text();
		const entries = parseSessionEntries(sessionContent);

		const compactionEntries = entries.filter(isCompactionEntry);
		expect(compactionEntries.length).toBe(1);
		expect(compactionEntries[0].summary).toBeDefined();
	}, 120000);

	test("should execute bash command", async () => {
		await client.start();

		const result = await client.bash("echo hello");
		expect(result.output.trim()).toBe("hello");
		expect(result.exitCode).toBe(0);
		expect(result.cancelled).toBe(false);
	}, 30000);

	test("should add bash output to context", async () => {
		await client.start();

		// First send a prompt to initialize session
		await client.promptAndWait("Say hi");

		// Run bash command
		const uniqueValue = `test-${Snowflake.next()}`;
		await client.bash(`echo ${uniqueValue}`);

		// Bash context persistence is synchronous with the completed RPC command.

		// Verify bash message in session
		const sessionsPath = path.join(sessionDir, "sessions");
		const sessionDirs = fs.readdirSync(sessionsPath);
		const cwdSessionDir = path.join(sessionsPath, sessionDirs[0]);
		const sessionFiles = fs.readdirSync(cwdSessionDir).filter(f => f.endsWith(".jsonl"));
		const sessionContent = await Bun.file(path.join(cwdSessionDir, sessionFiles[0])).text();
		const entries = parseSessionEntries(sessionContent);

		const bashMessages = entries.filter(
			(entry): entry is SessionMessageEntry & { message: BashExecutionMessage } =>
				isSessionMessageEntry(entry) && entry.message.role === "bashExecution",
		);
		expect(bashMessages.length).toBe(1);
		expect(bashMessages[0].message.output).toContain(uniqueValue);
	}, 90000);

	test("should include bash output in LLM context", async () => {
		await client.start();

		// Run a bash command with a unique value
		const uniqueValue = `unique-${Snowflake.next()}`;
		await client.bash(`echo ${uniqueValue}`);

		// Ask the LLM what the output was
		const events = await client.promptAndWait(
			"What was the exact output of the echo command I just ran? Reply with just the value, nothing else.",
		);

		// Find assistant's response
		const messageEndEvents = events.filter(isMessageEndEvent);
		const assistantMessage = messageEndEvents.find(
			(event): event is MessageEndEvent & { message: AssistantMessage } => isAssistantMessage(event.message),
		);

		expect(assistantMessage).toBeDefined();
		if (!assistantMessage) {
			throw new Error("Expected assistant message_end event");
		}

		const textContent = assistantMessage.message.content.find(
			(content): content is TextContent => content.type === "text",
		);
		// The bash output reaches the request the agent sends for the prompt, and that request's reply is the assistant
		// message.
		const turn = backend.requests.findIndex(
			request => (request.tools?.length ?? 0) > 0 && textOf(request.messages).includes("exact output of the echo"),
		);
		expect(turn).toBeGreaterThanOrEqual(0);
		expect(textOf(backend.requests[turn].messages)).toContain(uniqueValue);
		expect(textContent?.text).toBe(`scripted reply ${turn + 1}`);
	}, 90000);

	test("should set and get thinking level", async () => {
		await client.start();

		// Set thinking level
		await client.setThinkingLevel(Effort.High);

		// Verify via state
		const state = await client.getState();
		expect(state.thinkingLevel).toBe(Effort.High);
	}, 30000);

	test("should cycle thinking level", async () => {
		await client.start();

		// Get initial level
		const initialState = await client.getState();
		const initialLevel = initialState.thinkingLevel;

		// Cycle
		const result = await client.cycleThinkingLevel();
		expect(result).toBeDefined();
		expect(result!.level).not.toBe(initialLevel);

		// Verify via state
		const newState = await client.getState();
		expect(newState.thinkingLevel).toBe(result!.level);
	}, 30000);

	test("should get available models", async () => {
		await client.start();

		const models = await client.getAvailableModels();
		expect(models.length).toBeGreaterThan(0);

		// All models should have required fields
		for (const model of models) {
			expect(model.provider).toBeDefined();
			expect(model.id).toBeDefined();
			expect(model.contextWindow).toBeGreaterThan(0);
			expect(typeof model.reasoning).toBe("boolean");
		}
	}, 30000);

	test("should get session stats", async () => {
		await client.start();

		// Send a prompt first
		await client.promptAndWait("Hello");

		const stats = await client.getSessionStats();
		expect(stats.sessionFile).toBeDefined();
		expect(stats.sessionId).toBeDefined();
		expect(stats.userMessages).toBeGreaterThanOrEqual(1);
		expect(stats.assistantMessages).toBeGreaterThanOrEqual(1);
	}, 90000);

	test("should create new session", async () => {
		await client.start();

		// Send a prompt
		await client.promptAndWait("Hello");

		// Verify messages exist
		let state = await client.getState();
		expect(state.messageCount).toBeGreaterThan(0);

		// New session
		await client.newSession();

		// Verify messages cleared
		state = await client.getState();
		expect(state.messageCount).toBe(0);
	}, 90000);

	test("should export to HTML", async () => {
		await client.start();

		// Send a prompt first
		await client.promptAndWait("Hello");

		// Export
		const result = await client.exportHtml();
		expect(result.path).toBeDefined();
		expect(result.path.endsWith(".html")).toBe(true);
		expect(fs.existsSync(result.path)).toBe(true);
		// The default export path is the agent's working directory: the test's own, never the checkout.
		expect(path.dirname(fs.realpathSync(result.path))).toBe(fs.realpathSync(sessionDir));
	}, 90000);

	test("should get last assistant text", async () => {
		await client.start();

		// Initially null
		let text = await client.getLastAssistantText();
		expect(text).toBeUndefined();

		// Send prompt
		await client.promptAndWait("Reply with just: test123");

		// Should have text now
		text = await client.getLastAssistantText();
		// The last assistant text is the reply to the prompt's own request.
		const turn = backend.requests.findIndex(
			request => (request.tools?.length ?? 0) > 0 && textOf(request.messages).includes("Reply with just: test123"),
		);
		expect(turn).toBeGreaterThanOrEqual(0);
		expect(text).toBe(`scripted reply ${turn + 1}`);
	}, 90000);

	test("should keep its model requests off a proxy it inherits", async () => {
		// A proxy that records each request's first line and refuses it.
		const proxied: string[] = [];
		const proxy = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket, data) {
					proxied.push(new TextDecoder().decode(data).split("\r\n", 1)[0] ?? "");
					socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
					socket.end();
				},
			},
		});
		// The agent inherits this process's environment (RpcClient), as it would a developer's or a runner's proxy. Its
		// inherited bypass list names no loopback host, so only the fixture's own bypass can keep the agent direct.
		const values = {
			http_proxy: `http://127.0.0.1:${proxy.port}`,
			https_proxy: `http://127.0.0.1:${proxy.port}`,
			HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
			HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
			NO_PROXY: "example.invalid",
			no_proxy: "example.invalid",
		};
		const saved = Object.keys(values).map(name => [name, process.env[name]] as const);
		Object.assign(process.env, values);
		try {
			await client.start();
			await client.promptAndWait("Hello");
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			proxy.stop(true);
		}

		expect(proxied).toEqual([]);
		expect(backend.requests.length).toBeGreaterThan(0);
		expect(await client.getLastAssistantText()).toBe(`scripted reply ${backend.requests.length}`);
	}, 90000);
});

describe("RPC fast mode with unsupported Fireworks model and priority tier", () => {
	let client: RpcClient;
	let sessionDir: string;

	beforeEach(async () => {
		sessionDir = path.join(os.tmpdir(), `omp-rpc-fast-mode-test-${Snowflake.next()}`);
		await Bun.write(path.join(sessionDir, "config.yml"), ["providers:", "  fireworksTier: priority", ""].join("\n"));
		// Startup discovery stays inside the temp dir: the developer's home and this repo's
		// context, plugins, and model caches are not part of the contract and slow the cold start.
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			cwd: sessionDir,
			env: {
				HOME: path.join(sessionDir, "home"),
				XDG_CONFIG_HOME: path.join(sessionDir, "config"),
				XDG_DATA_HOME: path.join(sessionDir, "data"),
				XDG_CACHE_HOME: path.join(sessionDir, "cache"),
				PI_CODING_AGENT_DIR: sessionDir,
				FIREWORKS_API_KEY: "test-fireworks-key",
			},
			provider: "fireworks",
			model: "deepseek-v4-flash",
		});
	});

	afterEach(async () => {
		await client.stop();
		if (sessionDir && fs.existsSync(sessionDir)) {
			removeSyncWithRetries(sessionDir);
		}
	});

	test("rejects enable but disable preserves Fireworks priority activity", async () => {
		await client.start();

		expect(await rejectionOf(client.setFastMode(true))).toMatchObject({
			message: "Fast mode is unavailable for the current model.",
		});

		const disabled = await client.setFastMode(false);
		expect(disabled).toEqual({ enabled: false, active: true });

		const state = await client.getState();
		expect(state.fastModeEnabled).toBe(false);
		expect(state.fastModeActive).toBe(true);
	}, 30000);
});
