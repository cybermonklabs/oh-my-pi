/**
 * The harness of LINUX-2309's `c-member-tests` rows (`test/model-route-rows*.test.ts`): sessions whose
 * every provider request goes through pi-ai's real `streamSimple`, so the process's model-call guards
 * see it, to a mock of the route it names. `calls` records each request a session's agent, advisor or
 * side stream asked for (before the guards); `requests` records each one that reached the provider.
 *
 * The rows run at the member's head and at older commits (their controls), so this file uses only
 * interfaces every one of them has: a row that reads an interface an older commit lacks fails there on
 * its assertion, not on loading.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { reportPromptResult, RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";

export const SOL_ROUTE = "openai/gpt-6.2-sol";
export const OPUS_ROUTE = "anthropic/claude-opus-5-5";
export const HOUR_MS = 60 * 60 * 1000;

export const CYBER_POLICY: MockResponse = {
	stopReason: "error",
	errorMessage:
		"cyber_policy: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.",
};
export const OVERLOADED: MockResponse = {
	stopReason: "error",
	errorMessage: "503 Service Unavailable: the server is overloaded",
};
export const CONTEXT_OVERFLOW: MockResponse = {
	stopReason: "error",
	errorMessage: "400 invalid_request_error: prompt is too long: 1250000 tokens > 1000000 maximum",
};
export const OK: MockResponse = { content: ["ok"] };

/** GPT-6.2 Sol as the machines' models.yml declares it, for a catalog that lacks it. */
const SOL_YML = `  openai:
    baseUrl: https://api.openai.com/v1
    api: openai-responses
    apiKey: openai-test-key
    models:
      - {id: gpt-6.2-sol, name: GPT-6.2 Sol, reasoning: true, input: [text, image], contextWindow: 922000, maxTokens: 128000, cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}}
`;

/** The route of `model`: its `provider/id` with its `@upstream`. */
export function routeOf(model: Model): string {
	return formatModelStringWithRouting(model);
}

export function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

/** A request a session asked for: its route, the context and options it went out with, and when. */
export interface RouteRequest {
	route: string;
	family: Model["identity"]["class"];
	context: Context;
	options: SimpleStreamOptions | undefined;
	at: number;
	/** `agent_start` events the session emitted before it: requests of one run share it. */
	run: number;
	/** Which stream asked: the session's agent, its advisor or its side stream. */
	by: "agent" | "advisor" | "side";
}

export interface RowSessionOptions {
	model: Model;
	chains?: Record<string, string[]>;
	/** The reply of each request that reached the provider, by its route and the route's attempt (1-based). */
	answer: (model: Model, attempt: number, context: Context) => MockResponse;
	settings?: Record<string, unknown>;
	maxRetries?: number;
	sessionManager?: SessionManager;
	/** Writes history into the session manager before the session starts; the agent starts on its context. */
	seed?: (sessionManager: SessionManager) => void;
	tools?: AgentTool[];
	/**
	 * The advisor's replies, when the row runs one (an `advisor` model role): its requests are recorded with
	 * `by: "advisor"`. `true` answers them with `answer`.
	 */
	advisor?: true | RowSessionOptions["answer"];
	/** Model roles beside `default` (an `advisor` role, say), set before the session starts. */
	roles?: Record<string, string>;
	extra?: Partial<ConstructorParameters<typeof AgentSession>[0]>;
	/**
	 * Sees the agent the session is built over before the session exists, so a row can wrap what the session adds to
	 * it (`Agent.addBeforeModelCall`, say) without rewriting the session.
	 */
	beforeSession?: (agent: Agent) => void;
}

export interface RowSession {
	live: AgentSession;
	sessionManager: SessionManager;
	/** Requests that reached the provider, in order. */
	requests: RouteRequest[];
	/** Every request a stream asked for, before the process's model-call guards. */
	calls: string[];
	/** The `stop` of each `agent_end` the session emitted (undefined for a run that sent its requests). */
	stops: Array<RouteStopShape | undefined>;
}

