import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import { type FileEntry, parseSessionEntries } from "@oh-my-pi/pi-coding-agent";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { type MessagesRequest, streamedAnswer, textOf } from "./helpers/anthropic-gateway";
import { rejectionOf } from "./helpers/rejection";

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

	/** An agent on {@link ScriptedAnthropicServer}; it takes this process's environment when it starts. */
	function newClient(): RpcClient {
		return new RpcClient({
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
	}

	beforeEach(async () => {
		sessionDir = path.join(os.tmpdir(), `omp-rpc-test-${Snowflake.next()}`);
		fs.mkdirSync(sessionDir, { recursive: true });
		// A one-turn session fits in the default recent-history budget, which leaves the compaction test nothing to compact.
		fs.writeFileSync(path.join(sessionDir, "config.yml"), "compaction:\n  keepRecentTokens: 1\n");
		backend = new ScriptedAnthropicServer();
		fs.writeFileSync(path.join(sessionDir, "models.yml"), backend.modelsYml());
		client = newClient();
		await client.start();
	}, 30_000);

	afterEach(async () => {
		// The agent runs in sessionDir: it exits before the directory goes.
		await client.stop();
		await backend.stop();
		if (fs.existsSync(sessionDir)) removeSyncWithRetries(sessionDir);
	});

	async function journal(): Promise<FileEntry[]> {
		const sessions = path.join(sessionDir, "sessions");
		// The session storage keeps lock files (`.project-move.lock`) beside the per-cwd directories.
		const cwdDirs = fs
			.readdirSync(sessions, { withFileTypes: true })
			.filter(entry => entry.isDirectory())
			.map(entry => path.join(sessions, entry.name));
		expect(cwdDirs).toHaveLength(1);
		const files = fs.readdirSync(cwdDirs[0]).filter(file => file.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		return parseSessionEntries(await Bun.file(path.join(cwdDirs[0], files[0])).text());
	}

	test("reports initial state and fast mode transitions", async () => {
		expect(await client.getState()).toMatchObject({
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			isStreaming: false,
			messageCount: 0,
			tokensPerSecond: null,
		});
		for (const active of [true, false]) {
			expect(await client.setFastMode(active)).toEqual({ enabled: active, active });
			expect(await client.getState()).toMatchObject({ fastModeEnabled: active, fastModeActive: active });
		}
	});

	test("delivers bash output to the assistant and persists bash and both turn messages", async () => {
		const token = `unique-${Snowflake.next()}`;
		expect(await client.getLastAssistantText()).toBeUndefined();
		const bash = await client.bash(`echo ${token}`);
		expect(bash).toMatchObject({ exitCode: 0, cancelled: false });
		expect(bash.output.trim()).toBe(token);
		const events = await client.promptAndWait("Reply with the exact output of the echo command, nothing else.");
		const assistant = events.find(event => event.type === "message_end" && event.message.role === "assistant");
		if (assistant?.type !== "message_end" || assistant.message.role !== "assistant") {
			throw new Error("Expected assistant message_end event");
		}
		// The bash output reaches the request the agent sends for the prompt, and that request's reply is the assistant
		// message; the last assistant text is that reply too.
		const turn = backend.requests.findIndex(
			request => (request.tools?.length ?? 0) > 0 && textOf(request.messages).includes("exact output of the echo"),
		);
		expect(turn).toBeGreaterThanOrEqual(0);
		expect(textOf(backend.requests[turn].messages)).toContain(token);
		expect(assistant.message.content.find(content => content.type === "text")?.text).toBe(
			`scripted reply ${turn + 1}`,
		);
		expect(await client.getLastAssistantText()).toBe(`scripted reply ${turn + 1}`);

		const entries = await journal();
		expect(entries[0].type).toBe("session");
		const roles = entries.filter(entry => entry.type === "message").map(entry => entry.message.role);
		expect(roles).toEqual(expect.arrayContaining(["bashExecution", "user", "assistant"]));
		expect(roles.filter(role => role === "bashExecution")).toHaveLength(1);
		const bashEntry = entries.find(entry => entry.type === "message" && entry.message.role === "bashExecution");
		expect(bashEntry).toMatchObject({ message: { output: expect.stringContaining(token) } });
	}, 90_000);

	test("persists manual compaction", async () => {
		await client.promptAndWait("Say hello");
		const result = await client.compact();
		expect(result.tokensBefore).toBeGreaterThan(0);
		expect(result.summary).not.toBe("");
		const entries = (await journal()).filter(entry => entry.type === "compaction");
		expect(entries.map(entry => entry.summary)).toEqual([result.summary]);
	}, 120_000);

	test("reports explicit and cycled thinking levels", async () => {
		await client.setThinkingLevel(Effort.High);
		expect((await client.getState()).thinkingLevel).toBe(Effort.High);
		const cycled = await client.cycleThinkingLevel();
		if (!cycled) throw new Error("Expected another thinking level");
		expect(cycled.level).not.toBe(Effort.High);
		expect((await client.getState()).thinkingLevel).toBe(cycled.level);
	});

	test("returns the selected model in the available models response", async () => {
		const models = await client.getAvailableModels();
		const selected = models.find(model => model.provider === "anthropic" && model.id === "claude-sonnet-4-5");
		expect(selected?.contextWindow).toBeGreaterThan(0);
		expect(typeof selected?.reasoning).toBe("boolean");
	});

	test("reports turn counts, exports the session, and clears messages when starting over", async () => {
		await client.promptAndWait("Hello");
		const stats = await client.getSessionStats();
		expect(stats).toMatchObject({ sessionFile: expect.any(String), sessionId: expect.any(String) });
		expect(stats.userMessages).toBeGreaterThanOrEqual(1);
		expect(stats.assistantMessages).toBeGreaterThanOrEqual(1);
		const result = await client.exportHtml();
		expect(result.path).toMatch(/\.html$/);
		expect(await Bun.file(result.path).exists()).toBe(true);
		// The default export path is the agent's working directory: the test's own, never the checkout.
		expect(path.dirname(fs.realpathSync(result.path))).toBe(fs.realpathSync(sessionDir));
		await client.newSession();
		expect((await client.getState()).messageCount).toBe(0);
	}, 90_000);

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
		// The agent beforeEach started took the environment before these variables: this test starts its own.
		await client.stop();
		Object.assign(process.env, values);
		try {
			client = newClient();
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
	}, 90_000);
});

