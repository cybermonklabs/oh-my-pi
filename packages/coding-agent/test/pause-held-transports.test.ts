/** What `/pause` does to the transports a session or a tool hands its requests to: the held fetch and the warm-ups. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl, ProviderSessionState } from "@oh-my-pi/pi-ai";
import * as connectionPrewarm from "@oh-my-pi/pi-ai/providers/connection-prewarm";
import { prewarmOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import * as requestDebug from "@oh-my-pi/pi-ai/utils/request-debug";
import { resetDispatchOriginsForTesting, transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { codexPrewarmHold, prewarmUnlessPaused } from "@oh-my-pi/pi-coding-agent/session/connection-prewarm";
import { pauseHeldFetch } from "@oh-my-pi/pi-coding-agent/tools/pause-held-fetch";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { observeGateWait } from "./helpers/pause-gate";

const originalWebSocket = globalThis.WebSocket;

afterEach(() => {
	agentPauseGate.resume();
	globalThis.WebSocket = originalWebSocket;
	vi.restoreAllMocks();
	connectionPrewarm.resetConnectionPrewarmForTesting();
	resetDispatchOriginsForTesting();
});

/** One turn of the event loop: every microtask queued before it has run. */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Runs `fn` `depth` microtasks from now. */
function afterMicrotasks(depth: number, fn: () => void): void {
	queueMicrotask(() => (depth <= 1 ? fn() : afterMicrotasks(depth - 1, fn)));
}

/** Deep enough to reach past every microtask between the gate's answer and the send. */
const MAX_DEPTH = 24;

const SPEECH = "https://speech.example.test/v1/audio/speech";

// Speech, transcription, image and video clients take a `fetch` but no `beforeDispatch`.
describe("pauseHeldFetch", () => {
	const model = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
	if (!model) throw new Error("Missing bundled test model: deepinfra/hexgrad/Kokoro-82M");

	/** A held fetch, and the gate's state as each request went out of it. */
	function heldFetch(): { fetch: FetchImpl; sent: boolean[] } {
		const sent: boolean[] = [];
		const fetch = pauseHeldFetch(async () => {
			sent.push(agentPauseGate.paused);
			return new Response("ok");
		}, model);
		return { fetch, sent };
	}

	it("holds a request until the resume", async () => {
		const { fetch, sent } = heldFetch();
		const wait = observeGateWait();
		try {
			agentPauseGate.pause();
			const pending = fetch(SPEECH, { method: "POST" });
			await wait.parked;
			expect(sent).toEqual([]);

			agentPauseGate.resume();
			expect(await (await pending).text()).toBe("ok");
			expect(sent).toEqual([false]);
		} finally {
			wait.restore();
		}
	});

	// What a paid request already made is read while paused, so a long pause loses neither a job nor its output.
	it("holds no read of what an earlier request made", async () => {
		const { fetch, sent } = heldFetch();
		agentPauseGate.pause();
		expect(await (await fetch("https://images.example.test/made.png")).text()).toBe("ok");
		expect(sent).toEqual([true]);
	});

	// Each depth lands the returning pause one microtask further on: a request that a resume let go and a pause then
	// caught again must not go out.
	it("never sends while a pause that returned during the resume is engaged", async () => {
		const { fetch, sent } = heldFetch();
		for (let depth = 1; depth <= MAX_DEPTH; depth++) {
			agentPauseGate.pause();
			const pending = fetch(SPEECH, { method: "POST" });
			agentPauseGate.resume();
			afterMicrotasks(depth, () => agentPauseGate.pause());
			await nextTurn();
			agentPauseGate.resume();
			await pending;
		}
		expect(sent).toEqual(Array.from({ length: MAX_DEPTH }, () => false));
	});

	it("ends the wait, unsent, when the request is cancelled", async () => {
		const { fetch, sent } = heldFetch();
		const abort = new AbortController();
		const reason = new Error("tool cancelled");
		agentPauseGate.pause();
		const pending = fetch(SPEECH, { method: "POST", signal: abort.signal });
		await nextTurn();
		abort.abort(reason);
		await expect(pending).rejects.toBe(reason);
		expect(sent).toEqual([]);
	});
});

describe("a session's connection warm-up under /pause", () => {
	it("is skipped while paused", () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
		const prewarm = vi.spyOn(connectionPrewarm, "prewarmModelConnection").mockResolvedValue(undefined);

		agentPauseGate.pause();
		prewarmUnlessPaused(model);
		expect(prewarm).not.toHaveBeenCalled();

		agentPauseGate.resume();
		prewarmUnlessPaused(model);
		expect(prewarm).toHaveBeenCalledTimes(1);
	});

	it("never reaches the wire when the pause lands while its request is prepared, and leaves the next one free", async () => {
		const model = getBundledModel("openai", "gpt-4o-mini");
		if (!model) throw new Error("Expected bundled openai/gpt-4o-mini");
		// A warm-up goes only to an origin a real request has reached.
		await transportFetch(model, async () => new Response("{}"))("https://api.openai.com/v1/responses", {
			method: "POST",
		});
		const sent: Array<{ method: string | undefined; paused: boolean }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				sent.push({ method: init?.method, paused: agentPauseGate.paused });
				return new Response(null, { status: 204 });
			}),
		);
		// The `PI_REQ_DEBUG` dump awaits the filesystem: the pause lands there, past the check at the start.
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		vi.spyOn(requestDebug, "isRequestDebugEnabled").mockReturnValue(true);
		vi.spyOn(requestDebug, "createFetchRequestDebugSession").mockImplementation(async () => {
			preparing.resolve();
			await prepared.promise;
			return {
				id: 1,
				requestPath: "unused",
				responsePath: "unused",
				openResponseLog: async () => ({ write() {}, async close() {} }),
				wrapResponse: async (response: Response) => response,
			};
		});
		const prewarm = vi.spyOn(connectionPrewarm, "prewarmModelConnection");

		prewarmUnlessPaused(model);
		await preparing.promise;
		agentPauseGate.pause();
		prepared.resolve();
		await prewarm.mock.results[0]?.value;
		expect(sent).toEqual([]);

		agentPauseGate.resume();
		prewarmUnlessPaused(model);
		await prewarm.mock.results[1]?.value;
		expect(sent).toEqual([{ method: "HEAD", paused: false }]);
	});

	it("opens no Codex socket when the pause lands after it began", async () => {
		const sockets: boolean[] = [];
		class FakeWebSocket {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSED = 3;
			readyState = 0;
			onopen?: (event: Event) => void;
			constructor() {
				sockets.push(agentPauseGate.paused);
				queueMicrotask(() => {
					this.readyState = 1;
					this.onopen?.(new Event("open"));
				});
			}
			close() {
				this.readyState = 3;
			}
			send() {}
		}
		// The fixture implements only the socket operations a prewarm uses.
		globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
		const codex = buildModel({
			id: "gpt-5.4-mini",
			name: "GPT-5.4 mini",
			api: "openai-codex-responses",
			provider: "codex-proxy",
			baseUrl: "http://127.0.0.1:2455/backend-api/codex",
			preferWebsockets: true,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272_000,
			maxTokens: 128_000,
		});
		const states = new Map<string, ProviderSessionState>();
		const pending = prewarmOpenAICodexResponses(codex, {
			apiKey: "fake",
			sessionId: "prewarm-pause",
			providerSessionState: states,
			beforeDispatch: codexPrewarmHold,
		});
		// The prewarm awaits its attestation before it connects: the pause lands there.
		agentPauseGate.pause();
		await pending.catch(() => undefined);
		for (const state of states.values()) state.close?.();
		expect(sockets).toEqual([]);
	});
});
