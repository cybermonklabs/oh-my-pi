import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage, agentLoop } from "@oh-my-pi/pi-agent-core";
import { completeSimple, type OneshotRetryInfo, retryTransientCompletion, streamSimple } from "@oh-my-pi/pi-ai";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { type ApiKey, resolveApiKeyOnce, resolvedApiKeyBearer, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as awsCredentials from "@oh-my-pi/pi-ai/providers/aws-credentials";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { __providerInFlightForTesting } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	Context,
	DispatchHold,
	FetchImpl,
	Message,
	Model,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { invalidateAllCommandConfigs, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	sentCredential,
	shellQuote,
	trackedTokenCommand,
	useFakeClocks,
} from "./helpers/command-key";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { rejectionOf } from "./helpers/rejection";
import { waitForFile } from "./helpers/skill-image-vision";

function stdoutCommand(value: string): string {
	if (process.platform !== "win32") return `printf %s ${shellQuote(value)}`;
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.stdout.write(${JSON.stringify(value)})`)}`;
}

function failedTrackingCommand(counterFile: string): string {
	if (process.platform !== "win32") return `printf 1 >> ${shellQuote(counterFile)}; exit 1`;
	const script = `const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(counterFile)}, "1");process.exit(1);`;
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

/** Command that exits non-zero while carrying a credential-shaped argument. */
function failingCommandWithSecret(secret: string): string {
	if (process.platform !== "win32") return `false --token=${secret}`;
	return `${JSON.stringify(process.execPath)} -e "process.exit(1)" --token=${secret}`;
}

/** Command that prints the *current* trimmed contents of `file` on each run. */
function stdoutFileCommand(file: string): string {
	if (process.platform !== "win32") return `IFS= read -r t < ${shellQuote(file)}; printf %s "$t"`;
	const script = `const fs=require("node:fs");process.stdout.write(fs.readFileSync(${JSON.stringify(file)}, "utf8").trim());`;
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

/** Command that prints `value` after a one-second delay. */
function slowStdoutCommand(value: string): string {
	if (process.platform !== "win32") return `sleep 1; printf %s ${shellQuote(value)}`;
	const script = `setTimeout(() => process.stdout.write(${JSON.stringify(value)}), 1000)`;
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

/**
 * Like {@link trackedTokenCommand}, but each run touches `startedFile` and then
 * waits for `gateFile` to exist before printing its token.
 */
function gatedTokenCommand(tokenFile: string, counterFile: string, startedFile: string, gateFile: string): string {
	return `printf 1 >> ${shellQuote(counterFile)}; : > ${shellQuote(startedFile)}; while [ ! -e ${shellQuote(gateFile)} ]; do sleep 0.01; done; IFS= read -r token < ${shellQuote(tokenFile)}; printf %s "$token"`;
}

/** A {@link gatedTokenCommand} a test drives; it prints `key-1` until the test emits another token. */
interface GatedKeySource extends KeySource {
	/** Make each later run block, once it has marked its start, until {@link GatedKeySource.openGate}. */
	closeGate(): void;
	/** Let every blocked run, and every later one, print its token. */
	openGate(): void;
	/** Resolve once a run has started since the last {@link GatedKeySource.closeGate}. */
	runStarted(): Promise<void>;
}

/** A {@link gatedTokenCommand} over `gated-*` files in `dir`, its gate open. */
function gatedKeySource(dir: string): GatedKeySource {
	const tokenFile = path.join(dir, "gated-token.txt");
	const counterFile = path.join(dir, "gated-counter.txt");
	const startedFile = path.join(dir, "gated-started");
	const gateFile = path.join(dir, "gated-gate");
	fs.writeFileSync(tokenFile, "key-1");
	fs.writeFileSync(counterFile, "");
	fs.writeFileSync(gateFile, "");
	return {
		command: gatedTokenCommand(tokenFile, counterFile, startedFile, gateFile),
		emit: token => fs.writeFileSync(tokenFile, token),
		runs: () => fs.readFileSync(counterFile, "utf8").length,
		closeGate() {
			fs.rmSync(gateFile);
			fs.rmSync(startedFile, { force: true });
		},
		openGate: () => fs.writeFileSync(gateFile, ""),
		runStarted: () => waitForFile(startedFile),
	};
}

/** Header command that appends `H-start` and `H-end` lines to `logFile` around a real 3 s sleep. */
function slowHeaderCommand(logFile: string): string {
	return `printf 'H-start\\n' >> ${shellQuote(logFile)}; sleep 3; printf 'H-end\\n' >> ${shellQuote(logFile)}; printf h`;
}

/** Key command that appends one line to `logFile` and prints `key-<number of that line>`. */
function loggedKeyCommand(logFile: string): string {
	return `printf 'K\\n' >> ${shellQuote(logFile)}; printf 'key-%s' "$(grep -c . ${shellQuote(logFile)})"`;
}

/** Minimal successful chat-completions SSE stream for the openai-completions provider. */
function okChatCompletionStream(): Response {
	const chunks = [
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
		}),
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		}),
		"[DONE]",
	];
	return new Response(chunks.map(c => `data: ${c}\n\n`).join(""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

/** Minimal successful Anthropic Messages SSE stream. */
function okAnthropicStream(): Response {
	const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const events = [
		{ type: "message_start", message: { id: "msg_acme", usage: { ...usage, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

function unauthorizedResponse(): Response {
	return new Response(JSON.stringify({ error: { message: "invalid api key", type: "authentication_error" } }), {
		status: 401,
		headers: { "Content-Type": "application/json" },
	});
}

/** 429 asking the client to retry after 3 s. */
function rateLimitedResponse(body: object): Response {
	return new Response(JSON.stringify(body), {
		status: 429,
		headers: { "Content-Type": "application/json", "retry-after": "3" },
	});
}

/** Fetch that records each request's credential and streams a successful completion. */
function recordingFetch(sent: string[]): FetchImpl {
	return async (input, init) => {
		sent.push(sentCredential(input, init));
		return okChatCompletionStream();
	};
}

/** Fetch that records each request's credential and answers the first `rejections` requests 401. */
function rejectingFetch(sent: string[], rejections: number, onReject: (count: number) => void): FetchImpl {
	return async (input, init) => {
		sent.push(sentCredential(input, init));
		if (sent.length > rejections) return okChatCompletionStream();
		onReject(sent.length);
		return unauthorizedResponse();
	};
}

/** `withAuth` attempt that records each key and throws a 401 for the first `rejections` attempts. */
function rejectingAttempt(
	attempts: string[],
	rejections: number,
	onReject: (count: number) => void,
): (key: string) => Promise<string> {
	return async key => {
		attempts.push(key);
		if (attempts.length > rejections) return "ok";
		onReject(attempts.length);
		throw Object.assign(new Error("401 authentication_error"), { status: 401 });
	};
}

/**
 * Fetch that records each request's credential headers, 401s until BOTH the
 * bearer and the tenant header carry their refreshed values, then streams a
 * successful completion.
 */
function refreshGateFetch(seen: Array<{ auth?: string; tenant?: string }>): FetchImpl {
	return async (_url, init) => {
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const auth = headers.Authorization;
		const tenant = headers["x-tenant-token"];
		seen.push({ auth, tenant });
		if (auth !== "Bearer fresh-bearer" || tenant !== "fresh-tenant") return unauthorizedResponse();
		return okChatCompletionStream();
	};
}

describe("ModelRegistry command-resolved models.yml values", () => {
	test("does not run a command-backed value outside an enterable project", async () => {
		const enterable = spyOn(piUtils, "directoryIsEnterable").mockResolvedValue(false);
		try {
			expect(await resolveConfigValue("!printf %s home-secret")).toBeUndefined();
		} finally {
			enterable.mockRestore();
		}
	});

	let tempDir = "";
	let authStorage: AuthStorage;
	let modelsPath = "";

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-model-command-values-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		authStorage.close();
		if (!tempDir || !fs.existsSync(tempDir)) return;
		try {
			removeSyncWithRetries(tempDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
		}
	});

	test("provider apiKey and headers resolve from command stdout", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					anthropic: {
						baseUrl: "https://anthropic-proxy.example.com/v1",
						apiKey: `!${stdoutCommand("cmd-api-key")}`,
						authHeader: true,
						headers: { "X-Api-Key": `!${stdoutCommand("cmd-header")}` },
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(registry.hasCommandBackedApiKey("anthropic")).toBe(true);
		expect(registry.hasCommandBackedApiKey("openai")).toBe(false);
		const models = registry.getAll().filter(model => model.provider === "anthropic");

		expect(models.length).toBeGreaterThan(1);
		for (const model of models) {
			const headers = await registry.resolveModelHeaders(model);
			expect(headers?.Authorization).toBe("Bearer cmd-api-key");
			expect(headers?.["X-Api-Key"]).toBe("cmd-header");
		}
		expect(await registry.getApiKey(models[0])).toBe("cmd-api-key");
	});

	test("modelOverrides headers resolve from command stdout", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${stdoutCommand("cmd-api-key")}`,
						authHeader: true,
						models: [{ id: "custom-model", name: "Custom Model" }],
						modelOverrides: {
							"custom-model": { headers: { "X-Model-Key": `!${stdoutCommand("cmd-model-header")}` } },
						},
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");

		expect(model).toBeDefined();
		const headers = await registry.resolveModelHeaders(model!);
		expect(headers?.["X-Model-Key"]).toBe("cmd-model-header");
		expect(headers?.Authorization).toBe("Bearer cmd-api-key");
	});

	test("runtime API keys win without executing configured credential commands", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "configured-key");
		fs.writeFileSync(counterFile, "");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${trackedTokenCommand(tokenFile, counterFile)}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);
		authStorage.keys.setRuntime("custom-proxy", "runtime-key");
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");

		expect(await registry.getApiKey(model)).toBe("runtime-key");
		expect(await registry.getApiKeyForProvider("custom-proxy")).toBe("runtime-key");
		expect(await Bun.file(counterFile).text()).toBe("");
	});

	test("401 reruns a command-backed API key and updates live auth headers", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "stale-key");
		fs.writeFileSync(counterFile, "");
		const command = trackedTokenCommand(tokenFile, counterFile);

		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${command}`,
						authHeader: true,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		expect(await registry.getApiKey(model)).toBe("stale-key");
		fs.writeFileSync(tokenFile, "fresh-key");

		const attemptedKeys: string[] = [];
		const result = await withAuth(registry.resolver(model), async key => {
			attemptedKeys.push(key);
			if (key === "stale-key") {
				throw Object.assign(new Error("401 authentication_error"), { status: 401 });
			}
			if (key === "fresh-key") return "ok";
			throw new Error(`Unexpected API key: ${key}`);
		});

		expect(result).toBe("ok");
		expect(attemptedKeys).toEqual(["stale-key", "fresh-key"]);
		expect(fs.readFileSync(counterFile, "utf8")).toBe("11");
		expect((await registry.resolveModelHeaders(model))?.Authorization).toBe("Bearer fresh-key");
	});

	test("failed 401 refresh discards the rejected command-backed key", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "stale-key");
		fs.writeFileSync(counterFile, "");
		const command = trackedTokenCommand(tokenFile, counterFile);

		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${command}`,
						authHeader: true,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		expect(await registry.getApiKey(model)).toBe("stale-key");
		fs.writeFileSync(tokenFile, "FAIL");

		const refreshed = await registry.resolver(model)({
			lastChance: false,
			error: Object.assign(new Error("401 authentication_error"), { status: 401 }),
			previousKey: "stale-key",
		});

		expect(refreshed).toBeUndefined();
		expect(fs.readFileSync(counterFile, "utf8")).toBe("11");
		expect(await registry.getApiKey(model)).toBeUndefined();
		expect((await registry.resolveModelHeaders(model))?.Authorization).toBeUndefined();
	});

	test("command resolution backs off after failed executions", async () => {
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(counterFile, "");

		// Command increments a counter and then fails (exit 1).
		const trackingCommand = failedTrackingCommand(counterFile);

		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${trackingCommand}`,
					},
				},
			}),
		);

		// Catalog construction records the command without executing it.
		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(fs.readFileSync(counterFile, "utf8")).toBe("");

		const dummyModel: Model<Api> = buildModel({
			id: "foo",
			name: "foo",
			api: "openai-completions",
			provider: "custom-proxy",
			baseUrl: "a",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		});

		// Trigger the fallback resolver which also calls resolveConfigValue.
		await registry.getApiKey(dummyModel);

		// Another call to ensure it hits cache multiple times.
		await registry.getApiKey(dummyModel);

		// The command should have only run once.
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");
	});

	test("a failing apiKey command fails a turn's request as retryable without naming the command", async () => {
		const secret = "sk-synthetic-command-secret";
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${failingCommandWithSecret(secret)}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");

		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const error = await streamSimple(model, context, { apiKey: registry.turnResolver(model) })
			.result()
			.then(
				() => undefined,
				(failure: unknown) => failure,
			);

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(AIError.MissingApiKeyError);
		expect(AIError.retriable(AIError.classify(error))).toBe(true);
		const message = (error as Error).message;
		expect(message).toContain("custom-proxy");
		expect(message).not.toContain(secret);
		expect(message).not.toContain("--token");
	});

	test("a oneshot completion whose apiKey command failed fails fast instead of waiting out the failure backoff", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: "!false",
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");

		// Title, commit-message, memory and auto-repair oneshots resolve keys through
		// `registry.resolver()`; a retry here would sleep out the 30 s backoff.
		const retries: OneshotRetryInfo[] = [];
		const stopRetrying = new AbortController();
		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const outcome = await retryTransientCompletion(
			() => completeSimple(model, context, { apiKey: registry.resolver(model) }),
			{
				signal: stopRetrying.signal,
				onRetry: info => {
					retries.push(info);
					stopRetrying.abort();
				},
			},
		).then(
			message => message.errorMessage,
			(failure: unknown) => (failure instanceof Error ? failure.message : String(failure)),
		);

		expect(retries).toEqual([]);
		expect(outcome).toContain("No API key");
	});

	test("a provider with no apiKey configured still fails with the non-retryable missing-key error", async () => {
		const envKey = spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");

		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const error = await streamSimple(model, context, { apiKey: registry.resolver(model) })
			.result()
			.then(
				() => undefined,
				(failure: unknown) => failure,
			)
			.finally(() => envKey.mockRestore());

		expect(error).toBeInstanceOf(AIError.MissingApiKeyError);
		expect(AIError.retriable(AIError.classify(error))).toBe(false);
	});

	/**
	 * Prompt a real AgentSession whose provider key is a helper that fails on its
	 * first run; with `manualRetry`, `/retry` the failed turn once it settles.
	 */
	async function runCommandKeyedTurn(maxRetries: number, helperRecovers: boolean, manualRetry = false) {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "FAIL");
		fs.writeFileSync(counterFile, "");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${trackedTokenCommand(tokenFile, counterFile)}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");

		const mock = createMockModel({ responses: [{ content: ["answered with the command key"], stopReason: "stop" }] });
		const sentKeys: Array<string | undefined> = [];
		const agent = new Agent({
			getApiKey: requestModel => registry.turnResolver(requestModel, agent.sessionId),
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestModel, streamContext, options) => {
				const seeded =
					typeof options?.apiKey === "function"
						? options.apiKey({ lastChance: false, error: undefined })
						: options?.apiKey;
				if (seeded instanceof Promise) throw new Error("Expected the agent loop to seed its resolved key");
				sentKeys.push(resolvedApiKeyBearer(seeded));
				return mock.stream(requestModel, streamContext, options);
			},
		});
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.maxRetries": maxRetries,
				"retry.baseDelayMs": 500,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
			}),
			modelRegistry: registry,
		});
		// Backoff sleeps advance a virtual clock instead of waiting; the wall
		// clock the command failure window reads follows that same clock.
		mockSchedulerWaitWithClock();
		const wallStart = Date.now();
		const monotonicStart = performance.now();
		vi.spyOn(Date, "now").mockImplementation(() => Math.floor(wallStart + performance.now() - monotonicStart));
		let retries = 0;
		const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") {
				retries += 1;
				// A recovering helper succeeds from here on; only its failure window delays the next run.
				if (helperRecovers) fs.writeFileSync(tokenFile, "recovered-key");
			}
			if (event.type === "auto_retry_end") retryEnds.push(event);
		});

		try {
			await session.prompt("Use the command-keyed provider.");
			await session.waitForIdle();
			const firstRun = { retries, helperRuns: fs.readFileSync(counterFile, "utf8").length };
			if (manualRetry) {
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			}
			const helperRuns = fs.readFileSync(counterFile, "utf8").length;
			return {
				lastMessage: agent.state.messages.at(-1),
				sentKeys,
				retries,
				retryEnds,
				helperRuns,
				elapsedMs: Date.now() - wallStart,
				manualRetry: { retries: retries - firstRun.retries, helperRuns: helperRuns - firstRun.helperRuns },
			};
		} finally {
			await session.dispose();
			await sessionManager.close();
			vi.restoreAllMocks();
		}
	}

	test.each([1, 10])(
		"a turn whose apiKey command failed retries once the failure window passes and completes (maxRetries %d)",
		async maxRetries => {
			const run = await runCommandKeyedTurn(maxRetries, true);

			expect(run.lastMessage).toMatchObject({
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "answered with the command key" }],
			});
			expect(run.sentKeys).toEqual(["recovered-key"]);
			expect(run.retryEnds).toEqual([expect.objectContaining({ success: true })]);
			// The retry waited out the helper's failure window, then re-ran it.
			expect(run.helperRuns).toBe(2);
			expect(run.helperRuns).toBe(run.retries + 1);
			expect(run.elapsedMs).toBeGreaterThanOrEqual(30_000);
		},
	);

	test("a createAgentSession turn whose apiKey command failed retries and completes once the command recovers", async () => {
		const mockSource = "test/model-registry-command-values/create-agent-session";
		registerMockApi(mockSource);
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "FAIL");
		fs.writeFileSync(counterFile, "");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${trackedTokenCommand(tokenFile, counterFile)}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const mock = createMockModel({
			provider: "custom-proxy",
			id: "mock-turn-model",
			responses: [{ content: ["answered with the command key"], stopReason: "stop" }],
		});
		// No `getApiKey`: the session's turns resolve keys through createAgentSession's default.
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry: registry,
			model: mock,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.maxRetries": 10,
				"retry.baseDelayMs": 500,
				"retry.modelFallback": false,
				"features.unexpectedStopDetection": "none",
				"todo.enabled": false,
				"todo.reminders": false,
			}),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: [],
		});
		mockSchedulerWaitWithClock();
		const wallStart = Date.now();
		const monotonicStart = performance.now();
		vi.spyOn(Date, "now").mockImplementation(() => Math.floor(wallStart + performance.now() - monotonicStart));
		const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") fs.writeFileSync(tokenFile, "recovered-key");
			if (event.type === "auto_retry_end") retryEnds.push(event);
		});

		try {
			await session.prompt("Use the command-keyed provider.");
			await session.waitForIdle();

			const last = session.agent.state.messages.at(-1);
			expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(mock.calls).toHaveLength(1);
			expect(retryEnds).toEqual([expect.objectContaining({ success: true })]);
			expect(fs.readFileSync(counterFile, "utf8").length).toBeGreaterThanOrEqual(2);
		} finally {
			await session.dispose();
			vi.restoreAllMocks();
			unregisterCustomApis(mockSource);
		}
	});

	test("a turn whose apiKey command never produces a key stops after 3 command retries without a request", async () => {
		// retry.maxRetries at its default of 10: the key-command cap ends the turn first.
		const run = await runCommandKeyedTurn(10, false);

		expect(run.sentKeys).toEqual([]);
		expect(run.retries).toBe(3);
		// The prompt's key check plus one run per retry, each after the 30 s failure window.
		expect(run.helperRuns).toBe(4);
		expect(run.elapsedMs).toBeGreaterThanOrEqual(90_000);
		expect(run.retryEnds).toEqual([expect.objectContaining({ success: false })]);
		expect(run.lastMessage).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: expect.stringContaining("The apiKey command for provider custom-proxy produced no key"),
		});
	});

	test("/retry after a turn whose apiKey command used up retry.maxRetries gets a fresh key-command budget", async () => {
		const run = await runCommandKeyedTurn(2, false, true);

		expect(run.sentKeys).toEqual([]);
		// The retried turn gets its own 2 retries, and each runs the helper again.
		expect(run.manualRetry).toEqual({ retries: 2, helperRuns: 2 });
		expect(run.retryEnds).toEqual([
			expect.objectContaining({ success: false }),
			expect.objectContaining({ success: false }),
		]);
	});

	test("a provider that runs without a key still dispatches a turn keyless when its apiKey command fails", async () => {
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(counterFile, "");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({ providers: { "bedrock-mantle": { apiKey: `!${failedTrackingCommand(counterFile)}` } } }),
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.getAll().find(candidate => candidate.provider === "bedrock-mantle");
		if (!model) throw new Error("Expected a bundled bedrock-mantle model");
		// Keyless bedrock-mantle signs with the AWS credential chain.
		const credentials = spyOn(awsCredentials, "resolveAwsCredentials").mockResolvedValue({
			accessKeyId: "AKIDSYNTHETIC",
			secretAccessKey: "synthetic-secret",
		});
		const requests: string[] = [];
		const captureFetch: FetchImpl = Object.assign(
			async (input: string | URL | Request) => {
				requests.push(String(input instanceof Request ? input.url : input));
				return new Response("captured", { status: 418 });
			},
			{ preconnect: fetch.preconnect },
		);

		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		await streamSimple(model, context, { apiKey: registry.turnResolver(model), fetch: captureFetch, maxTokens: 16 })
			.result()
			.catch(() => undefined)
			.finally(() => credentials.mockRestore());

		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");
		expect(requests.length).toBeGreaterThan(0);
	});

	test("an abort while withAuth resolves a slow apiKey command reports the abort, not a missing key", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${slowStdoutCommand("slow-key")}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		const controller = new AbortController();
		const reason = new Error("synthetic user abort");
		let attempts = 0;

		const pending = withAuth(
			registry.resolver(model),
			async () => {
				attempts += 1;
				return "sent";
			},
			{ signal: controller.signal },
		);
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
		expect(attempts).toBe(0);
	});

	test("a registry restricted to OAuth account pools keeps the apiKey command turn retry and abort handling", async () => {
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"failing-proxy": {
						baseUrl: "https://failing-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${failingCommandWithSecret("sk-synthetic-command-secret")}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
					"slow-proxy": {
						baseUrl: "https://slow-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${slowStdoutCommand("slow-key")}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);
		const registry = new SessionAccountPoolScope(authStorage, { anthropic: [] }, "pooled-session").registry(
			new ModelRegistry(authStorage, modelsPath),
		);
		const failing = registry.find("failing-proxy", "custom-model");
		const slow = registry.find("slow-proxy", "custom-model");
		if (!failing || !slow) throw new Error("Expected custom models");

		await expect(resolveApiKeyOnce(registry.turnResolver(failing, "turn-session"))).rejects.toBeInstanceOf(
			AIError.CredentialUnavailableError,
		);

		const controller = new AbortController();
		const reason = new Error("synthetic user abort");
		let attempts = 0;
		const pending = withAuth(
			registry.resolver(slow),
			async () => {
				attempts += 1;
				return "sent";
			},
			{ signal: controller.signal },
		);
		controller.abort(reason);

		await expect(pending).rejects.toBe(reason);
		expect(attempts).toBe(0);
	});

	test("401 refreshes a command-backed provider header and retries with the fresh value", async () => {
		const bearerFile = path.join(tempDir, "bearer.txt");
		const tenantFile = path.join(tempDir, "tenant.txt");
		fs.writeFileSync(bearerFile, "stale-bearer");
		fs.writeFileSync(tenantFile, "stale-tenant");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${stdoutFileCommand(bearerFile)}`,
						headers: { "x-tenant-token": `!${stdoutFileCommand(tenantFile)}` },
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		// Materializing the request headers caches the stale command result, as
		// the first live request would. The rotation below is only observed on
		// retry if the 401 path invalidates the command cache and re-runs it.
		expect((await registry.resolveModelHeaders(model))?.["x-tenant-token"]).toBe("stale-tenant");
		expect(await registry.getApiKey(model)).toBe("stale-bearer");
		// The credential backend rotates both tokens out-of-band.
		fs.writeFileSync(bearerFile, "fresh-bearer");
		fs.writeFileSync(tenantFile, "fresh-tenant");

		const seen: Array<{ auth?: string; tenant?: string }> = [];
		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const streamHandle = streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: refreshGateFetch(seen),
			maxTokens: 16,
		});
		for await (const _event of streamHandle) {
			// drain
		}
		const result = await streamHandle.result();

		expect(result.stopReason).not.toBe("error");
		expect(seen).toEqual([
			{ auth: "Bearer stale-bearer", tenant: "stale-tenant" },
			{ auth: "Bearer fresh-bearer", tenant: "fresh-tenant" },
		]);
	});

	test("401 refreshes a command-backed custom model header and retries with the fresh value", async () => {
		const bearerFile = path.join(tempDir, "bearer.txt");
		const tenantFile = path.join(tempDir, "tenant.txt");
		fs.writeFileSync(bearerFile, "stale-bearer");
		fs.writeFileSync(tenantFile, "stale-tenant");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${stdoutFileCommand(bearerFile)}`,
						models: [
							{
								id: "custom-model",
								name: "Custom Model",
								headers: { "x-tenant-token": `!${stdoutFileCommand(tenantFile)}` },
							},
						],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		expect((await registry.resolveModelHeaders(model))?.["x-tenant-token"]).toBe("stale-tenant");
		expect(await registry.getApiKey(model)).toBe("stale-bearer");
		fs.writeFileSync(bearerFile, "fresh-bearer");
		fs.writeFileSync(tenantFile, "fresh-tenant");

		const seen: Array<{ auth?: string; tenant?: string }> = [];
		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const streamHandle = streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: refreshGateFetch(seen),
			maxTokens: 16,
		});
		for await (const _event of streamHandle) {
			// drain
		}
		const result = await streamHandle.result();

		expect(result.stopReason).not.toBe("error");
		expect(seen).toEqual([
			{ auth: "Bearer stale-bearer", tenant: "stale-tenant" },
			{ auth: "Bearer fresh-bearer", tenant: "fresh-tenant" },
		]);
	});

	test("401 refreshes a command-backed modelOverrides header and retries with the fresh value", async () => {
		const bearerFile = path.join(tempDir, "bearer.txt");
		const tenantFile = path.join(tempDir, "tenant.txt");
		fs.writeFileSync(bearerFile, "stale-bearer");
		fs.writeFileSync(tenantFile, "stale-tenant");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${stdoutFileCommand(bearerFile)}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
						modelOverrides: {
							"custom-model": { headers: { "x-tenant-token": `!${stdoutFileCommand(tenantFile)}` } },
						},
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		expect((await registry.resolveModelHeaders(model))?.["x-tenant-token"]).toBe("stale-tenant");
		expect(await registry.getApiKey(model)).toBe("stale-bearer");
		fs.writeFileSync(bearerFile, "fresh-bearer");
		fs.writeFileSync(tenantFile, "fresh-tenant");

		const seen: Array<{ auth?: string; tenant?: string }> = [];
		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const streamHandle = streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: refreshGateFetch(seen),
			maxTokens: 16,
		});
		for await (const _event of streamHandle) {
			// drain
		}
		const result = await streamHandle.result();

		expect(result.stopReason).not.toBe("error");
		expect(seen).toEqual([
			{ auth: "Bearer stale-bearer", tenant: "stale-tenant" },
			{ auth: "Bearer fresh-bearer", tenant: "fresh-tenant" },
		]);
	});

	test("invalidateAllCommandConfigs drops cached stdout so the next resolve re-runs", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		fs.writeFileSync(tokenFile, "initial");
		const config = `!${stdoutFileCommand(tokenFile)}`;

		expect(await resolveConfigValue(config)).toBe("initial");
		fs.writeFileSync(tokenFile, "rotated");
		expect(await resolveConfigValue(config)).toBe("initial");

		invalidateAllCommandConfigs();
		expect(await resolveConfigValue(config)).toBe("rotated");
	});

	test("deduplicates concurrent resolution of the same command", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "shared-key");
		fs.writeFileSync(counterFile, "");
		const config = `!${trackedTokenCommand(tokenFile, counterFile)}`;

		const values = await Promise.all([
			resolveConfigValue(config),
			resolveConfigValue(config),
			resolveConfigValue(config),
		]);

		expect(values).toEqual(["shared-key", "shared-key", "shared-key"]);
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");
	});

	test("refresh('online') re-runs a command-backed API key after the backend rotates", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "stale-key");
		fs.writeFileSync(counterFile, "");
		const command = trackedTokenCommand(tokenFile, counterFile);

		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${command}`,
						authHeader: true,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		expect(await registry.getApiKey(model)).toBe("stale-key");
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

		fs.writeFileSync(tokenFile, "fresh-key");
		// Background / policy reloads must not spawn credential helpers.
		await registry.refresh("online-if-uncached");
		await registry.refresh("offline");
		// Passive online discovery (unscoped /models hub open) must not either.
		await registry.refresh("online");
		expect(await registry.getApiKey(model)).toBe("stale-key");
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

		// User-facing recovery: `omp models refresh`, TUI F5.
		await registry.refresh("online", { refreshCommandCredentials: true });
		expect(await registry.getApiKey(model)).toBe("fresh-key");
		expect(fs.readFileSync(counterFile, "utf8")).toBe("11");
		const refreshed = registry.find("custom-proxy", "custom-model");
		expect(refreshed && (await registry.resolveModelHeaders(refreshed))?.Authorization).toBe("Bearer fresh-key");
	});

	test("refresh('online') retries a command that was negative-cached after a failure", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "FAIL");
		fs.writeFileSync(counterFile, "");
		const command = trackedTokenCommand(tokenFile, counterFile);

		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${command}`,
						authHeader: true,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("custom-proxy", "custom-model");
		if (!model) throw new Error("Expected custom model");
		expect(await registry.getApiKey(model)).toBeUndefined();
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

		// Helper is healthy again, but the 30s failure backoff would still block
		// getApiKey until process restart — unless online refresh clears it.
		fs.writeFileSync(tokenFile, "recovered-key");
		expect(await registry.getApiKey(model)).toBeUndefined();
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

		await registry.refresh("online", { refreshCommandCredentials: true });
		expect(await registry.getApiKey(model)).toBe("recovered-key");
		expect(fs.readFileSync(counterFile, "utf8")).toBe("11");
	});

	test("refreshProvider('online') without refreshCommandCredentials leaves command cache intact", async () => {
		const tokenFile = path.join(tempDir, "token.txt");
		const counterFile = path.join(tempDir, "counter.txt");
		fs.writeFileSync(tokenFile, "stale-key");
		fs.writeFileSync(counterFile, "");

		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"custom-proxy": {
						baseUrl: "https://custom-proxy.example.com/v1",
						api: "openai-completions",
						apiKey: `!${trackedTokenCommand(tokenFile, counterFile)}`,
						models: [{ id: "custom-model", name: "Custom Model" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(await registry.getApiKeyForProvider("custom-proxy")).toBe("stale-key");
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

		fs.writeFileSync(tokenFile, "fresh-key");
		// Hover / auto-refresh: live catalog, same cached credential.
		await registry.refreshProvider("custom-proxy", "online");
		expect(await registry.getApiKeyForProvider("custom-proxy")).toBe("stale-key");
		expect(fs.readFileSync(counterFile, "utf8")).toBe("1");
	});

	test("refreshProvider('online') invalidates only that provider's command cache", async () => {
		const tokenA = path.join(tempDir, "token-a.txt");
		const tokenB = path.join(tempDir, "token-b.txt");
		const counterA = path.join(tempDir, "counter-a.txt");
		const counterB = path.join(tempDir, "counter-b.txt");
		fs.writeFileSync(tokenA, "a-stale");
		fs.writeFileSync(tokenB, "b-stale");
		fs.writeFileSync(counterA, "");
		fs.writeFileSync(counterB, "");

		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"proxy-a": {
						baseUrl: "https://a.example.com/v1",
						api: "openai-completions",
						apiKey: `!${trackedTokenCommand(tokenA, counterA)}`,
						models: [{ id: "model-a", name: "A" }],
					},
					"proxy-b": {
						baseUrl: "https://b.example.com/v1",
						api: "openai-completions",
						apiKey: `!${trackedTokenCommand(tokenB, counterB)}`,
						models: [{ id: "model-b", name: "B" }],
					},
				},
			}),
		);

		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-stale");
		expect(await registry.getApiKeyForProvider("proxy-b")).toBe("b-stale");
		expect(fs.readFileSync(counterA, "utf8")).toBe("1");
		expect(fs.readFileSync(counterB, "utf8")).toBe("1");

		fs.writeFileSync(tokenA, "a-fresh");
		fs.writeFileSync(tokenB, "b-fresh");
		await registry.refreshProvider("proxy-a", "online", { refreshCommandCredentials: true });

		expect(await registry.getApiKeyForProvider("proxy-a")).toBe("a-fresh");
		expect(await registry.getApiKeyForProvider("proxy-b")).toBe("b-stale");
		expect(fs.readFileSync(counterA, "utf8")).toBe("11");
		expect(fs.readFileSync(counterB, "utf8")).toBe("1");
	});

	test("refreshProvider('online') re-runs extension-registered command-backed headers", async () => {
		const providerHeaderFile = path.join(tempDir, "provider-header.txt");
		const modelHeaderFile = path.join(tempDir, "model-header.txt");
		const providerCounter = path.join(tempDir, "provider-counter.txt");
		const modelCounter = path.join(tempDir, "model-counter.txt");
		fs.writeFileSync(providerHeaderFile, "stale-provider");
		fs.writeFileSync(modelHeaderFile, "stale-model");
		fs.writeFileSync(providerCounter, "");
		fs.writeFileSync(modelCounter, "");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: {} }));

		const registry = new ModelRegistry(authStorage, modelsPath);
		registry.registerProvider("ext-proxy", {
			baseUrl: "https://ext.example.com/v1",
			api: "openai-completions",
			apiKey: "literal-key",
			headers: { "x-tenant-token": `!${trackedTokenCommand(providerHeaderFile, providerCounter)}` },
			models: [
				{
					id: "ext-model",
					name: "Ext",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 4096,
					maxTokens: 1024,
					headers: { "x-model-token": `!${trackedTokenCommand(modelHeaderFile, modelCounter)}` },
				},
			],
		});

		const model = registry.find("ext-proxy", "ext-model");
		if (!model) throw new Error("Expected extension model");
		const initialHeaders = await registry.resolveModelHeaders(model);
		expect(initialHeaders?.["x-tenant-token"]).toBe("stale-provider");
		expect(initialHeaders?.["x-model-token"]).toBe("stale-model");
		expect(fs.readFileSync(providerCounter, "utf8")).toBe("1");
		expect(fs.readFileSync(modelCounter, "utf8")).toBe("1");

		fs.writeFileSync(providerHeaderFile, "fresh-provider");
		fs.writeFileSync(modelHeaderFile, "fresh-model");
		await registry.refreshProvider("ext-proxy", "online", { refreshCommandCredentials: true });

		const refreshed = registry.find("ext-proxy", "ext-model");
		const refreshedHeaders = refreshed ? await registry.resolveModelHeaders(refreshed) : undefined;
		expect(refreshedHeaders?.["x-tenant-token"]).toBe("fresh-provider");
		expect(refreshedHeaders?.["x-model-token"]).toBe("fresh-model");
		expect(fs.readFileSync(providerCounter, "utf8")).toBe("11");
		expect(fs.readFileSync(modelCounter, "utf8")).toBe("11");
	});

	test("refreshProvider re-runs fetchDynamicModels header commands after explicit credential refresh", async () => {
		const modelHeaderFile = path.join(tempDir, "dynamic-header.txt");
		const modelCounter = path.join(tempDir, "dynamic-counter.txt");
		fs.writeFileSync(modelHeaderFile, "stale-dynamic");
		fs.writeFileSync(modelCounter, "");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: {} }));

		const registry = new ModelRegistry(authStorage, modelsPath);
		registry.registerProvider("dyn-proxy", {
			baseUrl: "https://dyn.example.com/v1",
			api: "openai-completions",
			apiKey: "literal-key",
			fetchDynamicModels: async () => [
				{
					id: "dyn-model",
					name: "Dyn",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 4096,
					maxTokens: 1024,
					headers: { "x-model-token": `!${trackedTokenCommand(modelHeaderFile, modelCounter)}` },
				},
			],
		});

		await registry.refreshProvider("dyn-proxy", "online");
		const model = registry.find("dyn-proxy", "dyn-model");
		if (!model) throw new Error("Expected dynamic model");
		expect((await registry.resolveModelHeaders(model))?.["x-model-token"]).toBe("stale-dynamic");
		expect(fs.readFileSync(modelCounter, "utf8")).toBe("1");

		fs.writeFileSync(modelHeaderFile, "fresh-dynamic");
		await registry.refreshProvider("dyn-proxy", "online");
		const cached = registry.find("dyn-proxy", "dyn-model");
		expect(cached && (await registry.resolveModelHeaders(cached))?.["x-model-token"]).toBe("stale-dynamic");
		expect(fs.readFileSync(modelCounter, "utf8")).toBe("1");

		await registry.refreshProvider("dyn-proxy", "online", { refreshCommandCredentials: true });
		const refreshed = registry.find("dyn-proxy", "dyn-model");
		expect(refreshed && (await registry.resolveModelHeaders(refreshed))?.["x-model-token"]).toBe("fresh-dynamic");
		expect(fs.readFileSync(modelCounter, "utf8")).toBe("11");
	});

	test("401 refreshes a fetchDynamicModels command-backed header", async () => {
		const bearerFile = path.join(tempDir, "bearer.txt");
		const tenantFile = path.join(tempDir, "tenant.txt");
		fs.writeFileSync(bearerFile, "stale-bearer");
		fs.writeFileSync(tenantFile, "stale-tenant");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: {} }));

		const registry = new ModelRegistry(authStorage, modelsPath);
		registry.registerProvider("dyn-proxy", {
			baseUrl: "https://dyn.example.com/v1",
			api: "openai-completions",
			apiKey: `!${stdoutFileCommand(bearerFile)}`,
			authHeader: true,
			fetchDynamicModels: async () => [
				{
					id: "dyn-model",
					name: "Dyn",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 4096,
					maxTokens: 1024,
					headers: { "x-tenant-token": `!${stdoutFileCommand(tenantFile)}` },
				},
			],
		});

		await registry.refreshProvider("dyn-proxy", "online");
		const model = registry.find("dyn-proxy", "dyn-model");
		if (!model) throw new Error("Expected dynamic model");
		expect((await registry.resolveModelHeaders(model))?.["x-tenant-token"]).toBe("stale-tenant");
		expect(await registry.getApiKey(model)).toBe("stale-bearer");
		fs.writeFileSync(bearerFile, "fresh-bearer");
		fs.writeFileSync(tenantFile, "fresh-tenant");

		const seen: Array<{ auth?: string; tenant?: string }> = [];
		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const streamHandle = streamSimple(model, context, {
			apiKey: registry.resolver(model),
			fetch: refreshGateFetch(seen),
			maxTokens: 16,
		});
		for await (const _event of streamHandle) {
			// drain
		}
		const result = await streamHandle.result();

		expect(result.stopReason).not.toBe("error");
		expect(seen).toEqual([
			{ auth: "Bearer stale-bearer", tenant: "stale-tenant" },
			{ auth: "Bearer fresh-bearer", tenant: "fresh-tenant" },
		]);
	});

	describe("apiKeyMaxAgeSeconds", () => {
		const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		let clocks: FakeClocks;

		afterEach(() => {
			vi.restoreAllMocks();
			__providerInFlightForTesting.setWaitObserver(undefined);
			__providerInFlightForTesting.setRoot(undefined);
		});

		function advanceClocks(ms: number): void {
			clocks.monotonicMs += ms;
			clocks.wallMs += ms;
		}

		/** Retry sleeps of 1 s or more return at once, after moving both fake clocks by their delay. */
		function fastForwardRetryWaits(): void {
			const realWait = scheduler.wait.bind(scheduler);
			spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
				if (delay < 1_000) return realWait(delay, options);
				advanceClocks(delay);
			});
		}

		function completionsProvider(
			command: string,
			settings: Record<string, unknown>,
			modelId = "acme-model",
		): Record<string, unknown> {
			return {
				baseUrl: "https://acme.example.com/v1",
				api: "openai-completions",
				apiKey: `!${command}`,
				models: [{ id: modelId, name: modelId }],
				...settings,
			};
		}

		async function registryWith(providers: Record<string, Record<string, unknown>>): Promise<ModelRegistry> {
			await Bun.write(modelsPath, JSON.stringify({ providers }));
			return new ModelRegistry(authStorage, modelsPath);
		}

		function requireModel(registry: ModelRegistry, provider: string, modelId = "acme-model"): Model<Api> {
			const model = registry.find(provider, modelId);
			if (!model) throw new Error(`Expected ${provider}/${modelId}`);
			return model;
		}

		/** One request through `streamSimple`, drained to its final message. */
		async function send(
			model: Model<Api>,
			apiKey: ApiKey,
			fetch: FetchImpl,
			options?: SimpleStreamOptions,
		): Promise<AssistantMessage> {
			const handle = streamSimple(model, context, { ...options, apiKey, fetch, maxTokens: 16 });
			for await (const _event of handle) {
				// drain
			}
			return handle.result();
		}

		// A1
		test("reuses the key output under the limit and sends a new run's output past it", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);

			await send(model, registry.resolver(model), fetch);
			key.emit("key-2");
			advanceClocks(1_000);
			await send(model, registry.resolver(model), fetch);
			expect(key.runs()).toBe(1);
			advanceClocks(2_000);
			await send(model, registry.resolver(model), fetch);

			expect(sent).toEqual(["key-1", "key-1", "key-2"]);
			expect(key.runs()).toBe(2);
		});

		// A2
		test("runs again at exactly the limit and not 1 ms before, counting the age from the run's start", async () => {
			clocks = useFakeClocks();
			const tokenFile = path.join(tempDir, "token.txt");
			const counterFile = path.join(tempDir, "counter.txt");
			const startedFile = path.join(tempDir, "started");
			const gateFile = path.join(tempDir, "gate");
			fs.writeFileSync(tokenFile, "key-1");
			fs.writeFileSync(counterFile, "");
			const registry = await registryWith({
				acme: completionsProvider(gatedTokenCommand(tokenFile, counterFile, startedFile, gateFile), {
					apiKeyMaxAgeSeconds: 2,
				}),
			});
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);
			const runs = () => fs.readFileSync(counterFile, "utf8").length;

			// The first run takes 0.5 s of monotonic time.
			const first = send(model, registry.resolver(model), fetch);
			await waitForFile(startedFile);
			advanceClocks(500);
			fs.writeFileSync(gateFile, "");
			await first;
			fs.writeFileSync(tokenFile, "key-2");

			advanceClocks(1_499);
			await send(model, registry.resolver(model), fetch);
			expect(runs()).toBe(1);
			advanceClocks(1);
			await send(model, registry.resolver(model), fetch);

			expect(sent).toEqual(["key-1", "key-1", "key-2"]);
			expect(runs()).toBe(2);
		});

		// A3
		test("without the setting reuses the key output after two hours with a single run", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, {}) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);

			await send(model, registry.resolver(model), fetch);
			key.emit("key-2");
			advanceClocks(2 * 60 * 60 * 1_000);
			await send(model, registry.resolver(model), fetch);

			expect(sent).toEqual(["key-1", "key-1"]);
			expect(key.runs()).toBe(1);
		});

		// A4
		test("ten concurrent requests past the limit share one run and all send its output", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);

			await send(model, registry.resolver(model), fetch);
			key.emit("key-2");
			advanceClocks(3_000);
			await Promise.all(Array.from({ length: 10 }, () => send(model, registry.resolver(model), fetch)));

			expect(sent).toEqual(["key-1", ...Array.from({ length: 10 }, () => "key-2")]);
			expect(key.runs()).toBe(2);
		});

		/**
		 * Request A sends `key-1` and holds its response. After `startRun`, request B starts a run of
		 * the key command that blocks until A's forced resolution has joined a run or started one, and
		 * A's 401 comes while B's run blocks. Returns what A and B sent and how often the command ran.
		 */
		async function a401WhileARunIsInFlight(
			settings: Record<string, unknown>,
			startRun: () => void,
		): Promise<{ sentA: string[]; sentB: string[]; runs: number }> {
			clocks = useFakeClocks();
			const key = gatedKeySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, settings) });
			const model = requireModel(registry, "acme");

			const sentA: string[] = [];
			const aSent = Promise.withResolvers<void>();
			const answerA = Promise.withResolvers<void>();
			const fetchA: FetchImpl = async (input, init) => {
				sentA.push(sentCredential(input, init));
				if (sentA.length > 1) return okChatCompletionStream();
				aSent.resolve();
				await answerA.promise;
				return unauthorizedResponse();
			};
			const requestA = send(model, registry.resolver(model), fetchA);
			await aSent.promise;

			key.closeGate();
			key.emit("key-2");
			startRun();
			const sentB: string[] = [];
			const requestB = send(model, registry.resolver(model), recordingFetch(sentB));
			await key.runStarted();

			// A's forced resolution opens the gate once it has joined B's run or started its own.
			const getWithCredential = authStorage.keys.getWithCredential.bind(authStorage.keys);
			spyOn(authStorage.keys, "getWithCredential").mockImplementation((provider, sessionId, options) => {
				const resolved = getWithCredential(provider, sessionId, options);
				if (options?.forceRefresh) key.openGate();
				return resolved;
			});
			answerA.resolve();
			const [resultA, resultB] = await Promise.all([requestA, requestB]);

			expect(resultA.stopReason).not.toBe("error");
			expect(resultB.stopReason).not.toBe("error");
			return { sentA, sentB, runs: key.runs() };
		}

		// F1
		test("a 401 that comes while an age re-run is in flight joins that run: one new run, and both requests send its output", async () => {
			const { sentA, sentB, runs } = await a401WhileARunIsInFlight({ apiKeyMaxAgeSeconds: 2 }, () =>
				advanceClocks(3_000),
			);

			expect(sentA).toEqual(["key-1", "key-2"]);
			expect(sentB).toEqual(["key-2"]);
			expect(runs).toBe(2);
		});

		// F1 control. Without the setting the output does not age, so B's run follows an explicit refresh.
		test("without the setting, a 401 that comes while a run is in flight starts a second run, as before", async () => {
			const { sentA, sentB, runs } = await a401WhileARunIsInFlight({}, invalidateAllCommandConfigs);

			expect(sentA).toEqual(["key-1", "key-2"]);
			expect(sentB).toEqual(["key-2"]);
			expect(runs).toBe(3);
		});

		// F1 through the explicit refresh
		test("an explicit credential refresh while an age re-run is in flight keeps that run as the one both requests share", async () => {
			clocks = useFakeClocks();
			const key = gatedKeySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);
			await send(model, registry.resolver(model), fetch);

			key.closeGate();
			key.emit("key-2");
			advanceClocks(3_000);
			const requestB = send(model, registry.resolver(model), fetch);
			await key.runStarted();
			invalidateAllCommandConfigs();
			const requestC = send(model, registry.resolver(model), fetch);
			key.openGate();
			await Promise.all([requestB, requestC]);

			expect(sent).toEqual(["key-1", "key-2", "key-2"]);
			expect(key.runs()).toBe(2);
		});

		// A5: real clocks, since a real `sleep` in the header command cannot move a fake one.
		test("through the agent loop's seeded key, sends the output of a key run that started after a slow header command ended", async () => {
			const logFile = path.join(tempDir, "order.log");
			const registry = await registryWith({
				acme: completionsProvider(loggedKeyCommand(logFile), {
					apiKeyMaxAgeSeconds: 2,
					headers: { "x-slow": `!${slowHeaderCommand(logFile)}` },
				}),
			});
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const convertToLlm = (messages: AgentMessage[]): Message[] =>
				messages.filter(
					message => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
				) as Message[];

			await agentLoop(
				[{ role: "user", content: "hi", timestamp: 0 }],
				{ systemPrompt: ["s"], messages: [], tools: [] },
				{
					model,
					convertToLlm,
					getApiKey: target => registry.resolver(target),
					fetch: recordingFetch(sent),
					maxTokens: 16,
				},
			).result();

			const lines = (await Bun.file(logFile).text()).trim().split("\n");
			const headerEndLine = lines.indexOf("H-end") + 1;
			expect(headerEndLine).toBeGreaterThan(0);
			expect(sent).toHaveLength(1);
			// The key names the log line its run wrote when it started.
			expect(Number(sent[0].slice("key-".length))).toBeGreaterThan(headerEndLine);
		}, 20_000);

		/**
		 * Hold one request in its provider's only in-flight slot, start a second that
		 * waits for it, then move the clocks 3 s and emit a new token while it waits:
		 * the waiting request carries the output of one run made after the wait.
		 */
		async function expectKeyReadAfterSlotWait(settings: Record<string, unknown>): Promise<void> {
			clocks = useFakeClocks();
			__providerInFlightForTesting.setRoot(path.join(tempDir, "in-flight"));
			const key = keySource(tempDir);
			const registry = await registryWith({
				acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2, ...settings }),
			});
			const model = requireModel(registry, "acme");
			const holderDispatched = Promise.withResolvers<void>();
			const releaseHolder = Promise.withResolvers<void>();
			const sent: string[] = [];
			const fetch: FetchImpl = async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length === 1) {
					holderDispatched.resolve();
					await releaseHolder.promise;
				}
				return okChatCompletionStream();
			};
			const limits: SimpleStreamOptions = { maxInFlightRequests: { acme: 1 } };

			const holder = send(model, registry.resolver(model), fetch, limits);
			await holderDispatched.promise;
			const waiting = Promise.withResolvers<void>();
			__providerInFlightForTesting.setWaitObserver(provider => {
				if (provider === "acme") waiting.resolve();
			});
			const waiter = send(model, registry.resolver(model), fetch, limits);
			await waiting.promise;
			key.emit("key-2");
			advanceClocks(3_000);
			releaseHolder.resolve();
			await Promise.all([holder, waiter]);

			expect(sent).toEqual(["key-1", "key-2"]);
			expect(key.runs()).toBe(2);
		}

		// A6
		test("a request that waits past the limit for its provider slot sends a key read after the wait", async () => {
			await expectKeyReadAfterSlotWait({});
		});

		// A6
		test("with authHeader, the bearer of a request that waited past the limit for its slot carries the key read after the wait", async () => {
			await expectKeyReadAfterSlotWait({ authHeader: true });
		});

		// K1
		test("a request a dispatch hold keeps past the limit sends a key read after the hold", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const beforeDispatch: DispatchHold = async () => {
				held.resolve();
				await release.promise;
			};

			const request = send(model, registry.resolver(model), recordingFetch(sent), { beforeDispatch });
			await held.promise;
			key.emit("key-2");
			advanceClocks(3_000);
			release.resolve();
			await request;

			expect(sent).toEqual(["key-2"]);
			expect(key.runs()).toBe(2);
		});

		/**
		 * One request per simulated second for 120 s while the monotonic clock steps
		 * 1 s forward and the wall clock 30 s back; a run in second N prints
		 * `key-<N>`. Returns the seconds at which the key command ran.
		 */
		async function requestEachSecondWhileWallClockStepsBack(
			registry: ModelRegistry,
			model: Model<Api>,
			key: KeySource,
		): Promise<number[]> {
			const runsAt: number[] = [];
			const fetch = recordingFetch([]);
			for (let second = 0; second <= 120; second++) {
				if (second > 0) {
					clocks.monotonicMs += 1_000;
					clocks.wallMs -= 30_000;
				}
				key.emit(`key-${second}`);
				const before = key.runs();
				await send(model, registry.resolver(model), fetch);
				if (key.runs() > before) runsAt.push(second);
			}
			return runsAt;
		}

		// A7
		test("measures the age on the monotonic clock while the wall clock steps back", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) });
			const model = requireModel(registry, "acme");

			expect(await requestEachSecondWhileWallClockStepsBack(registry, model, key)).toEqual([0, 60, 120]);
		});

		// A8
		test("a wall-clock jump forward does not age the key output", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) });
			const model = requireModel(registry, "acme");
			const fetch = recordingFetch([]);
			const runsAt: number[] = [];

			for (let second = 0; second <= 60; second++) {
				if (second > 0) advanceClocks(1_000);
				if (second === 1) clocks.wallMs += 2 * 60 * 60 * 1_000;
				const before = key.runs();
				await send(model, registry.resolver(model), fetch);
				if (key.runs() > before) runsAt.push(second);
			}

			expect(runsAt).toEqual([0, 60]);
		});

		// A9
		test("after the wall clock stepped back, a 401 forces one new run and the resent request carries its output", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) });
			const model = requireModel(registry, "acme");
			await requestEachSecondWhileWallClockStepsBack(registry, model, key);

			key.emit("key-forced");
			const sent: string[] = [];
			const result = await send(
				model,
				registry.resolver(model),
				rejectingFetch(sent, 1, () => {}),
			);

			expect(result.stopReason).not.toBe("error");
			expect(sent).toEqual(["key-120", "key-forced"]);
			// Runs at 0, 60 and 120 s, then the one 401-forced run.
			expect(key.runs()).toBe(4);
		});

		// A10
		test("a single 401 forces one new run and one retry through streamSimple and withAuth", async () => {
			clocks = useFakeClocks();
			const alpha = keySource(tempDir, "alpha");
			const beta = keySource(tempDir, "beta");
			const registry = await registryWith({
				alpha: completionsProvider(alpha.command, { apiKeyMaxAgeSeconds: 2 }, "alpha-model"),
				beta: completionsProvider(beta.command, { apiKeyMaxAgeSeconds: 2 }, "beta-model"),
			});

			const streamModel = requireModel(registry, "alpha", "alpha-model");
			const sent: string[] = [];
			const result = await send(
				streamModel,
				registry.resolver(streamModel),
				rejectingFetch(sent, 1, () => alpha.emit("key-2")),
			);
			expect(result.stopReason).not.toBe("error");
			expect(sent).toEqual(["key-1", "key-2"]);
			expect(alpha.runs()).toBe(2);

			const attempts: string[] = [];
			const outcome = await withAuth(
				registry.resolver(requireModel(registry, "beta", "beta-model")),
				rejectingAttempt(attempts, 1, () => beta.emit("key-2")),
			);
			expect(outcome).toBe("ok");
			expect(attempts).toEqual(["key-1", "key-2"]);
			expect(beta.runs()).toBe(2);
		});

		/** Each 401 moves the clocks past the limit and makes the key command print the next token. */
		function passLimitOnReject(key: KeySource): (count: number) => void {
			return count => {
				advanceClocks(3_000);
				key.emit(`key-${count + 1}`);
			};
		}

		/**
		 * Two 401s through both drivers. Each 401 emits a new token (and, with
		 * `pastLimitOnReject`, first moves the clocks past the limit), so any extra
		 * run would yield a key the drivers have not tried yet.
		 */
		async function expectSecond401ReturnedAfterOneNewRun(pastLimitOnReject: boolean): Promise<void> {
			clocks = useFakeClocks();
			const alpha = keySource(tempDir, "alpha");
			const beta = keySource(tempDir, "beta");
			const registry = await registryWith({
				alpha: completionsProvider(alpha.command, { apiKeyMaxAgeSeconds: 2 }, "alpha-model"),
				beta: completionsProvider(beta.command, { apiKeyMaxAgeSeconds: 2 }, "beta-model"),
			});
			const onReject = (source: KeySource): ((count: number) => void) =>
				pastLimitOnReject ? passLimitOnReject(source) : count => source.emit(`key-${count + 1}`);

			const streamModel = requireModel(registry, "alpha", "alpha-model");
			const sent: string[] = [];
			const result = await send(
				streamModel,
				registry.resolver(streamModel),
				rejectingFetch(sent, 2, onReject(alpha)),
			);
			expect(result.stopReason).toBe("error");
			expect(sent).toEqual(["key-1", "key-2"]);
			expect(alpha.runs()).toBe(2);

			const attempts: string[] = [];
			const failure = await rejectionOf(
				withAuth(
					registry.resolver(requireModel(registry, "beta", "beta-model")),
					rejectingAttempt(attempts, 2, onReject(beta)),
				),
			);
			expect((failure as { status?: number } | undefined)?.status).toBe(401);
			expect(attempts).toEqual(["key-1", "key-2"]);
			expect(beta.runs()).toBe(2);
		}

		// A11
		test("a second 401 goes back to the caller after two requests and one new run through both drivers", async () => {
			await expectSecond401ReturnedAfterOneNewRun(false);
		});

		// A12
		test("a second 401 still goes back to the caller when the clock passed the limit between attempts", async () => {
			await expectSecond401ReturnedAfterOneNewRun(true);
		});

		// A12 through `authStorage.keys.resolver`
		test("through authStorage.keys.resolver, a second 401 goes back to the caller when the clock passed the limit between attempts", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });

			const attempts: string[] = [];
			const failure = await rejectionOf(
				withAuth(authStorage.keys.resolver("acme"), rejectingAttempt(attempts, 2, passLimitOnReject(key))),
			);

			expect((failure as { status?: number } | undefined)?.status).toBe(401);
			expect(attempts).toEqual(["key-1", "key-2"]);
			expect(key.runs()).toBe(2);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		});

		/** One chat-completions request from a client through the auth gateway's router; whether the client got a success. */
		async function routeThroughGateway(model: Model<Api>, fetch: FetchImpl): Promise<boolean> {
			const router = createAuthGatewayRouter({ storage: authStorage, resolveModel: () => model, fetch });
			try {
				const response = await router.route(
					new Request("http://gateway.test/v1/chat/completions", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							model: `${model.provider}/${model.id}`,
							messages: [{ role: "user", content: "hi" }],
							stream: false,
						}),
					}),
					"test",
				);
				await response.arrayBuffer();
				return response.ok;
			} finally {
				router.close();
			}
		}

		// A12 through the auth gateway's resolver
		test("through the auth gateway, a second 401 goes back to the client when the clock passed the limit between attempts", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const succeeded = await routeThroughGateway(model, rejectingFetch(sent, 2, passLimitOnReject(key)));

			// The gateway answers the client with the upstream failure; a third request would have succeeded.
			expect(succeeded).toBe(false);
			expect(sent).toEqual(["key-1", "key-2"]);
			expect(key.runs()).toBe(2);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		});

		/** Each 401 comes 1 s after its request, under the limit, and makes the key command print the next token. */
		function underLimitOnReject(key: KeySource): (count: number) => void {
			return count => {
				advanceClocks(1_000);
				key.emit(`key-${count + 1}`);
			};
		}

		// F2 through `authStorage.keys.resolver`
		test("through authStorage.keys.resolver, a 401 under the limit forces one new run and the retry sends its output", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) });

			const attempts: string[] = [];
			const outcome = await withAuth(
				authStorage.keys.resolver("acme"),
				rejectingAttempt(attempts, 1, underLimitOnReject(key)),
			).catch((error: unknown) => error);

			expect(attempts).toEqual(["key-1", "key-2"]);
			expect(outcome).toBe("ok");
			expect(key.runs()).toBe(2);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		});

		// F2 through the auth gateway's resolver
		test("through the auth gateway, a 401 under the limit forces one new run and the retry sends its output", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) });
			const model = requireModel(registry, "acme");

			const sent: string[] = [];
			const succeeded = await routeThroughGateway(model, rejectingFetch(sent, 1, underLimitOnReject(key)));

			expect(sent).toEqual(["key-1", "key-2"]);
			expect(succeeded).toBe(true);
			expect(key.runs()).toBe(2);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		});

		// F2, second 401 through `authStorage.keys.resolver`
		test("through authStorage.keys.resolver, a second 401 under the limit goes back to the caller after two requests and one new run", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) });

			const attempts: string[] = [];
			const failure = await rejectionOf(
				withAuth(authStorage.keys.resolver("acme"), rejectingAttempt(attempts, 2, underLimitOnReject(key))),
			);

			expect(attempts).toEqual(["key-1", "key-2"]);
			expect((failure as { status?: number } | undefined)?.status).toBe(401);
			expect(key.runs()).toBe(2);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		});

		// F2, second 401 through the auth gateway's resolver
		test("through the auth gateway, a second 401 under the limit goes back to the client after two requests and one new run", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) });
			const model = requireModel(registry, "acme");

			const sent: string[] = [];
			const succeeded = await routeThroughGateway(model, rejectingFetch(sent, 2, underLimitOnReject(key)));

			expect(sent).toEqual(["key-1", "key-2"]);
			expect(succeeded).toBe(false);
			expect(key.runs()).toBe(2);
			// Read after the requests: the row holds the registry whose limits its key has (a collected one drops them).
			expect(registry.getError()).toBeUndefined();
		});

		// F2 control
		test("without the setting, a 401 through authStorage.keys.resolver or the auth gateway runs no command and goes back to the caller, as before", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, {}) });
			const model = requireModel(registry, "acme");

			const attempts: string[] = [];
			const failure = await rejectionOf(
				withAuth(authStorage.keys.resolver("acme"), rejectingAttempt(attempts, 1, underLimitOnReject(key))),
			);
			expect(attempts).toEqual(["key-1"]);
			expect((failure as { status?: number } | undefined)?.status).toBe(401);

			const sent: string[] = [];
			expect(await routeThroughGateway(model, rejectingFetch(sent, 1, underLimitOnReject(key)))).toBe(false);
			expect(sent).toEqual(["key-1"]);
			expect(key.runs()).toBe(1);
		});

		// A13
		test("a failed age re-run sends the last output and backs off 30 s on the monotonic clock", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);

			await send(model, registry.resolver(model), fetch);
			key.emit("FAIL");
			advanceClocks(3_000);
			await send(model, registry.resolver(model), fetch);
			expect(sent).toEqual(["key-1", "key-1"]);
			expect(key.runs()).toBe(2);

			key.emit("key-2");
			advanceClocks(10_000);
			await send(model, registry.resolver(model), fetch);
			expect(key.runs()).toBe(2);
			advanceClocks(21_000);
			await send(model, registry.resolver(model), fetch);

			expect(sent).toEqual(["key-1", "key-1", "key-1", "key-2"]);
			expect(key.runs()).toBe(3);
		});

		// A14
		test("the failure backoff of an age-limited command ignores a wall clock stepped back", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);

			await send(model, registry.resolver(model), fetch);
			key.emit("FAIL");
			advanceClocks(3_000);
			await send(model, registry.resolver(model), fetch);
			expect(key.runs()).toBe(2);

			clocks.wallMs -= 60 * 60 * 1_000;
			key.emit("key-2");
			advanceClocks(30_000);
			await send(model, registry.resolver(model), fetch);

			expect(sent).toEqual(["key-1", "key-1", "key-2"]);
			expect(key.runs()).toBe(3);
		});

		// A20
		test("without the setting a failed run backs off on the wall clock", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			key.emit("FAIL");
			const registry = await registryWith({ acme: completionsProvider(key.command, {}) });
			const model = requireModel(registry, "acme");

			expect(await registry.getApiKey(model)).toBeUndefined();
			expect(key.runs()).toBe(1);
			clocks.wallMs += 31_000;
			await registry.getApiKey(model);
			expect(key.runs()).toBe(2);
			clocks.monotonicMs += 31_000;
			await registry.getApiKey(model);
			expect(key.runs()).toBe(2);
		});

		// A15
		test("providers that share one key command use the smallest limit", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({
				alpha: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }, "alpha-model"),
				beta: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }, "beta-model"),
			});
			const model = requireModel(registry, "beta", "beta-model");
			const sent: string[] = [];
			const fetch = recordingFetch(sent);

			await send(model, registry.resolver(model), fetch);
			key.emit("key-2");
			advanceClocks(3_000);
			await send(model, registry.resolver(model), fetch);

			expect(sent).toEqual(["key-1", "key-2"]);
			expect(key.runs()).toBe(2);
		});

		// A16
		test("models.yml validation refuses a zero, negative, fractional or string limit, naming the field", async () => {
			const key = keySource(tempDir);
			for (const value of [0, -1, 1.5, "60"]) {
				const registry = await registryWith({
					acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: value }),
				});
				expect(registry.getError()?.message ?? "").toContain("apiKeyMaxAgeSeconds");
			}
		});

		// A16
		test("a built-in provider overriding only baseUrl and apiKey takes the limit", async () => {
			clocks = useFakeClocks();
			const key = keySource(tempDir);
			const registry = await registryWith({
				anthropic: {
					baseUrl: "https://anthropic-proxy.example.com/v1",
					apiKey: `!${key.command}`,
					apiKeyMaxAgeSeconds: 60,
				},
			});
			expect(registry.getError()).toBeUndefined();
			const model = registry.getAll().find(candidate => candidate.provider === "anthropic");
			if (!model) throw new Error("Expected an anthropic model");

			expect(await registry.getApiKey(model)).toBe("key-1");
			key.emit("key-2");
			advanceClocks(59_000);
			expect(await registry.getApiKey(model)).toBe("key-1");
			advanceClocks(1_000);
			expect(await registry.getApiKey(model)).toBe("key-2");
			expect(key.runs()).toBe(2);
		});

		// A17
		test("migrating models.json to models.yml keeps the limit", async () => {
			const key = keySource(tempDir);
			const ymlPath = path.join(tempDir, "models.yml");
			await Bun.write(
				modelsPath,
				JSON.stringify({ providers: { acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 60 }) } }),
			);

			new ModelRegistry(authStorage, ymlPath);

			const migrated = Bun.YAML.parse(await Bun.file(ymlPath).text()) as {
				providers?: Record<string, { apiKeyMaxAgeSeconds?: unknown }>;
			};
			expect(migrated.providers?.acme?.apiKeyMaxAgeSeconds).toBe(60);
		});

		// A21
		test("an Anthropic provider retry after a 429 carries a key read after the retry wait", async () => {
			clocks = useFakeClocks();
			fastForwardRetryWaits();
			const key = keySource(tempDir);
			const registry = await registryWith({
				acme: {
					baseUrl: "https://acme.example.com",
					api: "anthropic-messages",
					apiKey: `!${key.command}`,
					apiKeyMaxAgeSeconds: 2,
					models: [{ id: "acme-model", name: "acme-model" }],
				},
			});
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch: FetchImpl = async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length > 1) return okAnthropicStream();
				key.emit("key-2");
				return rateLimitedResponse({
					type: "error",
					error: { type: "rate_limit_error", message: "Too many requests" },
				});
			};

			const result = await send(model, registry.resolver(model), fetch);

			expect(result.stopReason).not.toBe("error");
			expect(sent).toEqual(["key-1", "key-2"]);
			expect(key.runs()).toBe(2);
		});

		// A21
		test("an OpenAI-compatible transport retry after a 429 carries a key read after the retry wait", async () => {
			clocks = useFakeClocks();
			fastForwardRetryWaits();
			const key = keySource(tempDir);
			const registry = await registryWith({ acme: completionsProvider(key.command, { apiKeyMaxAgeSeconds: 2 }) });
			const model = requireModel(registry, "acme");
			const sent: string[] = [];
			const fetch: FetchImpl = async (input, init) => {
				sent.push(sentCredential(input, init));
				if (sent.length > 1) return okChatCompletionStream();
				key.emit("key-2");
				return rateLimitedResponse({ error: { message: "Too many requests", type: "rate_limit_error" } });
			};

			const result = await send(model, registry.resolver(model), fetch);

			expect(result.stopReason).not.toBe("error");
			expect(sent).toEqual(["key-1", "key-2"]);
			expect(key.runs()).toBe(2);
		});
	});
});