/** A route stop as the member reports it: `{ code, retryable, route, retryAtMs, reason }`. */
export interface RouteStopShape {
	code?: string;
	retryable?: boolean;
	route?: string;
	retryAtMs?: number;
	reason?: string;
}

/** A route stop read off an `unknown`: an object with a string `code`, and each other field of its type. */
function asRouteStop(value: unknown): RouteStopShape | undefined {
	if (!value || typeof value !== "object") return undefined;
	if (!("code" in value) || typeof value.code !== "string") {
		return "stop" in value ? asRouteStop(value.stop) : undefined;
	}
	const field = (name: string): unknown => (name in value ? Reflect.get(value, name) : undefined);
	const text = (name: string) => (typeof field(name) === "string" ? String(field(name)) : undefined);
	const retryable = field("retryable");
	const retryAtMs = field("retryAtMs");
	return {
		code: value.code,
		retryable: typeof retryable === "boolean" ? retryable : undefined,
		route: text("route"),
		retryAtMs: typeof retryAtMs === "number" ? retryAtMs : undefined,
		reason: text("reason"),
	};
}

/**
 * The session's last route stop (`AgentSession.lastRouteStop`, the stop itself or, at an earlier step of
 * the member, wrapped as `{ stop, at }`); undefined where the session has none.
 */
export function lastRouteStopOf(live: AgentSession): RouteStopShape | undefined {
	return "lastRouteStop" in live ? asRouteStop(live.lastRouteStop) : undefined;
}

/** The requested model of `live` (`AgentSession.requestedModel`); undefined where the session has none. */
export function requestedOf(live: AgentSession): Model | undefined {
	return live.requestedModel;
}

export async function turn(live: AgentSession, text: string, options?: { origin: "outside" }): Promise<void> {
	await live.prompt(text, options);
	await live.waitForIdle();
}

/** Settles `promise` into its value or its error, so a row can assert either. */
export async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
	try {
		return { value: await promise };
	} catch (error) {
		return { error };
	}
}

/** The route stop an error carries (`ModelCooldownError.stop`), if any. */
export function stopOfError(error: unknown): RouteStopShape | undefined {
	return error && typeof error === "object" && "stop" in error ? asRouteStop(error.stop) : undefined;
}

/** The route stop an `agent_end` event carries (`stop`), if any. */
export function stopOfEvent(event: object): RouteStopShape | undefined {
	return "stop" in event ? asRouteStop(event.stop) : undefined;
}

export function lastAssistant(live: AgentSession): AssistantMessage | undefined {
	const message = live.messages.findLast(entry => entry.role === "assistant");
	return message?.role === "assistant" ? message : undefined;
}

const FILLER = "the quick brown fox jumps over the lazy dog. ".repeat(20);
export const FACT = "COMPACTED-FACT";
export const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
export const NATIVE_STATE = "opaque-native-state";

export function reply(model: Model, text: string, input: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** `turns` turns of `model`, each user request carrying a numbered fact; returns the last entry's id. */
export function seedTurns(sessionManager: SessionManager, model: Model, turns: number): string {
	let lastId = "";
	for (let i = 0; i < turns; i++) {
		sessionManager.appendMessage({ role: "user", content: `${FACT} ${i}: ${FILLER}`, timestamp: Date.now() });
		lastId = sessionManager.appendMessage(reply(model, `reply ${i}: ${FILLER}`, 1_000 + i * 400));
	}
	return lastId;
}

/** `turns` turns of `gpt` behind an OpenAI remote compaction, then one kept exchange. */
export function seedRemoteCompaction(sessionManager: SessionManager, gpt: Model, turns: number): void {
	const lastId = seedTurns(sessionManager, gpt, turns);
	const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
	sessionManager.appendCompaction(PLACEHOLDER, "Remote compaction", lastId, turns * 400, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: {
				provider: gpt.provider,
				replacementHistory: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
					compactionItem,
				],
				compactionItem,
			},
		},
	});
	sessionManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	sessionManager.appendMessage(reply(gpt, "Post-compaction reply.", 2_000));
}

