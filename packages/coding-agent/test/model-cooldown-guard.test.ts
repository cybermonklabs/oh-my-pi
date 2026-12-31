/**
 * No request of a session goes to a route that cools, whichever caller makes it. Every call here passes pi-ai's real
 * `stream` and `streamSimple`; a provider hook stands in for the providers and records what reaches them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, agentPauseGate, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, completeSimple, type Context, type Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { SelectorCooldownDetail } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import {
	bundled,
	FLASH,
	MINI,
	type SessionOptions,
	SONNET,
	retrySettings,
	sel,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
const PROVIDERS = ["anthropic", "openai", "google"];
const TEN_MINUTES = 10 * 60_000;
const QUESTION: Context = { messages: [{ role: "user", content: "Is it done?", timestamp: 0 }] };

/** A reply each caller can use: a title, a summary, a handoff document. */
const ANSWER: MockResponse = { content: ["<title>Fix the parser</title>\n\n## Goal\nFix the parser"] };

/** Selectors of the requests that reached a provider, in order. */
let sent: string[];
let contexts: Context[];

beforeEach(() => {
	sent = [];
	contexts = [];
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("This test has no network"));
	const mock = createMockModel();
	for (const provider of PROVIDERS) {
		h.registry.registerProvider(provider, {
			stream: (model, context, options) => {
				sent.push(sel(model));
				contexts.push(context);
				mock.push(ANSWER);
				return mock.stream(model, context, options);
			},
		});
	}
});
afterEach(async () => {
	agentPauseGate.resume();
	for (const provider of PROVIDERS) h.registry.unregisterProvider(provider);
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

function cool(selector: string, detail: SelectorCooldownDetail = {}): void {
	h.registry.suppressSelector(selector, Date.now() + TEN_MINUTES, { cause: "rate limit", ...detail });
}

interface Setup {
	model?: string;
	chains?: readonly string[];
	settings?: Record<string, unknown>;
	roles?: Record<string, string>;
	tools?: AgentTool[];
	session?: Partial<SessionOptions>;
}

/** A session on `model` with two exchanges behind it, whose requests go through pi-ai. */
function open({ model = SONNET, chains, settings, roles, tools = [], session }: Setup = {}): AgentSession {
	const sessionManager = SessionManager.inMemory();
	for (const text of ["Read the parser", "Fix the parser"]) {
		sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		sessionManager.appendMessage(reply(bundled(model), "It reads tokens one by one. ".repeat(40)));
	}
	return h.session({
		agent: new Agent({
			getApiKey: target => `${target.provider}-test-key`,
			convertToLlm,
			initialState: {
				model: bundled(model),
				systemPrompt: ["Test"],
				tools,
				messages: sessionManager.buildSessionContext().messages,
			},
		}),
		settings: retrySettings(
			{
				"compaction.keepRecentTokens": 1,
				...(chains && { "retry.fallbackChains": { default: chains } }),
				...settings,
			},
			{ default: model, ...roles },
		),
		sessionManager,
		...session,
	});
}

function reply(model: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 1_000,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_010,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** The direct call of an extension: pi-ai's own function with a model of the registry. */
const ask = (selector: string) => completeSimple(bundled(selector), QUESTION, { apiKey: "test-key" });

const btw = (session: AgentSession) => session.runEphemeralTurn({ promptText: "Why?", purpose: "btw" });

/** Runs a prompt, then waits until the advisor's review of it ended or failed. */
async function reviewed(session: AgentSession, prompt = "Go on"): Promise<void> {
	const settled = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "advisor_yielded" || (event.type === "notice" && event.source === "advisor"))
			settled.resolve();
	});
	await turn(session, prompt);
	await withTimeout(settled.promise, 10_000, "The advisor neither ended nor failed");
}

interface Caller {
	name: string;
	setup?: Setup;
	call(session: AgentSession): Promise<unknown>;
}

