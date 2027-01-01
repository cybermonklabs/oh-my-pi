import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

// A model the built-in Anthropic manager lists but the bundled catalog lacks, as a
// model released after the build is. Each test starts on an empty model cache: the
// first start of a new build, whose cache policy finds no row of an earlier build.
const DISCOVERED_ID = "claude-discovered-only";
const DISCOVERED = `anthropic/${DISCOVERED_ID}`;
const DEFAULT = "anthropic/claude-sonnet-4-5";
const MESSAGES = "https://api.anthropic.com/v1/messages";
const MODEL_LIST = "https://api.anthropic.com/v1/models";
const OPENAI = "https://api.openai.com/";
const GATEWAY = "https://gateway.example.test";
const GATEWAY_LIST = `${GATEWAY}/v1/pi/models`;
const GATEWAY_ID = "gpt-discovered-only";

/** One text answer as a Messages API event stream. */
function answer(id: string): Response {
	const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const message = { id, type: "message", role: "assistant", content: [], model: DISCOVERED_ID, usage };
	const events: Record<string, unknown>[] = [
		{ type: "message_start", message: { ...message, stop_reason: null, stop_sequence: null } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const ENV = {
	// A provider proxy moves first-party Messages requests onto `globalThis.fetch`, where the test answers them.
	PI_PROXY_ANTHROPIC: "http://proxy.example.test:8080",
};

interface SetupOptions {
	/** The first Anthropic model-list request waits for this. */
	firstList?: Promise<void>;
	/** Runs when the first Anthropic model-list request arrives. */
	onFirstList?: () => void;
	/** Answers a request before the Anthropic routes; `undefined` passes it on. */
	route?: (url: string) => Promise<Response> | Response | undefined;
	/** models.yml `providers`. */
	providers?: Record<string, unknown>;
}

interface Setup {
	tempDir: TempDir;
	fetch: FetchImpl;
	/** Every request's URL. */
	requests: string[];
	/** Each Anthropic model-list request's URL. */
	lists: string[];
	/** Each Messages request body. */
	turns: Array<{ model?: string }>;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	modelsPath: string;
}

describe("session model restore from a built-in provider's discovery", () => {
	const previous = Object.fromEntries(Object.keys(ENV).map(key => [key, Bun.env[key]]));
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeEach(() => {
		Object.assign(Bun.env, ENV);
		__resetProxyCache();
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		__resetProxyCache();
	});

	/** A registry signed in to Anthropic whose model list serves {@link DISCOVERED_ID}. */
	async function anthropicSetup(options: SetupOptions = {}): Promise<Setup> {
		const tempDir = TempDir.createSync("pi-session-model-builtin-discovery-");
		const requests: string[] = [];
		const lists: string[] = [];
		const turns: Array<{ model?: string }> = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			requests.push(url);
			const routed = options.route?.(url);
			if (routed) return routed;
			if (url.startsWith(MESSAGES)) {
				turns.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return answer(`msg_${turns.length}`);
			}
			if (url.startsWith(MODEL_LIST)) {
				lists.push(url);
				if (lists.length === 1) {
					options.onFirstList?.();
					await options.firstList;
				}
				return Response.json({
					data: [{ type: "model", id: DISCOVERED_ID, display_name: "Claude Discovered Only" }],
					has_more: false,
				});
			}
			return new Response("", { status: 404 });
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetchImpl));
		const modelsPath = tempDir.join("models.yml");
		if (options.providers) await Bun.write(modelsPath, JSON.stringify({ providers: options.providers }));
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		const modelRegistry = new ModelRegistry(authStorage, modelsPath, { fetch: fetchImpl });
		cleanups.push(() => {
			authStorage.close();
			tempDir.removeSync();
		});
		expect(modelRegistry.find("anthropic", DISCOVERED_ID)).toBeUndefined();
		return { tempDir, fetch: fetchImpl, requests, lists, turns, authStorage, modelRegistry, modelsPath };
	}

	async function start(
		setup: Setup,
		sessionManager: SessionManager,
		overrides: { hasUI?: boolean; modelRegistry?: ModelRegistry } = {},
	) {
		const result = await createAgentSession({
			...bareSessionOptions(),
			cwd: setup.tempDir.path(),
			agentDir: setup.tempDir.path(),
			sessionManager,
			authStorage: setup.authStorage,
			modelRegistry: overrides.modelRegistry ?? setup.modelRegistry,
			settings: Settings.isolated({ modelRoles: { default: DEFAULT } }),
			hasUI: overrides.hasUI ?? true,
			extensions: [],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		cleanups.push(() => result.session.dispose());
		return result;
	}

	/** A transcript saved on `model`, optionally at a thinking level. */
	function savedOn(setup: Setup, model: string, thinkingLevel?: string): SessionManager {
		const sessionManager = SessionManager.inMemory(setup.tempDir.path());
		sessionManager.appendModelChange(model);
		if (thinkingLevel) sessionManager.appendThinkingLevelChange(thinkingLevel, thinkingLevel);
		return sessionManager;
	}

	/** A session file whose model changes are `[model, role]` pairs, then one user turn. */
	async function writeSession(setup: Setup, changes: Array<[model: string, role: string]>): Promise<string> {
		const file = path.join(setup.tempDir.path(), `saved-${changes.length}.jsonl`);
		const timestamp = "2026-12-30T00:00:00.000Z";
		const entries: object[] = [
			{ type: "session", version: 3, id: "saved-session", timestamp, cwd: setup.tempDir.path() },
		];
		let parentId: string | null = null;
		const append = (entry: Record<string, unknown>) => {
			const id = `entry-${entries.length}`;
			entries.push({ ...entry, id, parentId, timestamp });
			parentId = id;
		};
		for (const [model, role] of changes) append({ type: "model_change", model, role });
		append({
			type: "message",
			message: { role: "user", content: "Remember ZEBRA-42.", timestamp: Date.parse(timestamp) },
		});
		await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		return file;
	}

	/** Starts a session on the settings default, to switch from. */
	async function liveSession(setup: Setup): Promise<AgentSession> {
		const sessionsDir = setup.tempDir.join("sessions");
		const { session } = await start(setup, SessionManager.create(setup.tempDir.path(), sessionsDir));
		expect(modelKey(session)).toBe(DEFAULT);
		return session;
	}

	/**
	 * Releases `gate` on the event-loop turn after `refreshDiscoverableProviders` starts: the
	 * scoped pass has by then either joined the fetch in flight or sent its own request, which
	 * the test counts. The join point raises no event of its own to wait for.
	 */
	function releaseAfterScopedRefresh(setup: Setup, gate: PromiseWithResolvers<void>): void {
		const refresh = setup.modelRegistry.refreshDiscoverableProviders.bind(setup.modelRegistry);
		vi.spyOn(setup.modelRegistry, "refreshDiscoverableProviders").mockImplementation((providers, strategy) => {
			const pass = refresh(providers, strategy);
			setImmediate(() => gate.resolve());
			return pass;
		});
	}

	const modelKey = (session: AgentSession) => session.model && `${session.model.provider}/${session.model.id}`;

	test("resume restores the saved model with one model-list request, and the UI's refresh adds none", async () => {
		const setup = await anthropicSetup();
		const { session, modelFallbackMessage } = await start(setup, savedOn(setup, DISCOVERED));
		expect({ model: modelKey(session), modelFallbackMessage, lists: setup.lists.length }).toEqual({
			model: DISCOVERED,
			modelFallbackMessage: undefined,
			lists: 1,
		});
		// The UI starts the background refresh after its first frame; the restore's fresh row serves it.
		setup.modelRegistry.refreshInBackground();
		await setup.modelRegistry.awaitBackgroundRefresh();
		expect(setup.lists).toHaveLength(1);
	});

	test("resume shares a running background refresh's list request and does not wait for other providers", async () => {
		const firstList = Promise.withResolvers<void>();
		// Another signed-in provider whose list stays unanswered for the whole restore.
		const openaiHold = Promise.withResolvers<void>();
		const setup = await anthropicSetup({
			firstList: firstList.promise,
			route: url =>
				url.startsWith(OPENAI) ? openaiHold.promise.then(() => new Response("", { status: 404 })) : undefined,
		});
		setup.authStorage.keys.setRuntime("openai", "sk-openai-test");
		releaseAfterScopedRefresh(setup, firstList);
		setup.modelRegistry.refreshInBackground();
		try {
			const { session, modelFallbackMessage } = await start(setup, savedOn(setup, DISCOVERED));
			expect({ model: modelKey(session), modelFallbackMessage, lists: setup.lists.length }).toEqual({
				model: DISCOVERED,
				modelFallbackMessage: undefined,
				lists: 1,
			});
		} finally {
			firstList.resolve();
			openaiHold.resolve();
			await setup.modelRegistry.awaitBackgroundRefresh();
		}
		expect(setup.lists).toHaveLength(1);
	});

	test("after a restart onto a new build, a resumed turn sends one model request, to the restored model", async () => {
		const setup = await anthropicSetup();
		// Before the restart the model was listed and in use, so its thinking controls were learned.
		await setup.modelRegistry.refreshDiscoverableProviders(["anthropic"], "online");
		const before = await start(setup, savedOn(setup, DISCOVERED, "high"));
		expect(modelKey(before.session)).toBe(DISCOVERED);
		await before.session.prompt("question 1");
		// The new build's cache policy finds no cached list of the old one.
		const db = new Database(setup.modelRegistry.modelsDbPath ?? setup.tempDir.join("models.db"));
		db.run("DELETE FROM model_cache");
		db.close();
		const modelRegistry = new ModelRegistry(setup.authStorage, setup.modelsPath, { fetch: setup.fetch });
		expect(modelRegistry.find("anthropic", DISCOVERED_ID)).toBeUndefined();
		const turnsBefore = setup.turns.length;
		const after = await start(setup, savedOn(setup, DISCOVERED, "high"), { modelRegistry });
		await after.session.prompt("question 2");
		expect({ requests: setup.turns.length - turnsBefore, model: setup.turns.at(-1)?.model }).toEqual({
			requests: 1,
			model: DISCOVERED_ID,
		});
	});

	test("switching to a session saved on the model restores it with one model-list request", async () => {
		const setup = await anthropicSetup();
		const session = await liveSession(setup);
		const target = await writeSession(setup, [[DISCOVERED, "default"]]);
		await expect(session.switchSession(target)).resolves.toBe(true);
		expect({ model: modelKey(session), lists: setup.lists.length }).toEqual({ model: DISCOVERED, lists: 1 });
	});

	test("switching restores the last active role's model when the saved default is available", async () => {
		const setup = await anthropicSetup();
		const session = await liveSession(setup);
		const target = await writeSession(setup, [
			[DEFAULT, "default"],
			[DISCOVERED, "plan"],
		]);
		await expect(session.switchSession(target)).resolves.toBe(true);
		expect({ model: modelKey(session), lists: setup.lists.length }).toEqual({ model: DISCOVERED, lists: 1 });
	});

	test("a background refresh that starts during a switch's list request shares it", async () => {
		const firstList = Promise.withResolvers<void>();
		const setup: Setup = await anthropicSetup({
			firstList: firstList.promise,
			// The background refresh starts while the switch's list request is held; the list is
			// released on the next event-loop turn, once that refresh has joined it or sent its own.
			onFirstList: () => {
				setup.modelRegistry.refreshInBackground();
				setImmediate(() => firstList.resolve());
			},
		});
		const session = await liveSession(setup);
		const target = await writeSession(setup, [[DISCOVERED, "default"]]);
		await expect(session.switchSession(target)).resolves.toBe(true);
		await setup.modelRegistry.awaitBackgroundRefresh();
		expect({ model: modelKey(session), lists: setup.lists.length }).toEqual({ model: DISCOVERED, lists: 1 });
	});

	test("resume restores a discovered model of a pi-native gateway provider with one gateway list request", async () => {
		const setup = await anthropicSetup({
			providers: { azure: { baseUrl: GATEWAY, transport: "pi-native" } },
			route: url =>
				url === GATEWAY_LIST
					? Response.json({
							models: [
								{
									provider: "azure",
									id: GATEWAY_ID,
									name: "GPT Discovered Only",
									api: "azure-openai-responses",
									input: ["text"],
									reasoning: false,
									contextWindow: 128_000,
									maxTokens: 16_000,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								},
							],
						})
					: undefined,
		});
		setup.authStorage.keys.setRuntime("azure", "gateway-test-key");
		expect(setup.modelRegistry.find("azure", GATEWAY_ID)).toBeUndefined();
		const { session, modelFallbackMessage } = await start(setup, savedOn(setup, `azure/${GATEWAY_ID}`));
		expect({
			model: modelKey(session),
			modelFallbackMessage,
			gatewayLists: setup.requests.filter(url => url === GATEWAY_LIST).length,
		}).toEqual({ model: `azure/${GATEWAY_ID}`, modelFallbackMessage: undefined, gatewayLists: 1 });
	});

	test("a headless resume of a saved model whose provider has no credential sends no request", async () => {
		const setup = await anthropicSetup();
		await expect(start(setup, savedOn(setup, "openai/gpt-5"), { hasUI: false })).rejects.toThrow(
			"Could not restore model openai/gpt-5",
		);
		expect(setup.requests).toEqual([]);
	});
});
