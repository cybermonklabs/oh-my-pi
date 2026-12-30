/**
 * The harness for model-route integration tests (`test/model-route-*.test.ts`): sessions whose
 * every provider request goes through pi-ai's real `streamSimple`, so the process's model-call guards
 * see it, to a mock of the route it names. `calls` records each request a session's agent or side
 * stream asked for (before the guards); `requests` records each one that reached the provider.
 */
import { afterAll, afterEach, beforeAll, beforeEach, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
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
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
export const GPT_ROUTE = "openai/gpt-6.2-test";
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
/** GPT-6.2 Test, an OpenAI Responses model this file's models.yml declares. */
const GPT_YML = `  openai:
    baseUrl: https://api.openai.com/v1
    api: openai-responses
    apiKey: openai-test-key
    models:
      - {id: gpt-6.2-test, name: GPT-6.2 Test, reasoning: true, input: [text, image], contextWindow: 922000, maxTokens: 128000, cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}}
`;

/** The route of `model`: its `provider/id` with its `@upstream`. */
export function routeOf(model: Model): string {
	return formatModelStringWithRouting(model);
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
	extra?: Partial<ConstructorParameters<typeof AgentSession>[0]>;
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

/** The route stop an `agent_end` event carries (`stop`), if any. */
export function stopOfEvent(event: object): RouteStopShape | undefined {
	return "stop" in event ? asRouteStop(event.stop) : undefined;
}

const FILLER = "the quick brown fox jumps over the lazy dog. ".repeat(20);
const FACT = "COMPACTED-FACT";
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

export const routesOf = (requests: readonly RouteRequest[]): string[] => requests.map(request => request.route);

/**
 * One test file's harness: a model registry over a models.yml that declares what an old catalog lacks
 * (GPT-6.2 Test, and `extraYml`), keys for `keyed` providers, the mock API registered for the file, and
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
		const providers = `providers:\n${getBundledModel("openai", "gpt-6.2-test") ? "" : GPT_YML}${options.extraYml ?? ""}`;
		fs.writeFileSync(path.resolve(state.tempDir.path(), "models.yml"), providers);
		state.authStorage = createInMemoryAuthStorage();
		state.registry = new ModelRegistry(state.authStorage, path.resolve(state.tempDir.path(), "models.yml"));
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
		get gpt(): Model {
			return rows.model("openai", "gpt-6.2-test");
		},
		get opus(): Model {
			return rows.model("anthropic", "claude-opus-5-5");
		},
		/** When `route`'s cooldown ends, or undefined while none runs. */
		coolingUntil(route: string): number | undefined {
			return state.registry!.selectorSuppression(route)?.untilMs;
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
			const live = new AgentSession({
				agent,
				sessionManager,
				settings,
				modelRegistry: state.registry!,
				sideStreamFn: rows.recorder(options.answer, "side", sink),
				// The session runs the tools its registry holds, whatever the agent's initial state lists.
				toolRegistry: new Map((options.tools ?? []).map(tool => [tool.name, tool])),
				...options.extra,
			});
			const observed = rows.observe(live);
			run = observed.run;
			rows.track(live);
			return { live, sessionManager, requests, calls, stops: observed.stops };
		},
	};
	return rows;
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
