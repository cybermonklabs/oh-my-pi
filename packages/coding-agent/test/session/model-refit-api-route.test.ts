/**
 * The registry re-describes the session's model with another API: a discovery landing (the session's listener or its
 * startup wait), a context-window policy change, or a lazy runtime probe after a reply. The history a request reads
 * depends on the API: gpt-5.4 on Responses replays the session's OpenAI remote compaction, the same model on another
 * API reads the turns behind it. So a row on another API is a route change, never a refit of the running model: a run
 * keeps its route and its history until it ends at a turn boundary, and the route that serves next gets the history
 * built for its API. Between runs the session serves the new route before the next prompt's preparation. A side turn
 * that may send only on the serving route sends nothing while the requested model is on another API. A host resolver
 * that serves the requested model on another API is that model's route: a run on it does not hand off to it again.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort, type Model } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { PrewalkCoordinator } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import { observePromptCache } from "@oh-my-pi/pi-coding-agent/session/prompt-cache-observation";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { answer, GATEWAY, gatewaySessionOptions, heldOpen, toolCallAnswer } from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { answer as openaiAnswer, responsesTextAnswer, responsesToolCallAnswer } from "../helpers/openai-gateway";

const MODELS_YML = `providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      statefulResponses: false
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
      - {id: gpt-5.4-mini, name: GPT-5.4 mini, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0}}
`;

/** The turn behind the remote compaction: gpt-5.4 on Responses reads the compaction instead, any other API reads it. */
const FACT = "COMPACTED-FACT: the build target is arm64.";
const FACT_REPLY = "Noted arm64.";
/** The compaction's summary text: what a request built for Responses carries in the compaction's place on another API. */
const PLACEHOLDER = "Remote compaction preserved provider-native history.";
const PROMPT = "Read sample.txt.";

interface SentRequest {
	url: string;
	body: { model?: string; messages?: Record<string, unknown>[]; input?: Record<string, unknown>[] };
}

/** The request's turns in order: chat-completions or Anthropic messages, or Responses input items. */
function turnsOf(request: SentRequest): Record<string, unknown>[] {
	return request.body.messages ?? request.body.input ?? [];
}

/** How many times `text` occurs in the request's turns. */
function copiesOf(request: SentRequest, text: string): number {
	return JSON.stringify(turnsOf(request)).split(text).length - 1;
}

/**
 * A turn as `role:text`: a chat-completions tool call as `assistant:tool_calls` and its result as `tool:<result>`, an
 * Anthropic tool call or result block as `[tool_use]` or `[tool_result]`, the system prompt as `system`; a user turn's
 * leading system reminder (the date and working directory) is left out.
 */
function describeTurn(turn: Record<string, unknown>): string {
	if (turn.role === "system") return "system";
	if (turn.role === "assistant" && Array.isArray(turn.tool_calls)) return "assistant:tool_calls";
	const content = turn.content;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content
						.map(part => {
							if (!part || typeof part !== "object" || !("type" in part)) return "";
							if (part.type === "tool_use" || part.type === "tool_result") return `[${part.type}]`;
							return "text" in part && typeof part.text === "string" ? part.text : "";
						})
						.join("")
				: "";
	return `${String(turn.role)}:${text.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "")}`;
}

/** The seeded history as an API other than Responses reads it: the turns behind the compaction, then the turns after. */
const HISTORY = [
	`user:${FACT}`,
	`assistant:${FACT_REPLY}`,
	"user:After compaction.",
	"assistant:Post-compaction reply.",
];

function gptAssistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.4",
		usage: {
			input: 100,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 110,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** A session file whose newest compaction is an OpenAI remote compaction: gpt-5.4 on Responses reads it. */
async function seedSession(dir: TempDir): Promise<string> {
	const seed = SessionManager.create(dir.path(), dir.join("sessions"));
	seed.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
	const compactedId = seed.appendMessage(gptAssistant(FACT_REPLY));
	const compactionItem = { type: "compaction", encrypted_content: "opaque-native-state" };
	seed.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
		method: "remote",
		preserveData: {
			openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
		},
	});
	seed.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	seed.appendMessage(gptAssistant("Post-compaction reply."));
	await seed.flush();
	const file = seed.getSessionFile();
	if (!file) throw new Error("Expected a persisted seed session");
	return file;
}

