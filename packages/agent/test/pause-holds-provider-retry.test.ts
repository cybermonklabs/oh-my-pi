import { afterEach, describe, expect, it } from "bun:test";
import { agentLoop, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import { type FetchImpl, type Message, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createUserMessage } from "./helpers";

const model: Model<"openai-completions"> = buildModel({
	id: "pause-retry-model",
	name: "Pause Retry Model",
	api: "openai-completions",
	provider: "llama.cpp",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 1024,
});

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

/** A Chat Completions stream that answers `text` and stops. */
function completionStream(text: string): Response {
	const chunk = (delta: object, finish: string | null, extra: object = {}) => ({
		id: "chatcmpl-1",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta, finish_reason: finish }],
		...extra,
	});
	const chunks = [
		chunk({ role: "assistant", content: text }, null),
		chunk({}, "stop", { usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }),
	];
	const body = `${chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** The first attempt fails with a retryable 503 while /pause is engaged; every later attempt answers. */
function pausingFetch(): { fetch: FetchImpl; attempts: () => number } {
	let attempts = 0;
	const fetch: FetchImpl = async () => {
		attempts++;
		if (attempts > 1) return completionStream("Done.");
		agentPauseGate.pause();
		return new Response("overloaded", { status: 503, headers: { "retry-after": "0" } });
	};
	return { fetch, attempts: () => attempts };
}

interface GateWait {
	/** Resolves when a held request parks on the gate, the one point where a request waits for resume. */
	parked: Promise<void>;
	restore(): void;
}

function observeGateWait(): GateWait {
	const parked = Promise.withResolvers<void>();
	const originalWait = agentPauseGate.waitUntilResumed;
	agentPauseGate.waitUntilResumed = (signal?: AbortSignal) => {
		parked.resolve();
		return originalWait.call(agentPauseGate, signal);
	};
	return {
		parked: parked.promise,
		restore() {
			agentPauseGate.waitUntilResumed = originalWait;
		},
	};
}

function runLoop(fetch: FetchImpl, signal?: AbortSignal): Promise<AgentMessage[]> {
	return agentLoop(
		[createUserMessage("hi")],
		{ systemPrompt: ["Test"], messages: [], tools: [] },
		{ model, convertToLlm: identityConverter },
		signal,
		(target, context, options) =>
			streamSimple(target, context, { ...options, apiKey: "test-key", fetch, maxRetryDelayMs: 10 }),
	).result();
}

describe("/pause and a provider's retry of a failed request", () => {
	let wait: GateWait | undefined;

	afterEach(() => {
		wait?.restore();
		// The gate is process-global: never leave it engaged for later tests.
		agentPauseGate.resume();
	});

	it("holds the retry until resume", async () => {
		wait = observeGateWait();
		const { fetch, attempts } = pausingFetch();
		const run = runLoop(fetch);
		// Without the hold the retry goes out at once and the run ends without parking.
		await Promise.race([wait.parked, run.catch(() => undefined)]);
		expect(attempts()).toBe(1);

		agentPauseGate.resume();
		expect((await run).at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(attempts()).toBe(2);
	});

	it("drops a held retry when the run aborts, without sending it", async () => {
		wait = observeGateWait();
		const { fetch, attempts } = pausingFetch();
		const controller = new AbortController();
		const run = runLoop(fetch, controller.signal);
		await Promise.race([wait.parked, run.catch(() => undefined)]);
		controller.abort("user interrupt");

		expect((await run).at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(attempts()).toBe(1);
		expect(agentPauseGate.paused).toBe(true); // aborting one run never resumes the process
	});
});
