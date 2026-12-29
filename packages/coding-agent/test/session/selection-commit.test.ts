/**
 * A session's commit point for model selections (INFRA-3570 plan section 6, rows 5, 17 and 18, session forms): each
 * row selects through `AgentSession.select` on a real session, its agent, journal, registry and router. A change
 * that lands during a preparation does so in a microtask queued by the preparation's route step (`Agent.prepareModel`),
 * so it lands after every value that pass captured, its context build included, and before the commit validates them.
 *
 * The last row reads the ticket rule of a selection commit: a selection keeps the conversation, so a run's model call
 * built before it is still sent.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn, vi } from "bun:test";
import * as path from "node:path";
// The SDK first, as the session runtime loads it.
import "@oh-my-pi/pi-coding-agent/sdk";
import { Agent, agentPauseGate, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SelectionOutcome } from "@oh-my-pi/pi-coding-agent/session/selection/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { streamedAnswer } from "../helpers/anthropic-gateway";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { A_WHOLE, bounded, C_TEXT, marksIn, outcomeOf } from "../helpers/transition-journals";

// The ticket row runs a real session on real journal I/O.
setDefaultTimeout(30_000);

function bundled(provider: string, id: string): ai.Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

const GPT = bundled("openai", "gpt-5.4");
const CLAUDE = bundled("anthropic", "claude-sonnet-4-5");
/** The route every fixture's agent starts on: neither selection's route. */
const OPUS = bundled("anthropic", "claude-opus-4-5");
const gpt = "openai/gpt-5.4";
const claude = "anthropic/claude-sonnet-4-5";

function user(text: string): ai.UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

/** The texts of the messages the agent holds: its installed context. */
function texts(agent: Agent): string[] {
	return agent.state.messages.map(message =>
		"content" in message && typeof message.content === "string" ? message.content : message.role,
	);
}

