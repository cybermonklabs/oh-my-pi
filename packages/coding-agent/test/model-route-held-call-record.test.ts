/**
 * A run call that /pause holds, and whose route starts to cool meanwhile, ends as a held reply that the session takes
 * back, so the next run sends the turn on a route that can serve. The pause can hold a provider's own resend: then the
 * call's earlier requests went out, and the held reply, which carries them as its provider retries, goes into the
 * session file, once. The real Anthropic provider sends the run's requests to a stand-in endpoint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	bundled,
	MINI,
	retrySettings,
	SONNET,
	sel,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
const TEN_MINUTES = 10 * 60_000;

/** Selectors of the requests that reached a provider, in order. */
let wire: string[];

beforeEach(() => {
	wire = [];
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("This test has no network"));
	const mock = createMockModel();
	h.registry.registerProvider("openai", {
		stream: (model, context, options) => {
			wire.push(sel(model));
			mock.push({ content: ["Done."] });
			return mock.stream(model, context, options);
		},
	});
});
afterEach(() => {
	agentPauseGate.resume();
	h.registry.unregisterProvider("openai");
});

/** Anthropic's endpoint: every request is overloaded, a failure the provider resends; `onRequest` runs first. */
function overloadedEndpoint(onRequest: () => void): FetchImpl {
	return async () => {
		wire.push(SONNET);
		onRequest();
		return new Response(
			JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
			{
				status: 529,
				headers: { "content-type": "application/json", "retry-after": "0" },
			},
		);
	};
}

/** A session on Sonnet with the OpenAI mini model as its fallback, whose run sends Sonnet's requests to `endpoint`. */
function open(endpoint: FetchImpl): { session: AgentSession; sessionManager: SessionManager } {
	const sessionManager = SessionManager.inMemory();
	const agent = new Agent({
		getApiKey: target => `${target.provider}-test-key`,
		convertToLlm,
		initialState: { model: bundled(SONNET), systemPrompt: ["Test"], tools: [], messages: [] },
		// As the SDK's stream function does: the session traces each request of its run, so a reply records the
		// provider's own retries.
		streamFn: (model, context, options) => {
			const request = session.requests.begin(model);
			return streamSimple(model, context, { ...options, ...request.instrument(options ?? {}), fetch: endpoint });
		},
	});
	const session = h.session({
		agent,
		settings: retrySettings({ "retry.fallbackChains": { default: [MINI] } }, { default: SONNET }),
		sessionManager,
	});
	return { session, sessionManager };
}

/** Resolves once a request waits for the end of the pause. */
function parksOnPause(): Promise<void> {
	const parked = Promise.withResolvers<void>();
	const wait = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
	vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
		parked.resolve();
		return wait(signal);
	});
	return parked.promise;
}

/** The held replies in the session file. */
function storedHeldReplies(sessionManager: SessionManager): AssistantMessage[] {
	return sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" && entry.message.heldByModelCallGuard
				? [entry.message]
				: [],
		);
}

describe("a run call /pause held while its route started to cool", () => {
	it("is written to the session file, once, when the pause held the provider's resend", async () => {
		const { session, sessionManager } = open(overloadedEndpoint(() => agentPauseGate.pause()));
		const parked = parksOnPause();
		const done = turn(session, "Go on");
		await parked;
		expect(wire).toEqual([SONNET]);
		h.registry.suppressSelector(SONNET, Date.now() + TEN_MINUTES, { cause: "rate limit" });
		agentPauseGate.resume();
		await done;

		expect(wire).toEqual([SONNET, MINI]);
		const held = storedHeldReplies(sessionManager);
		expect(held).toHaveLength(1);
		expect(held[0]).toMatchObject({
			stopReason: "error",
			content: [],
			providerRetries: [{ attempt: 1, status: 529 }],
		});
		expect(held[0]!.errorMessage).toContain("is cooling");
		// It stays out of the conversation the model gets.
		expect(session.messages.some(message => message.role === "assistant" && message.heldByModelCallGuard)).toBe(
			false,
		);

		await turn(session, "And the tests?");
		expect(wire).toEqual([SONNET, MINI, MINI]);
		expect(storedHeldReplies(sessionManager)).toHaveLength(1);
	});

	it("leaves no entry when the pause held its first request, which sent nothing (control)", async () => {
		const { session, sessionManager } = open(overloadedEndpoint(() => {}));
		const remove = session.agent.addBeforeModelCall(() => {
			remove();
			agentPauseGate.pause();
		});
		const parked = parksOnPause();
		const done = turn(session, "Go on");
		await parked;
		h.registry.suppressSelector(SONNET, Date.now() + TEN_MINUTES, { cause: "rate limit" });
		agentPauseGate.resume();
		await done;

		expect(wire).toEqual([MINI]);
		expect(storedHeldReplies(sessionManager)).toEqual([]);
	});

	// The entry is a record of what went out, not part of the take-back.
	it("takes the reply back and moves to the fallback when the store refuses the entry", async () => {
		const { session, sessionManager } = open(overloadedEndpoint(() => agentPauseGate.pause()));
		const append = sessionManager.appendMessage.bind(sessionManager);
		let refusals = 0;
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			if (message.role === "assistant" && message.heldByModelCallGuard) {
				refusals++;
				throw new Error("the session store refuses this entry");
			}
			return append(message);
		});
		const parked = parksOnPause();
		const done = turn(session, "Go on");
		await parked;
		h.registry.suppressSelector(SONNET, Date.now() + TEN_MINUTES, { cause: "rate limit" });
		agentPauseGate.resume();
		await done;

		expect(wire).toEqual([SONNET, MINI]);
		expect(session.messages.some(message => message.role === "assistant" && message.heldByModelCallGuard)).toBe(
			false,
		);
		expect(refusals).toBe(1);
		expect(storedHeldReplies(sessionManager)).toEqual([]);
	});
});
