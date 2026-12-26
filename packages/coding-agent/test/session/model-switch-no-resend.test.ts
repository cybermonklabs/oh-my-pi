/**
 * A model chosen while a run streams serves from the next run: the run in flight keeps its route to its end, and the
 * next prompt serves the chosen model, with the history that model reads, before its run starts. A fallback run hands
 * the task back to the requested model at a turn boundary: the run ends there, and the new run's route hook installs
 * the requested model with the history it reads, after that run's agent_start. When the two models read the session
 * from different compaction boundaries, the new route's first request must send each message of that history once, the
 * earlier reply and tool result included, and the input staged for it once. A refit of the running model (newer
 * metadata of the same route) goes on within the run, and its next request must send the run's reply once too.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`;

/** The turn behind gpt-5.4's remote compaction: Claude reads it, gpt-5.4 reads the compaction instead. */
const FACT = "COMPACTED-FACT: the build target is arm64.";
const FACT_REPLY = "Noted arm64.";
const PROMPT = "Read sample.txt.";
const STEER = "Steer that chooses gpt-5.4 while the run streams.";
/** The prompt of the run after the one the model was chosen in. */
const NEXT = "Go on.";

type Route = "claude" | "gpt";

interface SentRequest {
	url: string;
	body: { model?: string; messages?: Record<string, unknown>[]; input?: Record<string, unknown>[] };
}

/** The request's turns in order: Anthropic messages or Responses input items. */
function turnsOf(request: SentRequest): Record<string, unknown>[] {
	return request.body.messages ?? request.body.input ?? [];
}

/** Every block of `value` and below whose `type` is `type`. */
function blocksOfType(value: unknown, type: string): Record<string, unknown>[] {
	const found: Record<string, unknown>[] = [];
	const visit = (inner: unknown): void => {
		if (Array.isArray(inner)) {
			for (const item of inner) visit(item);
			return;
		}
		if (!inner || typeof inner !== "object") return;
		const record = inner as Record<string, unknown>;
		if (record.type === type) found.push(record);
		for (const child of Object.values(record)) visit(child);
	};
	visit(value);
	return found;
}

/** How many times `text` occurs in the request's turns. */
function copiesOf(request: SentRequest, text: string): number {
	return JSON.stringify(turnsOf(request)).split(text).length - 1;
}

/** The index of the first turn that carries a block of `type`, or -1. */
function turnWith(request: SentRequest, type: string): number {
	return turnsOf(request).findIndex(turn => blocksOfType(turn, type).length > 0);
}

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

/** A session file whose newest compaction is an OpenAI remote compaction: gpt-5.4 reads it, Claude reads behind it. */
async function seedSession(dir: TempDir): Promise<string> {
	const seed = SessionManager.create(dir.path(), dir.join("sessions"));
	seed.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
	const compactedId = seed.appendMessage(gptAssistant(FACT_REPLY));
	const compactionItem = { type: "compaction", encrypted_content: "opaque-native-state" };
	seed.appendCompaction(
		"Remote compaction preserved provider-native history.",
		"Remote compaction",
		compactedId,
		800,
		{
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			},
		},
	);
	seed.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
	seed.appendMessage(gptAssistant("Post-compaction reply."));
	await seed.flush();
	const file = seed.getSessionFile();
	if (!file) throw new Error("Expected a persisted seed session");
	return file;
}