export const countFacts = (text: string): number => text.match(new RegExp(`${FACT} \\d+`, "g"))?.length ?? 0;
export const requestText = (request: RouteRequest | undefined): string =>
	JSON.stringify(request?.context.messages ?? []);
export const routesOf = (requests: readonly RouteRequest[]): string[] => requests.map(request => request.route);

/**
 * One test file's harness: a model registry over a models.yml that declares what an old catalog lacks
 * (GPT-6.2 Sol, and `extraYml`), keys for `keyed` providers, the mock API registered for the file, and
 * the sessions a test starts, disposed after it. Call at a file's top level.
 */
export function useRouteRows(options: { name: string; extraYml?: string; keyed?: readonly string[] }) {
	const keyed = options.keyed ?? ["openai", "anthropic", "google", "openrouter", "fireworks"];
	const source = `test/${options.name}`;
	const state: {
		tempDir?: TempDir;
		authStorage?: AuthStorage;
		registry?: ModelRegistry;
		sessions: AgentSession[];
		cleanups: Array<() => void | Promise<void>>;
	} = { sessions: [], cleanups: [] };

	beforeAll(() => {
		registerMockApi(source);
		state.tempDir = TempDir.createSync(`@pi-${options.name}-`);
		const providers = `providers:\n${getBundledModel("openai", "gpt-6.2-sol") ? "" : SOL_YML}${options.extraYml ?? ""}`;
		fs.writeFileSync(path.join(state.tempDir.path(), "models.yml"), providers);
		state.authStorage = createInMemoryAuthStorage();
		state.registry = new ModelRegistry(state.authStorage, path.join(state.tempDir.path(), "models.yml"));
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		for (const provider of keyed) state.authStorage!.keys.setRuntime(provider, `${provider}-test-key`);
		state.registry!.clearSuppressedSelectors();
	});

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const live of state.sessions.splice(0)) await live.dispose();
		for (const cleanup of state.cleanups.splice(0).reverse()) await cleanup();
		state.registry!.clearSuppressedSelectors();
	});

	afterAll(() => {
		state.authStorage?.close();
		state.tempDir?.removeSync();
		unregisterCustomApis(source);
	});

	const rows = {
		get registry(): ModelRegistry {
			return state.registry!;
		},
		get authStorage(): AuthStorage {
			return state.authStorage!;
		},
		get dir(): string {
			return state.tempDir!.path();
		},
		/** Runs after the test, before its sessions are disposed. */
		onCleanup(cleanup: () => void | Promise<void>): void {
			state.cleanups.push(cleanup);
		},
		/** Disposes `live` after the test. */
		track(live: AgentSession): AgentSession {
			state.sessions.push(live);
			return live;
		},
		model(provider: string, id: string): Model {
			const model = state.registry!.find(provider, id);
			if (!model)
				throw new Error(
					`Expected ${provider}/${id} in the registry. ${String(state.registry!.getError?.() ?? "")}`,
				);
			return model;
		},
		get sol(): Model {
			return rows.model("openai", "gpt-6.2-sol");
		},
		get opus(): Model {
			return rows.model("anthropic", "claude-opus-5-5");
		},
		/** When `route`'s cooldown ends, or undefined while none runs (and where the registry cannot tell its end). */
		coolingUntil(route: string): number | undefined {
			const registry = state.registry!;
			return "selectorSuppressedUntil" in registry ? registry.selectorSuppressedUntil(route) : undefined;
		},
		isCooling(route: string): boolean {
			return state.registry!.isSelectorSuppressed(route);
		},
		/**
		 * A stream that sends each request through `streamSimple` to a mock of its route and records it.
		 * `answer` gives the reply by route and attempt.
		 */
		recorder(
			answer: RowSessionOptions["answer"],
			by: RouteRequest["by"],
			sink: { requests: RouteRequest[]; calls: string[]; run: () => number; attempts?: Map<string, number> },
		) {
			const attempts = sink.attempts ?? new Map<string, number>();
			const mocks = new Map<string, MockModel>();
			const mockFor = (model: Model): MockModel => {
				const route = routeOf(model);
				let mock = mocks.get(route);
				if (!mock) {
					mock = createMockModel({
						provider: model.provider,
						id: model.id,
						handler: (context, options) => {
							sink.requests.push({
								route,
								family: model.identity.class,
								context,
								options: options as SimpleStreamOptions | undefined,
								at: Date.now(),
								run: sink.run(),
								by,
							});
							const attempt = (attempts.get(route) ?? 0) + 1;
							attempts.set(route, attempt);
							return answer(model, attempt, context);
						},
					});
					// The guard reads the route's `@upstream` from the model's routing.
					if (model.compat !== undefined) Object.defineProperty(mock, "compat", { value: model.compat });
					mocks.set(route, mock);
				}
				return mock;
			};
			return (model: Model, context: Context, streamOptions?: SimpleStreamOptions) => {
				sink.calls.push(routeOf(model));
				return streamSimple(mockFor(model), context, streamOptions);
			};
		},
		/**
		 * The session's run count and the stop of each run's `agent_end`, from its events. What a caller reads
		 * as a turn's outcome is {@link terminalTurn}'s, not an event's message.
		 */
		observe(live: AgentSession): Pick<RowSession, "stops"> & { run: () => number } {
			const stops: RowSession["stops"] = [];
			let run = 0;
			live.subscribe(event => {
				if (event.type === "agent_start") run++;
				if (event.type === "agent_end") stops.push(stopOfEvent(event));
			});
			return { stops, run: () => run };
		},
		/** Records the requests of a session another entry point built (startup, resume): replaces its agent's stream. */
		record(live: AgentSession, answer: RowSessionOptions["answer"] = () => OK): RowSession {
			const requests: RouteRequest[] = [];
			const calls: string[] = [];
			const { stops, run } = rows.observe(live);
			live.agent.streamFn = rows.recorder(answer, "agent", { requests, calls, run });
			// The entry point that built the session does not return its manager. The session's manager is the same
			// object, and the rows' tests call its writers.
			return { live, sessionManager: live.sessionManager as SessionManager, requests, calls, stops };
		},
		/** A session on `options.model` whose fallback chains are `options.chains`. */
		session(options: RowSessionOptions): RowSession {
			const requests: RouteRequest[] = [];
			const calls: string[] = [];
			// The session's events are observed once it exists; a request comes only after.
			let run = (): number => 0;
			const sink = { requests, calls, run: () => run(), attempts: new Map<string, number>() };
			const sessionManager = options.sessionManager ?? SessionManager.inMemory();
			options.seed?.(sessionManager);
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: {
					model: options.model,
					systemPrompt: ["Test"],
					tools: options.tools ?? [],
					messages: sessionManager.buildSessionContext().messages,
				},
				convertToLlm,
				streamFn: rows.recorder(options.answer, "agent", sink),
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": options.maxRetries ?? 3,
				"retry.modelFallback": true,
				"retry.fallbackChains": options.chains ?? {},
				...options.settings,
			});
			settings.setModelRole("default", routeOf(options.model));
			for (const [role, selector] of Object.entries(options.roles ?? {})) settings.setModelRole(role, selector);
			options.beforeSession?.(agent);
			const live = new AgentSession({
				agent,
				sessionManager,
				settings,
				modelRegistry: state.registry!,
				sideStreamFn: rows.recorder(options.answer, "side", sink),
				...(options.advisor
					? {
							advisorTools: [],
							advisorStreamFn: rows.recorder(
								options.advisor === true ? options.answer : options.advisor,
								"advisor",
								{ requests, calls, run: () => run() },
							),
						}
					: {}),
				...options.extra,
			});
			const observed = rows.observe(live);
			run = observed.run;
			rows.track(live);
			return { live, sessionManager, requests, calls, stops: observed.stops };
		},
		/**
		 * A session as startup builds it (`createAgentSession`, with no discovery), over this file's registry and
		 * keys; its requests are recorded ({@link record}). `overrides` and `settings` name what the row starts with.
		 */
		async start(
			overrides: Record<string, unknown>,
			settings: Record<string, unknown> = {},
			answer: RowSessionOptions["answer"] = () => OK,
		): Promise<RowSession> {
			// Keys a base's options type may lack are passed as the startup reads them.
			const startOptions = {
				cwd: state.tempDir!.path(),
				agentDir: state.tempDir!.path(),
				authStorage: state.authStorage!,
				modelRegistry: state.registry!,
				settings: Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 1, ...settings }),
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
				hasUI: false,
				...overrides,
			} as CreateAgentSessionOptions;
			rows.onCleanup(() => {
				resetSettingsForTest();
				AgentStorage.close();
			});
			const created = await createAgentSession(startOptions);
			rows.track(created.session);
			return rows.record(created.session, answer);
		},
	};
	return rows;
}