/** Resolves after a macrotask turn: every microtask chain queued before it (a refresh the session started) has run. */
function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** gpt-5.4's row moved to chat completions with a smaller window, as a discovery pass re-describes a model. */
function onChatCompletions(model: Model): Model {
	return { ...model, api: "openai-completions", contextWindow: 300_000 } as Model;
}

/** gpt-5.4's row moved to chat completions, its window unchanged: the API alone changed. */
function onChatCompletionsAlone(model: Model): Model {
	return { ...model, api: "openai-completions" } as Model;
}

/** A host's model resolver (`Agent.setModelResolver`) that serves gpt-5.4 on Anthropic messages. */
function servesGptOnAnthropic(model: Model): Model {
	return model.provider === "openai" && model.id === "gpt-5.4"
		? ({ ...model, api: "anthropic-messages" } as Model)
		: model;
}

interface StartOptions {
	/** Hold the first request open until `release()`. */
	holdFirst?: boolean;
	/** The first Responses reply: a `read` call (the default) or text. */
	firstReply?: "tool" | "text";
	/** Hold the session's startup discovery wait (`awaitInitialBackgroundRefresh`) until `land(row, "startup")`. */
	holdStartupDiscovery?: boolean;
	/** How many Anthropic replies call `read` before one answers with text. */
	anthropicToolTurns?: number;
	/** Spies on the registry before the session is built; `requests` are the provider requests sent so far. */
	beforeSession?: (registry: ModelRegistry, requests: readonly SentRequest[]) => void;
	/** The model the host builds the session with, from the catalog's gpt-5.4 row (the row itself by default). */
	initialModel?: (row: Model) => Model;
	/** The catalog lists no gpt-5.4 until the first landing (a selector only discovery describes). */
	absentUntilLanding?: boolean;
}

interface Harness {
	session: AgentSession;
	/** The session's directory; its session files are under `sessions`. */
	dir: TempDir;
	requests: SentRequest[];
	/** The API of the session's model each prompt's `before_agent_start` handlers saw. */
	preparedOn: (string | undefined)[];
	/** How many runs started. */
	runs: () => number;
	/**
	 * Makes `row(model)` the catalog's row of gpt-5.4, as a discovery pass does, and tells the session: through its
	 * discovery listener (`#refreshActiveModelDescription`), through its startup wait, through both in the order the
	 * registry runs them (the listener as the pass lands, then the wait), or not at all.
	 */
	land: (row: (model: Model) => Model, via?: "listener" | "startup" | "both" | "none") => Promise<void>;
	/** Resolves when the first request arrives; with `holdFirst` that request is held open until `release()`. */
	firstArrived: Promise<void>;
	release: () => void;
	/** Runs `hook` inside the next prompt's `before_agent_start` preparation, once. */
	onNextPreparation: (hook: () => void) => void;
}