describe("the request after a model switch across a compaction boundary", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	/**
	 * Prompts a session on `start` whose first reply calls `read` and is held open until `whileStreaming` returns; every
	 * later request gets a text reply. With `nextPrompt`, prompts once more after that run; `settings` add to the
	 * session's settings, and `beforePrompt` runs on the registry before the first prompt. Returns every request the
	 * gateway received, in order.
	 */
	async function runWithSwitch(
		start: Route,
		whileStreaming: (session: AgentSession) => Promise<void>,
		options: {
			extensions?: ExtensionFactory[];
			nextPrompt?: string;
			settings?: Record<string, unknown>;
			beforePrompt?: (modelRegistry: ModelRegistry) => void;
		} = {},
	): Promise<SentRequest[]> {
		const { extensions = [], nextPrompt } = options;
		using dir = TempDir.createSync("@pi-model-switch-no-resend-");
		await Bun.write(dir.join("models.yml"), MODELS_YML);
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		const sessionFile = await seedSession(dir);
		const requests: SentRequest[] = [];
		const firstArrived = Promise.withResolvers<void>();
		const firstReleased = Promise.withResolvers<void>();
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = String(input);
				requests.push({ url, body: JSON.parse(requestBodyText(init) ?? "{}") });
				const turn = requests.length;
				if (turn === 1) firstArrived.resolve();
				if (url === `${GATEWAY}/v1/messages`) {
					return turn === 1
						? heldOpen(toolCallAnswer(turn, "read", { path: "sample.txt" }), firstReleased.promise)
						: answer(turn);
				}
				if (url.endsWith("/responses")) {
					return turn === 1
						? heldOpen(
								responsesToolCallAnswer(turn, "read", { i: "Read the sample", path: "sample.txt" }),
								firstReleased.promise,
							)
						: responsesTextAnswer(turn, `seen ${turn}`);
				}
				if (url === `${GATEWAY}/chat/completions`) return openaiAnswer("openai-completions", turn);
				throw new Error(`Unexpected request to ${url}`);
			}),
		);
		cleanups.push(() => spy.mockRestore());
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model =
			start === "gpt" ? modelRegistry.find("openai", "gpt-5.4") : modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error(`Expected the gateway's ${start} model`);
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: await SessionManager.open(sessionFile),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"retry.usageAwareFallback": false,
				...options.settings,
			}),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
			extensions,
		});
		try {
			await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			options.beforePrompt?.(modelRegistry);
			const run = session.prompt(PROMPT);
			await firstArrived.promise;
			await whileStreaming(session);
			firstReleased.resolve();
			await run;
			await session.waitForIdle();
			if (nextPrompt !== undefined) {
				await session.prompt(nextPrompt);
				await session.waitForIdle();
			}
			return requests;
		} finally {
			firstReleased.resolve();
			await session.dispose();
			authStorage.close();
		}
	}

	async function chooseModel(session: AgentSession, route: Route): Promise<void> {
		const model =
			route === "gpt"
				? session.modelRegistry.find("openai", "gpt-5.4")
				: session.modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error(`Expected the gateway's ${route} model`);
		await session.setModel(model);
	}

	/**
	 * The requests of a Claude run whose model was chosen while it streamed, then of the next run: the run kept Claude to
	 * its end, and the next run's first request, on gpt-5.4, sends the compaction gpt-5.4 reads, once and first, and each
	 * turn after it once, the next prompt last.
	 */
	function expectGptReadsTheCompactionOnce(requests: SentRequest[]): SentRequest {
		expect(requests).toHaveLength(3);
		const [first, second, next] = requests as [SentRequest, SentRequest, SentRequest];
		// Preconditions: the run started on Claude, which reads the turn behind the compaction, and kept Claude for the
		// request after the tool result; the next run's first request went to gpt-5.4.
		expect(first.body.model).toBe("claude-opus-5-5");
		expect(copiesOf(first, FACT)).toBe(1);
		expect(second.body.model).toBe("claude-opus-5-5");
		expect(next.body.model).toBe("gpt-5.4");
		expect(turnsOf(next).filter(item => item.type === "compaction")).toHaveLength(1);
		expect(turnsOf(next)[0]?.type).toBe("compaction");
		expect(copiesOf(next, FACT)).toBe(0);
		expect(copiesOf(next, "Post-compaction reply.")).toBe(1);
		expect(copiesOf(next, PROMPT)).toBe(1);
		expect(blocksOfType(turnsOf(next), "function_call")).toHaveLength(1);
		expect(blocksOfType(turnsOf(next), "function_call_output")).toHaveLength(1);
		expect(turnWith(next, "function_call")).toBeLessThan(turnWith(next, "function_call_output"));
		expect(copiesOf(next, "seen 2")).toBe(1);
		expect(copiesOf(next, NEXT)).toBe(1);
		const nextAt = turnsOf(next).findIndex(turn => JSON.stringify(turn).includes(NEXT));
		expect(nextAt).toBe(turnsOf(next).length - 1);
		return next;
	}

	it("a Claude run's /model gpt-5.4 choice: the next run's first request sends gpt-5.4's compaction and each turn once", async () => {
		const requests = await runWithSwitch("claude", session => chooseModel(session, "gpt"), { nextPrompt: NEXT });
		expectGptReadsTheCompactionOnce(requests);
	}, 60_000);

	it("a gpt-5.4 run's /model Claude choice: the next run's first request sends the turn behind the compaction once", async () => {
		const requests = await runWithSwitch("gpt", session => chooseModel(session, "claude"), { nextPrompt: NEXT });
		expect(requests).toHaveLength(3);
		const [first, second, next] = requests as [SentRequest, SentRequest, SentRequest];
		// Preconditions: the run started on gpt-5.4, which reads the compaction, and kept gpt-5.4 for the request after
		// the tool result; the next run's first request went to Claude.
		expect(first.body.model).toBe("gpt-5.4");
		expect(copiesOf(first, FACT)).toBe(0);
		expect(turnsOf(first).filter(item => item.type === "compaction")).toHaveLength(1);
		expect(second.body.model).toBe("gpt-5.4");
		expect(next.body.model).toBe("claude-opus-5-5");
		expect(copiesOf(next, FACT)).toBe(1);
		const replies = turnsOf(next).filter(turn => turn.role === "assistant");
		expect(replies.filter(reply => JSON.stringify(reply).includes(FACT_REPLY))).toHaveLength(1);
		expect(copiesOf(next, "Post-compaction reply.")).toBe(1);
		expect(copiesOf(next, PROMPT)).toBe(1);
		expect(blocksOfType(turnsOf(next), "tool_use")).toHaveLength(1);
		expect(blocksOfType(turnsOf(next), "tool_result")).toHaveLength(1);
		expect(turnWith(next, "tool_use")).toBeLessThan(turnWith(next, "tool_result"));
		expect(copiesOf(next, "seen 2")).toBe(1);
		expect(copiesOf(next, NEXT)).toBe(1);
		const nextAt = turnsOf(next).findIndex(turn => JSON.stringify(turn).includes(NEXT));
		expect(nextAt).toBe(turnsOf(next).length - 1);
	}, 60_000);

	it("a steer whose before_agent_start chooses gpt-5.4: the next run's first request sends the steer once, after the result", async () => {
		const chooseGptOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (!event.prompt.includes(STEER)) return undefined;
				const gpt = ctx.modelRegistry.find("openai", "gpt-5.4");
				if (!gpt) throw new Error("Expected openai/gpt-5.4");
				await pi.setModel(gpt);
				return undefined;
			});
		};
		const requests = await runWithSwitch("claude", session => session.steer(STEER), {
			extensions: [chooseGptOnSteer],
			nextPrompt: NEXT,
		});
		const next = expectGptReadsTheCompactionOnce(requests);
		// Precondition: the Claude run sent the steer once, after the tool result.
		const sent = JSON.stringify(turnsOf(requests[1] as SentRequest));
		expect(copiesOf(requests[1] as SentRequest, STEER)).toBe(1);
		expect(blocksOfType(turnsOf(requests[1] as SentRequest), "tool_result")).toHaveLength(1);
		expect(sent.indexOf(STEER)).toBeGreaterThan(sent.lastIndexOf('"type":"tool_result"'));
		expect(copiesOf(next, STEER)).toBe(1);
		const steerAt = turnsOf(next).findIndex(turn => JSON.stringify(turn).includes(STEER));
		expect(steerAt).toBeGreaterThan(turnWith(next, "function_call_output"));
	}, 60_000);

	// A route other than the requested model's (here a fallback while the requested model cools) hands the task back to
	// the requested model at a turn boundary once that model can serve: the run ends there and a new run's route hook
	// installs it with the history it reads. That run's agent_start comes before its route hook.
	it("a fallback run on gpt-5.4 that returns to Claude in a new run: Claude's first request sends each turn once", async () => {
		const start = Date.now();
		const until = start + 10 * 60_000;
		setSystemTime(new Date(start));
		cleanups.push(() => setSystemTime());
		const requests = await runWithSwitch(
			"claude",
			async () => {
				setSystemTime(new Date(until + 60_000));
			},
			{
				settings: {
					"retry.modelFallback": true,
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["openai/gpt-5.4"] },
				},
				beforePrompt: modelRegistry => modelRegistry.suppressSelector("anthropic/claude-opus-5-5", until),
			},
		);
		expect(requests).toHaveLength(2);
		const [first, next] = requests as [SentRequest, SentRequest];
		// Preconditions: the run served on gpt-5.4, which reads the compaction, while Claude cooled; the request after the
		// tool result went to Claude.
		expect(first.body.model).toBe("gpt-5.4");
		expect(copiesOf(first, FACT)).toBe(0);
		expect(turnsOf(first).filter(item => item.type === "compaction")).toHaveLength(1);
		expect(next.body.model).toBe("claude-opus-5-5");
		expect(copiesOf(next, FACT)).toBe(1);
		const replies = turnsOf(next).filter(turn => turn.role === "assistant");
		expect(replies.filter(reply => JSON.stringify(reply).includes(FACT_REPLY))).toHaveLength(1);
		expect(copiesOf(next, "Post-compaction reply.")).toBe(1);
		expect(copiesOf(next, PROMPT)).toBe(1);
		expect(blocksOfType(turnsOf(next), "tool_use")).toHaveLength(1);
		expect(blocksOfType(turnsOf(next), "tool_result")).toHaveLength(1);
		expect(turnWith(next, "tool_use")).toBeLessThan(turnWith(next, "tool_result"));
		expect(turnWith(next, "tool_result")).toBe(turnsOf(next).length - 1);
	}, 60_000);

	// A refit (`Agent.refitModel`: newer metadata of the run's model, on the same provider, id and upstream routing) goes on
	// within the run, its API included: here the run's next request goes out on chat completions. With usage-aware
	// fallback on, the request's admission also checks the model's usage before it goes out.
	it.each([
		["usage-aware fallback off", false],
		["usage-aware fallback on", true],
	])(
		"a refit that moves a gpt-5.4 run to another API: the run's next request sends its reply once, %s",
		async (_label, usageAware) => {
			const requests = await runWithSwitch(
				"gpt",
				async session => {
					const current = session.model;
					if (!current) throw new Error("Expected the session's model");
					const refitted = { ...current, api: "openai-completions", contextWindow: 300_000 } as typeof current;
					expect(session.agent.refitModel(refitted)).toBe(true);
				},
				{ settings: { "retry.usageAwareFallback": usageAware } },
			);
			expect(requests).toHaveLength(2);
			const [first, next] = requests as [SentRequest, SentRequest];
			// Preconditions: the run's first request went to gpt-5.4 on Responses, its next one on chat completions.
			expect(first.url).toBe(`${GATEWAY}/responses`);
			expect(next.url).toBe(`${GATEWAY}/chat/completions`);
			const turns = turnsOf(next);
			const calls = turns.filter(turn => turn.role === "assistant" && Array.isArray(turn.tool_calls));
			expect(calls).toHaveLength(1);
			expect(turns.filter(turn => turn.role === "tool")).toHaveLength(1);
			expect(turns.at(-1)?.role).toBe("tool");
			expect(copiesOf(next, PROMPT)).toBe(1);
		},
		60_000,
	);
});