/** A file-backed session manager under `dir`, and the reopening of its file (a new process's resume). */
export async function reopen(sessionManager: SessionManager): Promise<SessionManager> {
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	return SessionManager.open(file);
}

/** The route stop a row expects: retryable `model_cooldown`, naming `route` and its deadline. */
export function expectCooldownStop(stop: RouteStopShape | undefined, route: string, untilMs: number): void {
	expect(stop?.code).toBe("model_cooldown");
	expect(stop?.retryable).toBe(true);
	expect(stop?.route).toBe(route);
	expect(stop?.retryAtMs).toBe(untilMs);
}

/** A prompt sent as RPC mode sends one (`RpcPromptResults`, `reportPromptResult`), and its `prompt_result`. */
export async function rpcPrompt(live: AgentSession, text: string): Promise<RpcPromptResultFrame> {
	const reported = Promise.withResolvers<RpcPromptResultFrame>();
	const results = new RpcPromptResults(live, frame => reported.resolve(frame));
	const unsubscribe = live.subscribe(event => results.observe(event));
	try {
		const ticket = results.begin("route-rows");
		reportPromptResult({ ticket, prompt: live.prompt(text), results, onError: () => {} });
		return await withTimeout(reported.promise, 10_000, "No prompt_result");
	} finally {
		unsubscribe();
	}
}

