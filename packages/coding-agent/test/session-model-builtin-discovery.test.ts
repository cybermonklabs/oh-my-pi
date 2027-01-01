import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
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
// A models.yml discovery provider, as a local server is.
const LOCAL = "http://localp.test";
const LOCAL_LIST = `${LOCAL}/v1/models`;
const LOCAL_ID = "local-m1";
const LOCAL_MODEL = `localp/${LOCAL_ID}`;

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
	/** Each Anthropic model-list answer comes this long after its request, on the test's clock. */
	listDelayMs?: number;
	/** The Anthropic model list answers with this error status. */
	listStatus?: 401 | 500;
	/** No request gets an answer, as on a network that drops packets: each ends only when aborted. */
	silent?: boolean;
}

interface Setup {
	tempDir: TempDir;
	fetch: FetchImpl;
	/** Every request's URL. */
	requests: string[];
	/** Each Anthropic model-list request's URL. */
	lists: string[];
	/** The key each Anthropic model-list request carried. */
	listKeys: Array<string | null>;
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
		vi.useRealTimers();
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
		const listKeys: Array<string | null> = [];
		const turns: Array<{ model?: string }> = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			requests.push(url);
			if (options.silent) {
				if (url.startsWith(MODEL_LIST)) lists.push(url);
				const signal = init?.signal ?? undefined;
				const { promise, reject } = Promise.withResolvers<Response>();
				if (signal?.aborted) reject(signal.reason);
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				return promise;
			}
			const routed = options.route?.(url);
			if (routed) return routed;
			if (url.startsWith(MESSAGES)) {
				turns.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return answer(`msg_${turns.length}`);
			}
			if (url.startsWith(MODEL_LIST)) {
				lists.push(url);
				const headers = new Headers(input instanceof Request ? input.headers : undefined);
				for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
				listKeys.push(headers.get("x-api-key") ?? headers.get("authorization"));
				if (lists.length === 1) {
					options.onFirstList?.();
					await options.firstList;
				}
				if (options.listDelayMs) await new Promise(resolve => setTimeout(resolve, options.listDelayMs));
				if (options.listStatus) {
					const type = options.listStatus === 401 ? "authentication_error" : "api_error";
					return Response.json({ type: "error", error: { type, message: type } }, { status: options.listStatus });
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
		return { tempDir, fetch: fetchImpl, requests, lists, listKeys, turns, authStorage, modelRegistry, modelsPath };
	}

	async function start(
		setup: Setup,
		sessionManager: SessionManager,
		overrides: {
			hasUI?: boolean;
			modelRegistry?: ModelRegistry;
			settings?: Settings;
			allowSessionModelFallback?: boolean;
		} = {},
	) {
		const result = await createAgentSession({
			...bareSessionOptions(),
			cwd: setup.tempDir.path(),
			agentDir: setup.tempDir.path(),
			sessionManager,
			authStorage: setup.authStorage,
			modelRegistry: overrides.modelRegistry ?? setup.modelRegistry,
			settings: overrides.settings ?? Settings.isolated({ modelRoles: { default: DEFAULT } }),
			hasUI: overrides.hasUI ?? true,
			allowSessionModelFallback: overrides.allowSessionModelFallback,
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

	let sessionFiles = 0;
	/** A session file whose model changes are `[model, role]` pairs, then one user turn. */
	async function writeSession(setup: Setup, changes: Array<[model: string, role: string]>): Promise<string> {
		const file = path.join(setup.tempDir.path(), `saved-${++sessionFiles}.jsonl`);
		const timestamp = "2026-12-30T00:00:00.000Z";
		const entries: object[] = [
			{ type: "session", version: 3, id: `saved-session-${sessionFiles}`, timestamp, cwd: setup.tempDir.path() },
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
	async function liveSession(
		setup: Setup,
		overrides: { allowSessionModelFallback?: boolean } = {},
	): Promise<AgentSession> {
		const sessionsDir = setup.tempDir.join("sessions");
		const { session } = await start(setup, SessionManager.create(setup.tempDir.path(), sessionsDir), overrides);
		expect(modelKey(session)).toBe(DEFAULT);
		return session;
	}

	/** Opens a session file saved on `model` in the sessions directory, to resume and switch from. */
	async function fileSavedOn(setup: Setup, model: string): Promise<SessionManager> {
		return SessionManager.open(await writeSession(setup, [[model, "default"]]), setup.tempDir.join("sessions"));
	}

	/** Every discovery pass the registry starts, settled or not, to await before the test ends. */
	function trackPasses(setup: Setup): Array<Promise<unknown>> {
		const passes: Array<Promise<unknown>> = [];
		const refresh = setup.modelRegistry.refreshDiscoverableProviders.bind(setup.modelRegistry);
		vi.spyOn(setup.modelRegistry, "refreshDiscoverableProviders").mockImplementation((providers, strategy) => {
			const pass = refresh(providers, strategy);
			passes.push(pass.catch(() => {}));
			return pass;
		});
		return passes;
	}

	/**
	 * Runs `action` with the fake clock moving 10 ms per real millisecond until the action
	 * settles. Resolves its outcome and the fake time it took, in whole seconds.
	 */
	async function onFakeClock<T>(action: () => Promise<T>): Promise<{ seconds: number; value?: T; error?: unknown }> {
		const startedAt = Date.now();
		let outcome: { value?: T; error?: unknown } | undefined;
		action().then(
			value => {
				outcome = { value };
			},
			error => {
				outcome = { error };
			},
		);
		for (;;) {
			await scheduler.wait(1);
			if (outcome) return { seconds: Math.round((Date.now() - startedAt) / 1_000), ...outcome };
			if (Date.now() - startedAt > 60_000) throw new Error("the action did not settle in 60 s of the fake clock");
			vi.advanceTimersByTime(10);
		}
	}

	/** Waits up to two real seconds for `condition`. */
	async function eventually(condition: () => boolean): Promise<void> {
		const deadline = performance.now() + 2_000;
		while (!condition() && performance.now() < deadline) await scheduler.wait(5);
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

	test("a start and switches on a network that never answers wait once, at most 3 s, then again after a minute", async () => {
		const setup = await anthropicSetup({ silent: true });
		const passes = trackPasses(setup);
		const sessionManager = await fileSavedOn(setup, DISCOVERED);
		const targets = {
			saved: await writeSession(setup, [[DISCOVERED, "default"]]),
			again: await writeSession(setup, [[DISCOVERED, "default"]]),
			savedDefaultRestores: await writeSession(setup, [
				[DEFAULT, "default"],
				[DISCOVERED, "plan"],
			]),
		};
		const later = await writeSession(setup, [[DISCOVERED, "default"]]);
		vi.useFakeTimers();
		const started = await onFakeClock(() => start(setup, sessionManager));
		const session = started.value?.session;
		if (!session) throw started.error;
		const outcomes: Record<string, unknown> = {
			start: { seconds: started.seconds, model: modelKey(session), asked: setup.requests.length > 0 },
		};
		for (const [name, file] of Object.entries(targets)) {
			const before = setup.requests.length;
			const switched = await onFakeClock(() => session.switchSession(file));
			const requests = setup.requests.length - before;
			outcomes[name] = { seconds: switched.seconds, value: switched.value, model: modelKey(session), requests };
		}
		// The start's pass ends at the registry's own limit; a minute after the first wait, a restore asks again.
		await onFakeClock(() => Promise.all(passes));
		vi.advanceTimersByTime(60_000);
		const before = setup.requests.length;
		const retried = await onFakeClock(() => session.switchSession(later));
		const asked = setup.requests.length > before;
		outcomes.later = { seconds: retried.seconds, value: retried.value, model: modelKey(session), asked };
		await onFakeClock(() => Promise.all(passes));
		expect(outcomes).toEqual({
			start: { seconds: 3, model: DEFAULT, asked: true },
			saved: { seconds: 0, value: true, model: DEFAULT, requests: 0 },
			again: { seconds: 0, value: true, model: DEFAULT, requests: 0 },
			savedDefaultRestores: { seconds: 0, value: true, model: DEFAULT, requests: 0 },
			later: { seconds: 3, value: true, model: DEFAULT, asked: true },
		});
	}, 60_000);

	test("a switch that may not fall back joins the list an earlier switch stopped waiting for, and restores the model", async () => {
		// If this regresses, a switch to a session that may not fall back refuses at once within a minute of a switch that
		// fell back after 3 s, while the list it needs is still on its way.
		let localLists = 0;
		const setup = await anthropicSetup({
			providers: {
				localp: {
					baseUrl: LOCAL,
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			},
			route: url => {
				if (!url.startsWith(LOCAL_LIST)) return undefined;
				localLists++;
				const list = Response.json({ data: [{ id: LOCAL_ID, context_length: 65_536 }] });
				return new Promise(resolve => setTimeout(resolve, 6_000, list));
			},
		});
		const passes = trackPasses(setup);
		const session = await liveSession(setup, { allowSessionModelFallback: false });
		// Its saved default is available, so the switch to it falls back.
		const fallsBack = await writeSession(setup, [
			[DEFAULT, "default"],
			[LOCAL_MODEL, "plan"],
		]);
		const refuses = await writeSession(setup, [[LOCAL_MODEL, "default"]]);
		vi.useFakeTimers();
		const outcome = async (file: string) => {
			const switched = await onFakeClock(() => session.switchSession(file));
			const error = switched.error instanceof Error ? switched.error.message : switched.error;
			return { seconds: switched.seconds, value: switched.value, error, model: modelKey(session) };
		};
		const first = await outcome(fallsBack);
		const second = await outcome(refuses);
		await onFakeClock(() => Promise.all(passes));
		expect({ first, second, localLists }).toEqual({
			first: { seconds: 3, value: true, error: undefined, model: DEFAULT },
			second: { seconds: 3, value: true, error: undefined, model: LOCAL_MODEL },
			localLists: 1,
		});
	}, 30_000);

	test("a list that answers after 2 s restores the saved model", async () => {
		const setup = await anthropicSetup({ listDelayMs: 2_000 });
		const passes = trackPasses(setup);
		const sessionManager = await fileSavedOn(setup, DISCOVERED);
		vi.useFakeTimers();
		const started = await onFakeClock(() => start(setup, sessionManager));
		await onFakeClock(() => Promise.all(passes));
		const session = started.value?.session;
		if (!session) throw started.error;
		expect({ seconds: started.seconds, model: modelKey(session), lists: setup.lists.length }).toEqual({
			seconds: 2,
			model: DISCOVERED,
			lists: 1,
		});
	}, 30_000);

	test("a list that answers after 5 s leaves a session that went on alone, and the next switch has the model", async () => {
		const setup = await anthropicSetup({ listDelayMs: 5_000 });
		const passes = trackPasses(setup);
		const sessionManager = await fileSavedOn(setup, DISCOVERED);
		const target = await writeSession(setup, [[DISCOVERED, "default"]]);
		vi.useFakeTimers();
		const started = await onFakeClock(() => start(setup, sessionManager));
		const session = started.value?.session;
		if (!session) throw started.error;
		const atStart = { seconds: started.seconds, model: modelKey(session) };
		await onFakeClock(() => Promise.all(passes));
		const listed = setup.modelRegistry.find("anthropic", DISCOVERED_ID) !== undefined;
		const afterList = modelKey(session);
		const switched = await onFakeClock(() => session.switchSession(target));
		expect({
			atStart,
			listed,
			afterList,
			switched: { seconds: switched.seconds, value: switched.value, model: modelKey(session) },
			lists: setup.lists.length,
		}).toEqual({
			atStart: { seconds: 3, model: DEFAULT },
			listed: true,
			afterList: DEFAULT,
			switched: { seconds: 0, value: true, model: DISCOVERED },
			lists: 1,
		});
	}, 30_000);

	test.each([401, 500] as const)(
		"a list that fails with %d falls back at once, and a switch asks no more",
		async status => {
			const setup = await anthropicSetup({ listStatus: status });
			const passes = trackPasses(setup);
			const sessionManager = await fileSavedOn(setup, DISCOVERED);
			const target = await writeSession(setup, [[DISCOVERED, "default"]]);
			vi.useFakeTimers();
			const started = await onFakeClock(() => start(setup, sessionManager));
			const session = started.value?.session;
			if (!session) throw started.error;
			const atStart = { seconds: started.seconds, model: modelKey(session), lists: setup.lists.length };
			const switched = await onFakeClock(() => session.switchSession(target));
			await onFakeClock(() => Promise.all(passes));
			expect({
				atStart,
				switched: { seconds: switched.seconds, value: switched.value, model: modelKey(session) },
				lists: setup.lists.length,
			}).toEqual({
				atStart: { seconds: 0, model: DEFAULT, lists: 1 },
				switched: { seconds: 0, value: true, model: DEFAULT },
				lists: 1,
			});
		},
		30_000,
	);

	test("a refresh after the key changed sends its own list request with the new key", async () => {
		const firstList = Promise.withResolvers<void>();
		const setup = await anthropicSetup({ firstList: firstList.promise });
		const first = setup.modelRegistry.refreshDiscoverableProviders(["anthropic"], "online");
		await eventually(() => setup.lists.length === 1);
		setup.authStorage.keys.setRuntime("anthropic", "sk-ant-changed");
		const second = setup.modelRegistry.refreshDiscoverableProviders(["anthropic"], "online");
		await eventually(() => setup.lists.length === 2);
		firstList.resolve();
		await Promise.all([first, second]);
		expect(setup.listKeys).toEqual(["sk-ant-test", "sk-ant-changed"]);
	});

	test("F5 during another refresh's list request sends its own", async () => {
		const firstList = Promise.withResolvers<void>();
		const setup = await anthropicSetup({ firstList: firstList.promise });
		const first = setup.modelRegistry.refreshDiscoverableProviders(["anthropic"], "online");
		await eventually(() => setup.lists.length === 1);
		const f5 = setup.modelRegistry.refreshProvider("anthropic", "online", { refreshCommandCredentials: true });
		await eventually(() => setup.lists.length === 2);
		firstList.resolve();
		await Promise.all([first, f5]);
		expect(setup.lists).toHaveLength(2);
	});

	test("a switch whose discovery pass rejects takes the later saved model", async () => {
		const setup = await anthropicSetup();
		const session = await liveSession(setup);
		vi.spyOn(setup.modelRegistry, "refreshDiscoverableProviders").mockRejectedValue(new Error("pass failed"));
		const target = await writeSession(setup, [
			[DEFAULT, "default"],
			[DISCOVERED, "plan"],
		]);
		const switched = await session.switchSession(target).catch((error: unknown) => String(error));
		expect({ switched, model: modelKey(session), file: session.sessionManager.getSessionFile() }).toEqual({
			switched: true,
			model: DEFAULT,
			file: target,
		});
	});

	test("a headless resume of a removed provider's saved model moves it to the built-in provider that lists it", async () => {
		const setup = await anthropicSetup();
		const retired = `retired-vendor/${DISCOVERED_ID}`;
		const settings = Settings.isolated({
			modelRoles: { default: DEFAULT },
			"retry.fallbackChains": { [retired]: [DISCOVERED] },
		});
		const { session } = await start(setup, savedOn(setup, retired), { hasUI: false, settings });
		expect({ model: modelKey(session), lists: setup.lists.length }).toEqual({ model: DISCOVERED, lists: 1 });
	});

	test("a start and a switch on a bundled model send no request", async () => {
		const setup = await anthropicSetup();
		const { session } = await start(setup, await fileSavedOn(setup, DEFAULT));
		const target = await writeSession(setup, [
			[DEFAULT, "default"],
			["anthropic/claude-opus-4-5", "plan"],
		]);
		await expect(session.switchSession(target)).resolves.toBe(true);
		expect({ model: modelKey(session), requests: setup.requests }).toEqual({
			model: "anthropic/claude-opus-4-5",
			requests: [],
		});
	});
});