describe("a registry row of the session's model on another API", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	// A session's disposal awaits its pending work; on a loaded machine that outlasts the default hook timeout.
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	}, 60_000);

	/** A gpt-5.4 session on the seeded file, which reads the remote compaction on Responses. */
	async function start(options: StartOptions = {}): Promise<Harness> {
		const dir = TempDir.createSync("@pi-model-refit-api-route-");
		cleanups.push(() => dir.removeSync());
		await Bun.write(dir.join("models.yml"), MODELS_YML);
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		const sessionFile = await seedSession(dir);
		const requests: SentRequest[] = [];
		const firstArrived = Promise.withResolvers<void>();
		const firstReleased = Promise.withResolvers<void>();
		if (!options.holdFirst) firstReleased.resolve();
		const anthropicToolTurns = options.anthropicToolTurns ?? 0;
		let anthropicTurns = 0;
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = String(input);
				requests.push({ url, body: JSON.parse(requestBodyText(init) ?? "{}") });
				const turn = requests.length;
				if (turn === 1) firstArrived.resolve();
				if (url === `${GATEWAY}/responses`) {
					if (turn !== 1 || options.firstReply === "text") return responsesTextAnswer(turn, `seen ${turn}`);
					return heldOpen(
						responsesToolCallAnswer(turn, "read", { i: "Read the sample", path: "sample.txt" }),
						firstReleased.promise,
					);
				}
				if (url === `${GATEWAY}/chat/completions`) return openaiAnswer("openai-completions", turn);
				if (url === `${GATEWAY}/v1/messages`) {
					anthropicTurns++;
					return anthropicTurns <= anthropicToolTurns
						? toolCallAnswer(turn, "read", { path: "sample.txt" })
						: answer(turn);
				}
				throw new Error(`Unexpected request to ${url}`);
			}),
		);
		cleanups.push(() => spy.mockRestore());
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("openai", "gpt-5.4");
		if (!model) throw new Error("Expected the gateway's gpt-5.4");
		// Discovery held until `land`: from then on the catalog's gpt-5.4 row is the landed one.
		let landed: Model | undefined;
		const find = modelRegistry.find.bind(modelRegistry);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) => {
			if (provider !== model.provider || id !== model.id) return find(provider, id);
			if (landed) return landed;
			return options.absentUntilLanding ? undefined : find(provider, id);
		});
		const listeners: (() => void)[] = [];
		vi.spyOn(modelRegistry, "onDiscoveryLanded").mockImplementation(listener => {
			listeners.push(listener);
			return () => {};
		});
		const startupDiscovery = Promise.withResolvers<void>();
		cleanups.push(() => startupDiscovery.resolve());
		if (options.holdStartupDiscovery) {
			vi.spyOn(modelRegistry, "awaitInitialBackgroundRefresh").mockImplementation(() => startupDiscovery.promise);
		}
		options.beforeSession?.(modelRegistry, requests);
		const preparedOn: (string | undefined)[] = [];
		let preparationHook: (() => void) | undefined;
		const recordPreparation: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (_event, ctx) => {
				preparedOn.push(ctx.model?.api);
				const hook = preparationHook;
				preparationHook = undefined;
				hook?.();
				return undefined;
			});
		};
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: await SessionManager.open(sessionFile),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"retry.usageAwareFallback": false,
			}),
			model: options.initialModel ? options.initialModel(model) : model,
			rebindModelAfterDiscovery: true,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
			extensions: [recordPreparation],
		});
		cleanups.push(async () => {
			firstReleased.resolve();
			await session.dispose();
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		let runs = 0;
		session.subscribe(event => {
			if (event.type === "agent_start") runs++;
		});
		expect(listeners.length).toBeGreaterThan(0);
		return {
			session,
			dir,
			requests,
			preparedOn,
			runs: () => runs,
			land: async (row, via = "listener") => {
				landed = row(model);
				if (via === "listener" || via === "both") for (const listener of listeners) listener();
				if (via === "both") await settle();
				if (via === "startup" || via === "both") startupDiscovery.resolve();
				await settle();
			},
			firstArrived: firstArrived.promise,
			release: () => firstReleased.resolve(),
			onNextPreparation: hook => {
				preparationHook = hook;
			},
		};
	}

	/**
	 * The prompt after the row moved between runs: prepared and sent on chat completions, with exactly the history built
	 * for it (the turns behind the compaction, not the compaction's summary) and then `tail`.
	 */
	function expectPreparedAndSentOnChatCompletions(
		harness: Harness,
		request: SentRequest | undefined,
		tail: string[],
	): void {
		expect(harness.preparedOn.at(-1)).toBe("openai-completions");
		expect(request?.url).toBe(`${GATEWAY}/chat/completions`);
		if (!request) return;
		expect(turnsOf(request).map(describeTurn)).toEqual(["system", ...HISTORY, ...tail]);
	}

	it("lands during a run: the run stays on Responses until its turn boundary, and chat completions gets the history built for it", async () => {
		const harness = await start({ holdFirst: true });
		const run = harness.session.prompt(PROMPT);
		await harness.firstArrived;
		await harness.land(onChatCompletions);
		harness.release();
		await run;
		await harness.session.waitForIdle();

		const { requests } = harness;
		expect(requests).toHaveLength(2);
		const [first, next] = requests as [SentRequest, SentRequest];
		// The run's first request went out on Responses and read the compaction.
		expect(first.url).toBe(`${GATEWAY}/responses`);
		expect(copiesOf(first, "opaque-native-state")).toBe(1);
		// The run ended at the turn boundary: chat completions served the next run.
		expect(harness.runs()).toBe(2);
		expect(next.url).toBe(`${GATEWAY}/chat/completions`);
		expect(harness.session.model?.api).toBe("openai-completions");
		// Exactly the history built for chat completions: the turns behind the compaction, not the compaction's summary,
		// then the run's prompt, its tool call and the tool's result, each once.
		expect(copiesOf(next, "opaque-native-state")).toBe(0);
		expect(turnsOf(next).map(describeTurn)).toEqual([
			"system",
			...HISTORY,
			`user:${PROMPT}`,
			"assistant:tool_calls",
			"tool:alpha",
		]);
	}, 60_000);

	it("lands between runs, the API alone changed: the next prompt is prepared and sent on Anthropic messages with the history built for it", async () => {
		const harness = await start();
		await harness.land(model => ({ ...model, api: "anthropic-messages" }) as Model);
		await harness.session.prompt(PROMPT);
		await harness.session.waitForIdle();

		expect(harness.preparedOn).toEqual(["anthropic-messages"]);
		const { requests } = harness;
		expect(requests).toHaveLength(1);
		const [first] = requests as [SentRequest];
		expect(first.url).toBe(`${GATEWAY}/v1/messages`);
		expect(turnsOf(first).map(describeTurn)).toEqual([...HISTORY, `user:${PROMPT}`]);
	}, 60_000);

	it("lands during a run: a side turn that may send only on the serving route sends nothing", async () => {
		const harness = await start({ holdFirst: true });
		const run = harness.session.prompt(PROMPT);
		await harness.firstArrived;
		await harness.land(onChatCompletions);
		await expect(
			harness.session.runEphemeralTurn({ promptText: "How far along is the task?", servingRouteOnly: true }),
		).rejects.toThrow("is not the serving route");
		expect(harness.requests).toHaveLength(1);
		harness.release();
		await run;
		await harness.session.waitForIdle();
	}, 60_000);

	it("lands at startup: the first prompt is prepared and sent on chat completions with the history built for it", async () => {
		const harness = await start({ holdStartupDiscovery: true });
		await harness.land(onChatCompletions, "startup");
		// The startup wait read the landed row.
		expect(harness.session.requestedModel?.api).toBe("openai-completions");
		await harness.session.prompt(PROMPT);
		await harness.session.waitForIdle();

		expect(harness.requests).toHaveLength(1);
		expectPreparedAndSentOnChatCompletions(harness, harness.requests[0], [`user:${PROMPT}`]);
	}, 60_000);

	it("lands at startup while another route serves, the API alone changed: the first prompt is prepared and sent on chat completions with the history built for it", async () => {
		const harness = await start({ holdStartupDiscovery: true });
		const { session } = harness;
		// Another route serves while discovery is held, as a fallback does: the startup wait then writes the requested
		// model's row and leaves the serving route's description alone.
		const mini = session.modelRegistry.find("openai", "gpt-5.4-mini");
		if (!mini) throw new Error("Expected the gateway's gpt-5.4-mini");
		session.agent.setModel(mini);
		await harness.land(onChatCompletionsAlone, "startup");
		expect(session.requestedModel?.api).toBe("openai-completions");
		await session.prompt(PROMPT);
		await session.waitForIdle();

		expect(harness.requests).toHaveLength(1);
		expectPreparedAndSentOnChatCompletions(harness, harness.requests[0], [`user:${PROMPT}`]);
	}, 60_000);

	it("a selection of gpt-5.4 on chat completions made during the startup wait survives the wait: the first prompt is sent on chat completions", async () => {
		const harness = await start({ holdStartupDiscovery: true });
		const { session } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		await session.setModel(onChatCompletionsAlone(gpt));
		// Discovery lands with the catalog's row as it was (Responses, the same window): the selection is newer.
		await harness.land(model => model, "both");
		expect(session.requestedModel?.api).toBe("openai-completions");
		await session.prompt(PROMPT);
		await session.waitForIdle();

		expect(harness.requests).toHaveLength(1);
		expectPreparedAndSentOnChatCompletions(harness, harness.requests[0], [`user:${PROMPT}`]);
	}, 60_000);

	it("a selection of gpt-5.4 on chat completions made during a run, while the startup wait is held, survives the wait: the run hands off to it at its turn boundary", async () => {
		const harness = await start({ holdStartupDiscovery: true, holdFirst: true });
		const { session } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		const run = session.prompt(PROMPT);
		await harness.firstArrived;
		// The run keeps Responses; the selection is the requested model.
		await session.setModel(onChatCompletionsAlone(gpt));
		await harness.land(model => model, "both");
		expect(session.requestedModel?.api).toBe("openai-completions");
		harness.release();
		await run;
		await session.waitForIdle();

		const { requests } = harness;
		expect(requests.map(request => request.url)).toEqual([`${GATEWAY}/responses`, `${GATEWAY}/chat/completions`]);
		expect(harness.runs()).toBe(2);
		const [, next] = requests as [SentRequest, SentRequest];
		expect(turnsOf(next).map(describeTurn)).toEqual([
			"system",
			...HISTORY,
			`user:${PROMPT}`,
			"assistant:tool_calls",
			"tool:alpha",
		]);
	}, 60_000);

	it("a host selects gpt-5.4 on chat completions, an API the catalog does not list for it: a landing of the catalog's row keeps the host's API", async () => {
		const harness = await start();
		const { session } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		await session.setModel(onChatCompletionsAlone(gpt));
		// The catalog's row (Responses) lands again, with another window: it re-describes no API it did not give.
		await harness.land(model => ({ ...model, contextWindow: 300_000 }));
		expect(session.requestedModel?.api).toBe("openai-completions");
		await session.prompt(PROMPT);
		await session.waitForIdle();

		expect(harness.requests).toHaveLength(1);
		expectPreparedAndSentOnChatCompletions(harness, harness.requests[0], [`user:${PROMPT}`]);
	}, 60_000);

	it("a host builds the session on gpt-5.4 on chat completions, an API the catalog does not list for it: a landing of the catalog's row keeps the host's API", async () => {
		const harness = await start({ initialModel: onChatCompletionsAlone });
		await harness.land(model => ({ ...model, contextWindow: 300_000 }));
		expect(harness.session.requestedModel?.api).toBe("openai-completions");
		await harness.session.prompt(PROMPT);
		await harness.session.waitForIdle();

		expect(harness.requests).toHaveLength(1);
		expectPreparedAndSentOnChatCompletions(harness, harness.requests[0], [`user:${PROMPT}`]);
	}, 60_000);

	it("a host builds the session on gpt-5.4 before the catalog lists it: its first landing, on another API, keeps the host's API", async () => {
		const harness = await start({ absentUntilLanding: true, firstReply: "text" });
		await harness.land(onChatCompletionsAlone);
		expect(harness.session.requestedModel?.api).toBe("openai-responses");
		await harness.session.prompt(PROMPT);
		await harness.session.waitForIdle();

		expect(harness.requests.map(request => request.url)).toEqual([`${GATEWAY}/responses`]);
	}, 60_000);

	it("a session switch that fails puts back the host's own API choice with the model: a later landing keeps it", async () => {
		const harness = await start();
		const { session, dir } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		await session.setModel(onChatCompletionsAlone(gpt));
		// The catalog adopts chat completions, then a switch to another session fails and rolls back.
		await harness.land(onChatCompletionsAlone, "none");
		const target = SessionManager.create(dir.path(), dir.join("sessions"));
		target.appendMessage({ role: "user", content: "Another task.", timestamp: Date.now() });
		await target.flush();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("Expected the target session's file");
		vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
			throw new Error("forced switch failure");
		});
		await expect(session.switchSession(targetFile)).rejects.toThrow("forced switch failure");
		expect(session.requestedModel?.api).toBe("openai-completions");
		// The catalog goes back to Responses: the host's choice stays.
		await harness.land(model => model);
		expect(session.requestedModel?.api).toBe("openai-completions");
	}, 60_000);

	it("a selection of gpt-5.4 on chat completions during a run on Responses tells subscribers the model changed before the run ends", async () => {
		const harness = await start({ holdFirst: true });
		const { session } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		let modelChanged = 0;
		session.subscribe(event => {
			if (event.type === "model_changed") modelChanged++;
		});
		const run = session.prompt(PROMPT);
		await harness.firstArrived;
		await session.setModel(onChatCompletionsAlone(gpt));
		expect(modelChanged).toBe(1);
		harness.release();
		await run;
		await session.waitForIdle();
	}, 60_000);

	it("a reload of the session on its serving route takes the transcript's model from the catalog: a later landing on another API moves it", async () => {
		const harness = await start();
		const { session } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		await session.setModel(onChatCompletionsAlone(gpt));
		// The catalog adopts chat completions; a reload of the same transcript then takes gpt-5.4 from the catalog.
		await harness.land(onChatCompletionsAlone, "none");
		const sessionFile = session.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected the session's file");
		await session.switchSession(sessionFile);
		expect(session.requestedModel?.api).toBe("openai-completions");
		// The catalog moves gpt-5.4 back to Responses: an API the catalog gave follows it.
		await harness.land(model => model);
		expect(session.requestedModel?.api).toBe("openai-responses");
	}, 60_000);

	it("an effort chosen between runs, while the requested model is on chat completions, runs the serving route at its own effort until the next prompt serves the requested one", async () => {
		// The host builds the session on gpt-5.4 with reasoning off; the catalog's row (reasoning on) moves to chat
		// completions.
		const harness = await start({ initialModel: row => ({ ...row, reasoning: false }), firstReply: "text" });
		const { session } = harness;
		await harness.land(onChatCompletionsAlone);
		expect(session.requestedModel?.api).toBe("openai-completions");
		expect(session.model?.api).toBe("openai-responses");
		session.setThinkingLevel(ThinkingLevel.High);
		// The serving route, which does not reason, runs at its own effort: not the requested route's.
		expect(session.agent.state.thinkingLevel).not.toBe(Effort.High);
		// Control: once the next prompt serves the requested route, it runs at the chosen effort.
		await session.prompt(PROMPT);
		await session.waitForIdle();
		expect(session.model?.api).toBe("openai-completions");
		expect(session.agent.state.thinkingLevel).toBe(Effort.High);
	}, 60_000);

	it("an effort chosen during a run on Responses, while the requested model is on chat completions, waits for the next run", async () => {
		const harness = await start({ holdFirst: true });
		const { session } = harness;
		const run = session.prompt(PROMPT);
		await harness.firstArrived;
		await harness.land(onChatCompletions);
		const admitted = session.agent.state.thinkingLevel;
		session.setThinkingLevel(admitted === Effort.High ? ThinkingLevel.Low : ThinkingLevel.High);
		// The run on Responses is another route than the requested one: it keeps the effort it was admitted at.
		expect(session.agent.state.thinkingLevel).toBe(admitted);
		harness.release();
		await run;
		await session.waitForIdle();
	}, 60_000);

	it("the serving model moves to another API of the same model after a prompt's preparation, before its commit: the preparation runs again on the new API", async () => {
		const harness = await start({ firstReply: "text" });
		const { session } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		// A step between the preparation and its commit (plan-yolo's arming) switches the serving model, as a context
		// promotion or a settings refresh there can.
		let armed = false;
		harness.onNextPreparation(() => {
			armed = true;
		});
		const arm = PrewalkCoordinator.prototype.armPlanYoloIfNeeded;
		const armSpy = vi
			.spyOn(PrewalkCoordinator.prototype, "armPlanYoloIfNeeded")
			.mockImplementation(async function (this: PrewalkCoordinator) {
				if (armed) {
					armed = false;
					session.agent.setModel(onChatCompletionsAlone(gpt));
				}
				return arm.call(this);
			});
		cleanups.push(() => armSpy.mockRestore());
		await session.prompt(PROMPT);
		await session.waitForIdle();

		// Handler answers and the system prompt prefix depend on the API: the preparation on Responses is outdated.
		expect(harness.preparedOn).toEqual(["openai-responses", "openai-completions"]);
	}, 60_000);

	it("a context-window policy change finds the serving model moved to another API of the same model: it refits that route's window", async () => {
		const duringRebuild: { serve?: (row: Model) => void } = {};
		const harness = await start({
			beforeSession: registry => {
				vi.spyOn(registry, "reapplyModelPolicies").mockImplementation(async () => {
					// While the catalog rebuilds, the serving route becomes gpt-5.4 on chat completions with a smaller
					// window than the catalog's row for it.
					const gpt = registry.find("openai", "gpt-5.4");
					if (gpt) duringRebuild.serve?.(gpt);
				});
			},
		});
		const { session } = harness;
		// The catalog's row: chat completions, the window the Responses route had (400k).
		await harness.land(onChatCompletionsAlone, "none");
		duringRebuild.serve = row => session.agent.setModel({ ...row, contextWindow: 128_000 });
		cfgExtendedContext.set(session.settings, true);
		await settle();
		await session.waitForIdle();

		expect(session.model?.api).toBe("openai-completions");
		expect(session.model?.contextWindow).toBe(400_000);
	}, 60_000);

	it("a session switch that served another API of the same model fails: the rollback tells subscribers the model changed back", async () => {
		const harness = await start();
		const { session, dir } = harness;
		const gpt = session.modelRegistry.find("openai", "gpt-5.4");
		if (!gpt) throw new Error("Expected the gateway's gpt-5.4");
		// The host's own choice: chat completions. The switch is asked to serve the catalog's row (Responses).
		await session.setModel(onChatCompletionsAlone(gpt));
		const target = SessionManager.create(dir.path(), dir.join("sessions"));
		target.appendMessage({ role: "user", content: "Another task.", timestamp: Date.now() });
		await target.flush();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("Expected the target session's file");
		const announced: (string | undefined)[] = [];
		session.subscribe(event => {
			if (event.type === "model_changed") announced.push(session.model?.api);
		});
		let midSwitch: string | undefined;
		vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
			midSwitch = session.model?.api;
			throw new Error("forced switch failure");
		});
		await expect(session.switchSession(targetFile, { model: gpt })).rejects.toThrow("forced switch failure");

		// Precondition: the switch served Responses before it failed.
		expect(midSwitch).toBe("openai-responses");
		expect(session.model?.api).toBe("openai-completions");
		// The rollback tells subscribers the model is chat completions again.
		expect(announced.at(-1)).toBe("openai-completions");
	}, 60_000);

	it("the prompt cache's lifetime comes from a reply on the same API: another API's reply of the same model names none", async () => {
		using dir = TempDir.createSync("@pi-model-refit-api-ttl-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		const usage = (cacheRead: number, cacheWrite: number, ephemeral1h: number) => ({
			input: 10,
			output: 5,
			cacheRead,
			cacheWrite,
			totalTokens: 15 + cacheRead + cacheWrite,
			cttl: { ephemeral5m: 0, ephemeral1h },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		// A reply on Anthropic messages wrote an entry with a one-hour lifetime.
		manager.appendMessage({ ...gptAssistant("wrote"), api: "anthropic-messages", usage: usage(0, 100, 100) });
		// The same model on chat completions read a cache entry and named no lifetime.
		manager.appendMessage({ ...gptAssistant("read"), api: "openai-completions", usage: usage(100, 0, 0) });
		const observed = observePromptCache(manager.getBranch());

		expect(observed?.reply.api).toBe("openai-completions");
		expect(observed?.reportedTtlMs).toBeUndefined();
	});

	it("a host resolver set while the handoff reads the requested model's key puts it back on the run's route: the run stays one run on Responses", async () => {
		let holdKeyRead = false;
		const keyReadArrived = Promise.withResolvers<void>();
		const keyReadReleased = Promise.withResolvers<void>();
		cleanups.push(() => keyReadReleased.resolve());
		const harness = await start({
			holdFirst: true,
			beforeSession: registry => {
				const getApiKey = registry.getApiKey.bind(registry);
				vi.spyOn(registry, "getApiKey").mockImplementation(async (model, ...rest) => {
					if (holdKeyRead && model.api === "openai-completions") {
						holdKeyRead = false;
						keyReadArrived.resolve();
						await keyReadReleased.promise;
					}
					return getApiKey(model, ...rest);
				});
			},
		});
		const { session } = harness;
		const run = session.prompt(PROMPT);
		await harness.firstArrived;
		// The catalog moves gpt-5.4 to chat completions: the run on Responses hands off at its turn boundary, once the
		// router has read the requested model's key.
		await harness.land(onChatCompletions);
		holdKeyRead = true;
		harness.release();
		await keyReadArrived.promise;
		// While the key is read, the host's resolver maps chat completions back to Responses.
		session.agent.setModelResolver(model =>
			model.api === "openai-completions" ? ({ ...model, api: "openai-responses" } as Model) : model,
		);
		keyReadReleased.resolve();
		await run;
		await session.waitForIdle();

		expect(harness.requests.map(request => request.url)).toEqual([`${GATEWAY}/responses`, `${GATEWAY}/responses`]);
		expect(harness.runs()).toBe(1);
	}, 60_000);

	for (const [change, row] of [
		["the window and the API changed", onChatCompletions],
		["the API alone changed", onChatCompletionsAlone],
	] as const) {
		it(`lands before a context-window policy change, ${change}: the next prompt is prepared and sent on chat completions with the history built for it`, async () => {
			const harness = await start({
				beforeSession: registry => {
					vi.spyOn(registry, "reapplyModelPolicies").mockImplementation(async () => {});
				},
			});
			await harness.land(row, "none");
			cfgExtendedContext.set(harness.session.settings, true);
			await settle();
			// The policy change read the landed row.
			expect(harness.session.requestedModel?.api).toBe("openai-completions");
			await harness.session.prompt(PROMPT);
			await harness.session.waitForIdle();

			expect(harness.requests).toHaveLength(1);
			expectPreparedAndSentOnChatCompletions(harness, harness.requests[0], [`user:${PROMPT}`]);
		}, 60_000);

		it(`comes from a lazy runtime refresh after a reply, ${change}: the next prompt is prepared and sent on chat completions with the history built for it`, async () => {
			const harness = await start({
				firstReply: "text",
				beforeSession: (registry, requests) => {
					vi.spyOn(registry, "hasLazyRuntimeMetadata").mockImplementation(provider => provider === "openai");
					// The runtime serves the model on chat completions from the first reply on (a probe before any
					// request reads the row as it was).
					vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model =>
						requests.length > 0 ? row(model) : model,
					);
				},
			});
			await harness.session.prompt(PROMPT);
			await harness.session.waitForIdle();
			// The reply's refresh read the runtime's row.
			expect(harness.session.requestedModel?.api).toBe("openai-completions");
			await harness.session.prompt("And again.");
			await harness.session.waitForIdle();

			expect(harness.preparedOn).toEqual(["openai-responses", "openai-completions"]);
			expect(harness.requests).toHaveLength(2);
			expect(harness.requests[0]?.url).toBe(`${GATEWAY}/responses`);
			expectPreparedAndSentOnChatCompletions(harness, harness.requests[1], [
				`user:${PROMPT}`,
				"assistant:seen 1",
				"user:And again.",
			]);
		}, 60_000);
	}

	it("a host resolver serves gpt-5.4 on Anthropic messages: a run of several tool turns stays one run, on the history built for it, and reads only the serving route's key", async () => {
		const keyReads: string[] = [];
		const harness = await start({
			anthropicToolTurns: 2,
			beforeSession: registry => {
				const getApiKey = registry.getApiKey.bind(registry);
				vi.spyOn(registry, "getApiKey").mockImplementation(async (model, ...rest) => {
					keyReads.push(model.api);
					return getApiKey(model, ...rest);
				});
			},
		});
		const { session } = harness;
		session.agent.setModelResolver(servesGptOnAnthropic);
		const requested = session.modelRegistry.find("openai", "gpt-5.4");
		if (!requested) throw new Error("Expected the gateway's gpt-5.4");
		await session.setModel(requested);
		// The requested model is the Responses row; the agent serves the resolver's route.
		expect(session.requestedModel?.api).toBe("openai-responses");
		expect(session.model?.api).toBe("anthropic-messages");
		keyReads.length = 0;
		await session.prompt(PROMPT);
		await session.waitForIdle();

		// Every key read of the run is the route it sends on, the one the resolver gives the requested model: the
		// route hook's own read before it installs, and the send's. The Responses row the catalog names holds no key
		// this run would use, so nothing reads it, and the two turn boundaries after the first add no read.
		expect(keyReads).toEqual(["anthropic-messages", "anthropic-messages"]);

		const { requests } = harness;
		expect(requests.map(request => request.url)).toEqual([
			`${GATEWAY}/v1/messages`,
			`${GATEWAY}/v1/messages`,
			`${GATEWAY}/v1/messages`,
		]);
		expect(harness.runs()).toBe(1);
		const last = requests[2];
		if (!last) throw new Error("Expected a third request");
		expect(turnsOf(last).map(describeTurn)).toEqual([
			...HISTORY,
			`user:${PROMPT}`,
			"assistant:[tool_use]",
			"user:[tool_result]",
			"assistant:[tool_use]",
			"user:[tool_result]",
		]);
	}, 60_000);

	it("a host resolver that serves gpt-5.4 on Anthropic messages is set during a run on Responses: the run stays one run on Responses", async () => {
		const harness = await start({ holdFirst: true });
		const run = harness.session.prompt(PROMPT);
		await harness.firstArrived;
		// The resolver moves no route until the agent adopts a model again: the run and the agent keep Responses.
		harness.session.agent.setModelResolver(servesGptOnAnthropic);
		expect(harness.session.model?.api).toBe("openai-responses");
		harness.release();
		await run;
		await harness.session.waitForIdle();

		expect(harness.requests.map(request => request.url)).toEqual([`${GATEWAY}/responses`, `${GATEWAY}/responses`]);
		expect(harness.runs()).toBe(1);
	}, 60_000);
});