/**
 * A turn's terminal result as its callers read it: the `prompt_result` an RPC client gets ({@link rpcPrompt}),
 * and what `getLastAssistantMessage()` returns once the session is idle, the reply print mode prints and the
 * task executor reports. A row asserts these, not the replies the turn's events carried.
 */
export interface TerminalResult {
	prompt: RpcPromptResultFrame;
	reply: AssistantMessage | undefined;
}

/** Sends `text` as RPC mode does and records its {@link TerminalResult} once the session is idle. */
export async function terminalTurn(live: AgentSession, text: string): Promise<TerminalResult> {
	const prompt = await rpcPrompt(live, text);
	await live.waitForIdle();
	return { prompt, reply: live.getLastAssistantMessage() };
}

/** True once `text` is in a message of the stored branch. */
export function storedOnBranch(live: AgentSession, text: string): boolean {
	return JSON.stringify(live.sessionManager.buildSessionContext().messages).includes(text);
}

/** A prompt, then the advisor batch it starts: resolves once the advisor answered or reported its failure. */
export async function advisorBatch(live: AgentSession, text: string): Promise<void> {
	const settled = Promise.withResolvers<void>();
	const unsubscribe = live.subscribe(event => {
		if (event.type === "advisor_yielded" || (event.type === "notice" && event.source === "advisor")) {
			settled.resolve();
		}
	});
	try {
		await turn(live, text);
		await withTimeout(settled.promise, 15_000, `The advisor batch of "${text}" neither ended nor was answered`);
	} finally {
		unsubscribe();
	}
}