const callers: Caller[] = [
	{ name: "a run", call: session => turn(session, "Go on") },
	{
		name: "a title",
		setup: { roles: { tiny: SONNET } },
		call: session => session.generateTitle("Fix the login bug of the parser"),
	},
	{ name: "a side turn (/btw)", call: btw },
	{
		name: "a compaction",
		setup: { settings: { "compaction.methodOrder": ["soft"] } },
		call: session => session.compact(),
	},
	{
		name: "a handoff",
		call: session => session.compact(undefined, { mode: "handoff" }),
	},
	{
		name: "a branch summary",
		call: session => session.navigateTree(session.sessionManager.getEntries()[0]!.id, { summarize: true }),
	},
	{
		name: "a judge",
		call: session =>
			resolveJudge({
				settings: session.settings,
				registry: h.registry,
				sessionModel: session.model,
				purpose: "test",
				leadModel: SONNET,
			}).judge({
				state: "The parser reads tokens.",
				questions: { done: { type: "noul", instructions: "Is it done?" } },
			}),
	},
	{
		name: "an advisor",
		setup: {
			model: MINI,
			roles: { advisor: SONNET },
			session: { advisorTools: fixedAdvisorTools() },
		},
		call: session => {
			session.setAdvisorEnabled(true);
			return reviewed(session);
		},
	},
	{
		name: "a subagent",
		call: () =>
			runSubprocess({
				cwd: h.tempDir.path(),
				agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
				task: "Review the change",
				index: 0,
				id: "Reviewer",
				modelOverride: SONNET,
				authStorage: h.authStorage,
				modelRegistry: h.registry,
				settings: retrySettings({ "task.agentIdleTtlMs": 0, "advisor.enabled": false }),
				sessionFile: path.join(h.tempDir.path(), "reviewer.jsonl"),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			}),
	},
	{ name: "an extension's completeSimple", call: () => ask(SONNET) },
];

describe("while a route cools until an end the provider stated", () => {
	it.each(callers)("$name sends it nothing", async ({ setup, call }) => {
		const session = open(setup);
		cool(SONNET);
		await call(session).catch(() => {});
		expect(sent).not.toContain(SONNET);
	});

	it.each(callers)("$name asks it otherwise (control)", async ({ setup, call }) => {
		const session = open(setup);
		await call(session).catch(() => {});
		expect(sent).toContain(SONNET);
	});
});

/** Resolves once a request waits for the end of a process pause. */
function parksOnPause(): Promise<void> {
	const parked = Promise.withResolvers<void>();
	const wait = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
	vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
		parked.resolve();
		return wait(signal);
	});
	return parked.promise;
}

describe("when a route starts to cool while a process pause holds the request", () => {
	// A pause does not hold the direct call of an extension.
	it.each(callers.filter(({ name }) => name !== "an extension's completeSimple"))(
		"$name sends it nothing after the pause",
		async ({ setup, call }) => {
			const session = open(setup);
			const parked = parksOnPause();
			agentPauseGate.pause();
			const done = call(session).catch(() => {});
			await parked;
			cool(SONNET);
			agentPauseGate.resume();
			await done;
			expect(sent).not.toContain(SONNET);
		},
	);

	it.each(["before its run starts", "once its run has a route"])(
		"a task paused %s goes to a fallback that can serve, as one prompt",
		async paused => {
			const session = open({ chains: [MINI] });
			const ends: unknown[] = [];
			session.subscribe(event => {
				if (event.type === "agent_end") ends.push(event.stop);
			});
			const parked = parksOnPause();
			if (paused === "before its run starts") agentPauseGate.pause();
			else {
				const remove = session.agent.addBeforeModelCall(() => {
					remove();
					agentPauseGate.pause();
				});
			}
			const done = turn(session, "Go on");
			await parked;
			cool(SONNET);
			agentPauseGate.resume();
			await done;
			expect(sent).toEqual([MINI]);
			expect(ends).toEqual([undefined]);
			expect(JSON.stringify(session.messages)).not.toContain("is cooling");
			expect(contexts[0]!.messages.filter(message => JSON.stringify(message).includes("Go on"))).toHaveLength(1);
		},
	);

	it("and a request whose route does not cool goes out after it (control)", async () => {
		const session = open();
		const parked = parksOnPause();
		agentPauseGate.pause();
		const done = btw(session);
		await parked;
		expect(sent).toEqual([]);
		agentPauseGate.resume();
		await done;
		expect(sent).toEqual([SONNET]);
	});
});

/** From here on `selector` has no key, though its provider still counts as configured. */
function loseKey(selector: string): void {
	const getApiKey = h.registry.getApiKey.bind(h.registry);
	vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, sessionId, options) =>
		sel(model) === selector ? undefined : getApiKey(model, sessionId, options),
	);
}