describe.each([
	{ provider: "anthropic", model: "claude-sonnet-4-5", key: "ANTHROPIC_API_KEY", supported: true },
	{ provider: "openrouter", model: "anthropic/claude-sonnet-4.5", key: "OPENROUTER_API_KEY", supported: false },
])("RPC Fast support for $provider Claude", ({ provider, model, key, supported }) => {
	let client: RpcClient;
	let sessionDir: string;

	beforeEach(async () => {
		sessionDir = path.join(os.tmpdir(), `omp-rpc-fast-support-test-${Snowflake.next()}`);
		await fs.promises.mkdir(sessionDir, { recursive: true });
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			cwd: sessionDir,
			env: {
				HOME: path.join(sessionDir, "home"),
				XDG_CONFIG_HOME: path.join(sessionDir, "config"),
				XDG_DATA_HOME: path.join(sessionDir, "data"),
				XDG_CACHE_HOME: path.join(sessionDir, "cache"),
				PI_CODING_AGENT_DIR: sessionDir,
				[key]: "test-key",
			},
			provider,
			model,
		});
	});

	afterEach(async () => {
		await client.stop();
		if (sessionDir && fs.existsSync(sessionDir)) {
			removeSyncWithRetries(sessionDir);
		}
	});

	test(`reports fastModeSupported ${supported} and ${supported ? "turns Fast on" : "refuses to turn Fast on"}`, async () => {
		await client.start();
		expect((await client.getState()).fastModeSupported).toBe(supported);

		if (supported) {
			expect(await client.setFastMode(true)).toEqual({ enabled: true, active: true });
		} else {
			expect(await rejectionOf(client.setFastMode(true))).toMatchObject({
				message: "Fast mode is unavailable for the current model.",
			});
			expect((await client.getState()).fastModeEnabled).toBe(false);
		}
	}, 90_000);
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