/**
 * Moves the clock to `at` (epoch ms): the system time (`setSystemTime`, which code that keeps its own
 * reference to `Date.now` reads) and `Date.now`, which goes on ticking.
 */
export function clockAt(at: number): void {
	setSystemTime(new Date(at));
	const base = performance.now();
	vi.spyOn(Date, "now").mockImplementation(() => at + Math.floor(performance.now() - base));
}

/** A task subagent's run (`runSubprocess`, as the task tool starts one): what it sent and where it saved its model. */
export interface TaskRun {
	exitCode: number;
	error: string | undefined;
	/** The mock model ids that received a request, in order. */
	requests: string[];
	/** The model the child's transcript saves as its default (`provider/id`), where a transcript was written. */
	savedDefault: string | undefined;
	/** Whether the run reports the model that served it as other than the one it asked for. */
	servedOnAnother: boolean | undefined;
}

/**
 * Runs a task subagent on `modelOverride` (a list names its candidates), over mock models `ids` (provider
 * `mock`, every one keyed); a model whose id is in `unusableKeys` has a configured key that resolves to
 * none. Every request is answered: by `answer` (the model's id and its attempt, 1-based), else `done by <id>`.
 * `prepare` runs on the child's model registry before the child starts (a row seeds a cooldown there).
 */
export async function runTaskSubagent(options: {
	modelOverride: string | string[];
	ids: readonly string[];
	unusableKeys?: readonly string[];
	/** Settings beside the harness's own. */
	settings?: Record<string, unknown>;
	answer?: (id: string, attempt: number) => MockResponse;
	prepare?: (registry: ModelRegistry) => void;
}): Promise<TaskRun> {
	const envKeys = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
	const setEnv = (key: string, value: string | undefined): void => {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
		} else {
			process.env[key] = value;
			Bun.env[key] = value;
		}
	};
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-model-route-rows-task-"));
	const home = path.join(root, "home");
	const cwd = path.join(home, "work");
	await fsp.mkdir(cwd, { recursive: true });
	setEnv("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "mock-test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const requests: string[] = [];
	const mocks = options.ids.map(id =>
		createMockModel({
			id,
			handler: () => {
				requests.push(id);
				const attempt = requests.filter(requested => requested === id).length;
				return options.answer?.(id, attempt) ?? { content: [`done by ${id}`] };
			},
		}),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);
	const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getApiKey").mockImplementation((model, sessionId, keyOptions) =>
		options.unusableKeys?.includes(model.id) ? Promise.resolve(undefined) : getApiKey(model, sessionId, keyOptions),
	);
	options.prepare?.(modelRegistry);
	const sessionFile = path.join(root, "child.jsonl");
	try {
		const result = await runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "Review the change and report.",
			index: 0,
			id: "Reviewer",
			modelOverride: options.modelOverride,
			parentAgentId: MAIN_AGENT_ID,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"task.agentIdleTtlMs": 0,
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				...options.settings,
			}),
			sessionFile,
			structured: false,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		// The child's transcript: the file asked for, or one it wrote under the run's home.
		const transcripts = [
			sessionFile,
			...fs
				.readdirSync(root, { recursive: true, encoding: "utf8" })
				.filter(file => file.endsWith(".jsonl"))
				.map(file => path.join(root, file)),
		].filter(file => fs.existsSync(file));
		let savedDefault: string | undefined;
		for (const file of transcripts) {
			savedDefault ??= (await SessionManager.open(file)).buildSessionContext().models.default;
		}
		return {
			exitCode: result.exitCode,
			error: result.error,
			requests,
			savedDefault,
			servedOnAnother: result.resolvedModelIsFallback,
		};
	} finally {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		for (const key of envKeys) setEnv(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		authStorage.close();
		await removeWithRetries(root);
	}
}