describe("a side request asks what the router would answer a run", () => {
	const GUESS = { estimated: true } as const;

	it.each([
		{ state: "a record only walks read", detail: { walkOnly: true } as const, chains: [MINI], goes: true },
		{ state: "a guess, and no other model", detail: GUESS, chains: [], goes: true },
		{ state: "a guess, and a fallback that can serve", detail: GUESS, chains: [MINI], goes: false },
		{ state: "a guess, and a fallback without a key", detail: GUESS, chains: [MINI], keyless: true, goes: false },
	])("with $state", async ({ detail, chains, keyless, goes }) => {
		const session = open({ chains });
		if (keyless) loseKey(MINI);
		cool(SONNET, detail);
		await btw(session).catch(() => {});
		expect(sent).toEqual(goes ? [SONNET] : []);
	});

	it("and a guess holds it to a model the session does not ask for", async () => {
		const session = open({ model: MINI, roles: { tiny: SONNET } });
		cool(SONNET, GUESS);
		await session.generateTitle("Fix the login bug of the parser");
		expect(sent).toEqual([MINI]);
	});

	it("for its own session: one with another model beside it holds nothing of a session without", async () => {
		const alone = open();
		open({ model: MINI });
		cool(SONNET, GUESS);
		await btw(alone);
		await alone.generateTitle("Fix the login bug of the parser");
		expect(sent).toEqual([SONNET, SONNET]);
	});

	it("and never holds a run the router let through", async () => {
		const session = open({ chains: [MINI] });
		loseKey(MINI);
		cool(SONNET, GUESS);
		await turn(session, "Go on");
		expect(sent).toEqual([SONNET]);
	});

	it("until the session is disposed", async () => {
		const session = open({ chains: [MINI] });
		cool(SONNET);
		await ask(SONNET);
		expect(sent).toEqual([]);
		await session.dispose();
		await ask(SONNET);
		expect(sent).toEqual([SONNET]);
	});
});

describe("a held call", () => {
	it.each(["rate limit", "usage limit", "overloaded", "content refused"])(
		"names the route, its end and its cause (%s), and is no failure of the provider",
		async cause => {
			open();
			cool(SONNET, { cause });
			const { untilMs } = h.registry.selectorSuppression(SONNET)!;
			const held = await ask(SONNET);
			expect(held).toMatchObject({ stopReason: "error", content: [], heldByModelCallGuard: true });
			for (const part of [SONNET, new Date(untilMs).toISOString(), cause]) expect(held.errorMessage).toContain(part);
			expect(AIError.classifyMessage(held)).toBe(0);
		},
	);

	/** A session on MINI that SONNET, which cools after a usage limit, advises. */
	function advised(chain?: string[]) {
		const session = open({
			model: MINI,
			roles: { advisor: SONNET },
			settings: { "retry.fallbackChains": chain ? { advisor: chain } : {} },
			session: { advisorTools: fixedAdvisorTools() },
		});
		session.setAdvisorEnabled(true);
		const markReached = vi.spyOn(h.authStorage.limits, "markReached");
		cool(SONNET, { cause: "usage limit" });
		const { untilMs } = h.registry.selectorSuppression(SONNET)!;
		return { session, markReached, untilMs };
	}

	it("of an advisor without a fallback keeps its update for the review after the cooldown", async () => {
		const { session, markReached, untilMs } = advised();
		await reviewed(session, "First update");
		expect(sent).toEqual([MINI]);
		expect(markReached).not.toHaveBeenCalled();
		expect(h.registry.selectorSuppression(SONNET)?.untilMs).toBe(untilMs);

		vi.spyOn(Date, "now").mockReturnValue(untilMs + 1);
		await reviewed(session, "Second update");
		expect(sent).toEqual([MINI, MINI, SONNET]);
		const review = JSON.stringify(contexts.at(-1)!.messages);
		expect(review).toContain("First update");
		expect(review).toContain("Second update");
		expect(review.indexOf("First update")).toBeLessThan(review.indexOf("Second update"));
	});

	it("of an advisor with a fallback goes to it, and records no failure", async () => {
		const { session, markReached, untilMs } = advised([FLASH]);
		await reviewed(session, "First update");
		expect(sent).toEqual([MINI, FLASH]);
		expect(markReached).not.toHaveBeenCalled();
		expect(h.registry.selectorSuppression(SONNET)?.untilMs).toBe(untilMs);
	});
});