interface Fixture {
	readonly live: AgentSession;
	readonly manager: SessionManager;
	readonly registry: ModelRegistry;
	readonly settings: Settings;
	/** The session's selection events, in order. */
	readonly events: string[];
	/** Each preparation pass of a model selection: its route step (`Agent.prepareModel`). */
	passes: number;
	/** Runs once, in a microtask queued by the next pass's route step: after that pass's context build. */
	afterNextPass: (() => void) | undefined;
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A session on `OPUS` over `manager` (in memory unless given), its journal seeded by `seed` before it serves. */
async function fixture(
	options: {
		manager?: (dir: TempDir) => SessionManager;
		seed?: (manager: SessionManager) => void;
		settings?: Record<string, unknown>;
	} = {},
): Promise<Fixture> {
	const dir = TempDir.createSync("@selection-commit-");
	const auth = await AuthStorage.create(":memory:");
	cleanups.push(
		() => dir.removeSync(),
		() => auth.close(),
	);
	auth.keys.setRuntime("openai", "openai-test-key");
	auth.keys.setRuntime("anthropic", "anthropic-test-key");
	const registry = new ModelRegistry(auth, dir.join("models.yml"));
	const settings = Settings.isolated({ "compaction.enabled": false, ...options.settings });
	const manager = options.manager?.(dir) ?? SessionManager.inMemory(dir.path());
	options.seed?.(manager);
	const live = new AgentSession({
		agent: new Agent({ initialState: { model: OPUS, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
	});
	cleanups.push(() => live.dispose());
	const events: string[] = [];
	cleanups.push(
		live.subscribe(event => {
			if (event.type === "model_changed" || event.type === "thinking_level_changed") events.push(event.type);
		}),
	);
	const fx: Fixture = { live, manager, registry, settings, events, passes: 0, afterNextPass: undefined };
	const prepareModel = live.agent.prepareModel.bind(live.agent);
	const route = spyOn(live.agent, "prepareModel").mockImplementation((model, prepareOptions) => {
		const prepared = prepareModel(model, prepareOptions);
		fx.passes++;
		const after = fx.afterNextPass;
		fx.afterNextPass = undefined;
		if (after) queueMicrotask(after);
		return prepared;
	});
	cleanups.push(() => route.mockRestore());
	return fx;
}

/** Holds the clock at `now` until the test ends; returns what moves it. */
function holdClock(now: number): (to: number) => void {
	const clock = spyOn(Date, "now").mockReturnValue(now);
	cleanups.push(() => clock.mockRestore());
	return to => clock.mockReturnValue(to);
}

describe("row 5 (split state): a selection publishes whole", () => {
	it("model_changed exposes the route, effort, context and record of the same selection", async () => {
		const fx = await fixture({ seed: manager => manager.appendMessage(user("journal context")) });
		// The agent holds another list than the journal's context: the selection's commit installs the context.
		fx.live.agent.replaceMessages([user("agent list")]);
		const read = () => ({
			route: fx.live.model?.id,
			effort: fx.live.agent.state.thinkingLevel,
			configured: fx.live.configuredThinkingLevel(),
			context: texts(fx.live.agent),
			record: fx.manager.buildSessionContext().models.default,
		});
		const observed: unknown[] = [];
		cleanups.push(
			fx.live.subscribe(event => {
				if (event.type === "model_changed") observed.push(read());
			}),
		);
		const outcome = await fx.live.select({
			model: CLAUDE,
			effort: { kind: "set", level: ThinkingLevel.High },
			record: "derive",
		});
		const after = {
			route: CLAUDE.id,
			effort: ThinkingLevel.High,
			configured: ThinkingLevel.High,
			context: ["journal context"],
			record: claude,
		};
		expect({ kind: outcome.kind, now: read(), observed }).toEqual({
			kind: "committed",
			now: after,
			observed: [after],
		});
	});

	it("a rejected context build does not publish part of a model selection", async () => {
		const fx = await fixture({ seed: manager => manager.appendMessage(user("journal context")) });
		fx.live.agent.replaceMessages([user("agent list")]);
		const read = () => ({
			route: fx.live.model?.id,
			requested: fx.live.requestedModel?.id,
			effort: fx.live.agent.state.thinkingLevel,
			configured: fx.live.configuredThinkingLevel(),
			context: texts(fx.live.agent),
			entries: fx.manager.getEntries().length,
			generation: fx.live.publishedSelection.generation,
		});
		const before = read();
		// The route's context build, after the route step: the history reads before it build too, and pass.
		const build = fx.manager.buildSessionContext.bind(fx.manager);
		const fault = spyOn(fx.manager, "buildSessionContext").mockImplementation(buildOptions => {
			if (buildOptions?.measureOnly && fx.passes > 0) throw new Error("could not build Claude context");
			return build(buildOptions);
		});
		cleanups.push(() => fault.mockRestore());
		const outcome = await fx.live.select({
			model: CLAUDE,
			effort: { kind: "set", level: ThinkingLevel.High },
			record: "derive",
		});
		expect({
			kind: outcome.kind,
			error: outcome.kind === "failed" ? String(outcome.error) : undefined,
			now: read(),
			events: fx.events,
		}).toEqual({ kind: "failed", error: "Error: could not build Claude context", now: before, events: [] });
	});

	it("a journal observer of a selection's model record sees the selection's effort and roles", async () => {
		const fx = await fixture({
			seed: manager => {
				manager.appendModelChange(gpt);
				manager.appendThinkingLevelChange(ThinkingLevel.Low, ThinkingLevel.Low);
			},
		});
		const read = () => {
			const context = fx.manager.buildSessionContext();
			return {
				model: context.models.default,
				effort: context.configuredThinkingLevel,
				role: fx.settings.getModelRole("default"),
			};
		};
		const seen: unknown[] = [];
		fx.manager.onEntryAppended = entry => {
			if (entry.type === "model_change") seen.push(read());
		};
		const outcome = await fx.live.select({
			model: CLAUDE,
			effort: { kind: "set", level: ThinkingLevel.High },
			roles: [{ role: "default", value: claude, scope: "global" }],
			record: "derive",
		});
		const after = { model: claude, effort: ThinkingLevel.High, role: claude };
		expect({ kind: outcome.kind, seen, now: read() }).toEqual({ kind: "committed", seen: [after], now: after });
	});
});

// The same three rows through the public `AgentSession.setModel`, which builds its intent from its options: a person's
// `/model`, a role choice and an extension's choice all select through it.
describe("row 5 (split state) through setModel: a model selection publishes whole", () => {
	it("model_changed exposes the route, effort, context and record of the same setModel", async () => {
		const fx = await fixture({ seed: manager => manager.appendMessage(user("journal context")) });
		// The agent holds another list than the journal's context: the selection's commit installs the context.
		fx.live.agent.replaceMessages([user("agent list")]);
		const read = () => ({
			route: fx.live.model?.id,
			effort: fx.live.agent.state.thinkingLevel,
			configured: fx.live.configuredThinkingLevel(),
			context: texts(fx.live.agent),
			record: fx.manager.buildSessionContext().models.default,
		});
		const observed: unknown[] = [];
		cleanups.push(
			fx.live.subscribe(event => {
				if (event.type === "model_changed") observed.push(read());
			}),
		);
		const result = await fx.live.setModel(CLAUDE, "default", { effort: ThinkingLevel.High });
		const after = {
			route: CLAUDE.id,
			effort: ThinkingLevel.High,
			configured: ThinkingLevel.High,
			context: ["journal context"],
			record: claude,
		};
		expect({ result, now: read(), observed }).toEqual({ result: { switched: true }, now: after, observed: [after] });
	});

	it("a rejected context build does not publish part of a setModel", async () => {
		const fx = await fixture({ seed: manager => manager.appendMessage(user("journal context")) });
		fx.live.agent.replaceMessages([user("agent list")]);
		const read = () => ({
			route: fx.live.model?.id,
			requested: fx.live.requestedModel?.id,
			effort: fx.live.agent.state.thinkingLevel,
			configured: fx.live.configuredThinkingLevel(),
			context: texts(fx.live.agent),
			entries: fx.manager.getEntries().length,
			generation: fx.live.publishedSelection.generation,
		});
		const before = read();
		// The route's context build, after the route step: the history reads before it build too, and pass.
		const build = fx.manager.buildSessionContext.bind(fx.manager);
		const fault = spyOn(fx.manager, "buildSessionContext").mockImplementation(buildOptions => {
			if (buildOptions?.measureOnly && fx.passes > 0) throw new Error("could not build Claude context");
			return build(buildOptions);
		});
		cleanups.push(() => fault.mockRestore());
		const error = await fx.live.setModel(CLAUDE, "default", { effort: ThinkingLevel.High }).then(
			() => undefined,
			(thrown: unknown) => String(thrown),
		);
		expect({ error, now: read(), events: fx.events }).toEqual({
			error: "Error: could not build Claude context",
			now: before,
			events: [],
		});
	});

	it("a journal observer of a setModel's model record sees its effort and its saved role", async () => {
		const fx = await fixture({
			seed: manager => {
				manager.appendModelChange(gpt);
				manager.appendThinkingLevelChange(ThinkingLevel.Low, ThinkingLevel.Low);
			},
		});
		const read = () => {
			const context = fx.manager.buildSessionContext();
			return {
				model: context.models.default,
				effort: context.configuredThinkingLevel,
				role: fx.settings.getModelRole("default"),
			};
		};
		const seen: unknown[] = [];
		fx.manager.onEntryAppended = entry => {
			if (entry.type === "model_change") seen.push(read());
		};
		const result = await fx.live.setModel(CLAUDE, "default", { persist: true, effort: ThinkingLevel.High });
		const after = { model: claude, effort: ThinkingLevel.High, role: claude };
		expect({ result, seen, now: read() }).toEqual({ result: { switched: true }, seen: [after], now: after });
	});
});

describe("row 17 (key): a named choice prepares again", () => {
	it("an in-place rewrite between prepare and commit sends a named choice back to prepare", async () => {
		const fx = await fixture({ seed: manager => manager.appendMessage(user("earlier context")) });
		const entry = fx.manager.getEntry(fx.manager.getLeafId()!);
		if (entry?.type !== "message") throw new Error("the journal has no message entry");
		fx.afterNextPass = () => {
			entry.message = user("rewritten context");
			void fx.manager.rewriteEntries();
		};
		const outcome = await fx.live.select({ model: CLAUDE });
		expect({
			kind: outcome.kind,
			passes: fx.passes,
			route: fx.live.model?.id,
			context: texts(fx.live.agent),
		}).toEqual({ kind: "committed", passes: 2, route: CLAUDE.id, context: ["rewritten context"] });
	});

	it("the clock passing a cooldown's end between prepare and commit sends a named choice back to prepare", async () => {
		const now = 1_800_000_000_000;
		const moveClock = holdClock(now);
		const fx = await fixture();
		fx.registry.suppressSelector(gpt, now + 1000, "fixture");
		fx.afterNextPass = () => moveClock(now + 1000);
		const outcome = await fx.live.select({ model: GPT });
		expect({
			kind: outcome.kind,
			passes: fx.passes,
			route: fx.live.model?.id,
			requested: fx.live.requestedModel?.id,
		}).toEqual({ kind: "committed", passes: 2, route: GPT.id, requested: GPT.id });
	});
});

describe("row 18 (cancellation, key)", () => {
	it("a named selection vetoed by its cancel during metadata preparation is cancelled and changes nothing", async () => {
		const fx = await fixture({ seed: manager => manager.appendMessage(user("kept")) });
		fx.live.agent.replaceMessages([user("kept")]);
		const read = () => ({
			route: fx.live.model?.id,
			requested: fx.live.requestedModel?.id,
			effort: fx.live.agent.state.thinkingLevel,
			configured: fx.live.configuredThinkingLevel(),
			context: texts(fx.live.agent),
			entries: fx.manager.getEntries().length,
			role: fx.settings.getModelRole("default"),
			generation: fx.live.publishedSelection.generation,
		});
		const before = read();
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<ai.Model>();
		const refresh = spyOn(fx.registry, "refreshSelectedModelMetadata").mockImplementation(() => {
			entered.resolve();
			return resume.promise;
		});
		cleanups.push(() => refresh.mockRestore());
		let current = true;
		const pending = fx.live.select({
			model: CLAUDE,
			record: "derive",
			roles: [{ role: "default", value: claude, scope: "global" }],
			effort: { kind: "set", level: ThinkingLevel.High },
			cancel: () => !current,
		});
		await entered.promise;
		current = false;
		resume.resolve(CLAUDE);
		expect({ outcome: await pending, now: read(), events: fx.events }).toEqual({
			outcome: { kind: "cancelled" },
			now: before,
			events: [],
		});
	});

	it("a selection whose leaf moved during preparation prepares again", async () => {
		const fx = await fixture({ seed: manager => manager.appendMessage(user("first")) });
		fx.afterNextPass = () => fx.manager.appendMessage(user("landed during preparation"));
		const outcome = await fx.live.select({ model: CLAUDE });
		expect({ kind: outcome.kind, passes: fx.passes, context: texts(fx.live.agent) }).toEqual({
			kind: "committed",
			passes: 2,
			context: ["first", "landed during preparation"],
		});
	});

	it("a sibling's cooldown recorded during preparation changes the route the commit installs", async () => {
		const fx = await fixture({
			settings: { "retry.modelFallback": true, "retry.fallbackChains": { [gpt]: [claude] } },
		});
		fx.afterNextPass = () => fx.registry.suppressSelector(gpt, Date.now() + 60_000, "a sibling's rate limit");
		const outcome = await fx.live.select({ model: GPT });
		expect({
			kind: outcome.kind,
			passes: fx.passes,
			route: fx.live.model?.id,
			requested: fx.live.requestedModel?.id,
		}).toEqual({ kind: "committed", passes: 2, route: CLAUDE.id, requested: GPT.id });
	});

	it("prepare's history read leaves the manager's cold cut alone", async () => {
		const fx = await fixture({
			manager: dir => SessionManager.create(dir.path(), dir.join("sessions"), new MemorySessionStorage()),
			seed: manager => manager.appendMessage(user("history")),
		});
		const read = () => ({
			cut: fx.manager.captureRestorableState().coldCutModel?.id,
			revision: fx.manager.journalRevision(),
		});
		const before = read();
		const cancelled = await fx.live.select({ model: CLAUDE, cancel: () => true });
		expect({ kind: cancelled.kind, passes: fx.passes, now: read() }).toEqual({
			kind: "cancelled",
			passes: 1,
			now: before,
		});
		// The commit that installs the route's context adopts the cut for it.
		const committed = await fx.live.select({ model: CLAUDE });
		expect({ kind: committed.kind, cut: read().cut }).toEqual({ kind: "committed", cut: CLAUDE.id });
	});
});

/** The marks of each Anthropic request `fetch` received, in order. */
function stubAnthropic(): string[][] {
	const sent: string[][] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = String(input);
			if (!url.startsWith("https://api.anthropic.com/v1/messages")) throw new Error(`unexpected request: ${url}`);
			sent.push(marksIn(requestBodyText(init) ?? ""));
			return streamedAnswer(
				sent.length,
				{ type: "text", text: "" },
				[{ type: "text_delta", text: "reply" }],
				"end_turn",
			);
		}),
	);
	return sent;
}

/**
 * Run `hook` inside the Anthropic payload hook of the first request `select` picks: the request is built and every
 * stream wrapper of the session ran; the transport's last step, which puts it on the wire, comes after. Installed
 * before the session is built, since a stream chain may bind `streamSimple` when it is built.
 */
function inPayloadHook(select: (context: ai.Context) => boolean, hook: () => Promise<void>): void {
	const original = ai.streamSimple;
	let used = false;
	spyOn(ai, "streamSimple").mockImplementation((model, context, options) => {
		if (used || !select(context)) return original(model, context, options);
		used = true;
		return original(model, context, {
			...options,
			onPayload: async (payload, payloadModel, signal) => {
				const replaced = await options?.onPayload?.(payload, payloadModel, signal);
				await hook();
				return replaced;
			},
		});
	});
}

function reply(model: ai.Model, text: string): ai.AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("the ticket rule of a selection commit", () => {
	const openSessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];
	const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;
	const previousNoTitle = Bun.env.PI_NO_TITLE;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		// A provider proxy moves first-party Anthropic requests onto `globalThis.fetch`, where the stub answers them.
		Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
		// No title request beside the turn's: every Anthropic request the stub sees is the main loop's.
		Bun.env.PI_NO_TITLE = "1";
		__resetProxyCache();
	});

	afterEach(async () => {
		agentPauseGate.resume();
		vi.restoreAllMocks();
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await AgentLifecycleManager.global().dispose();
		if (previousProxy === undefined) delete Bun.env.PI_PROXY_ANTHROPIC;
		else Bun.env.PI_PROXY_ANTHROPIC = previousProxy;
		if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = previousNoTitle;
		__resetProxyCache();
	});

	/** A session built as the SDK builds one, on a journal with A's root turn and A's later turn, each answered. */
	async function openSession(tempDir: TempDir): Promise<AgentSession> {
		const model = CLAUDE;
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		const source = authStorage.keys.source.bind(authStorage.keys);
		vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
			provider === "anthropic" ? source(provider, sourceOptions) : undefined,
		);
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		for (const mark of A_WHOLE) {
			manager.appendMessage({ role: "user", content: `${mark} fix the tokenizer`, timestamp: Date.now() });
			manager.appendMessage(reply(model, `I looked at ${mark}.`));
		}
		await manager.flush();
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			sessionManager: manager,
			model,
			settings: Settings.isolated({
				"retry.enabled": false,
				"todo.enabled": false,
				"compaction.enabled": false,
				"providers.cacheWarming": "off",
			}),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		return session;
	}

	// A selection keeps the conversation (its journal, leaf and branch): it moves no transition generation, so the
	// model call a run built before it is sent, and the turn answers. Counted as a transition, the call is refused.
	it("a selection committed while a run's model call waits to be sent leaves the call's ticket valid", async () => {
		using tempDir = TempDir.createSync("@omp-selection-ticket-");
		// The hook runs inside the session's own call: it reads the session the row opens below.
		const live: { session?: AgentSession } = {};
		let selected: SelectionOutcome | undefined;
		inPayloadHook(
			context => marksIn(context.messages).includes(C_TEXT),
			async () => {
				selected = await live.session?.select({ effort: { kind: "set", level: ThinkingLevel.High } });
			},
		);
		const session = await openSession(tempDir);
		live.session = session;
		const sent = stubAnthropic();

		const outcome = await bounded(outcomeOf(session.prompt(`${C_TEXT} next step`)), 15_000);
		const last = session.messages.at(-1);
		expect({
			selected: selected?.kind,
			outcome: outcome.slice(0, 4),
			error: last?.role === "assistant" && last.stopReason === "error" ? last.errorMessage : undefined,
			sent: sent.length,
			configured: session.configuredThinkingLevel(),
		}).toEqual({ selected: "committed", outcome: "ran:", error: undefined, sent: 1, configured: ThinkingLevel.High });
	});
});
