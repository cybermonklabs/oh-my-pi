/**
 * Session recovery owns the wait after a Chat Completions rate limit, at
 * either gateway priority.
 *
 * The model gateway answers a Chat request it cannot serve with a 429 on the
 * status line that carries the provider's wait (`retry-after`) and
 * `x-should-retry: false`. The gateway puts a call in its normal or high class
 * from the virtual key's team; the client sends nothing else that differs, so
 * each case runs once with a normal key and once with a high key. In each
 * case the session decides: it waits what the response asked for and reports
 * the retry (`auto_retry_start`), refuses a wait above `retry.maxDelayMs`
 * (310 s here, the cap the gateway's signed client ran with) or moves to the
 * fallback model, and sends nothing more when retry is off. A resend from a
 * layer below the session after a fixed 500 ms does none of these.
 *
 * The session is the SDK's own (`createAgentSession`), talking HTTP to a local
 * server; its waits advance a fake clock instead of sleeping.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

type AutoRetryStartEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;
type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

// Each case builds a full SDK session; at a load average near 3,300 that alone passed bun's 5 s default.
setDefaultTimeout(30_000);
// Real time a faked scheduler wait of a second or more takes to resolve (see runTurn).
const LONG_WAIT_REAL_MS = 500;

const PROVIDER = "chat-gateway-fixture";
const PRIMARY = "chat-primary";
const FALLBACK = "chat-fallback";
const CAP_MS = 310_000;

// One virtual key per gateway class; the gateway reads the class from the key's team.
const PRIORITIES = [
	["normal", "sk-fixture-normal"],
	["high", "sk-fixture-high"],
] as const;

// The body LiteLLM's OpenAI routes answer a provider's rate limit with.
const GATEWAY_429_BODY = JSON.stringify({
	error: {
		message:
			"litellm.RateLimitError: RateLimitError: OpenAIException - Rate limit reached for requests. Received Model Group=chat-primary\nAvailable Model Group Fallbacks=None",
		type: "throttling_error",
		param: null,
		code: "429",
	},
});

function gateway429(retryAfterSeconds: number): Response {
	return new Response(GATEWAY_429_BODY, {
		status: 429,
		headers: {
			"content-type": "application/json",
			"retry-after": String(retryAfterSeconds),
			"x-should-retry": "false",
		},
	});
}

function servedReply(model: string): Response {
	const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
		JSON.stringify({
			id: `chatcmpl-${model}`,
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		});
	const frames = [chunk({ role: "assistant", content: `served by ${model}` }, null), chunk({}, "stop"), "[DONE]"];
	return new Response(frames.map(frame => `data: ${frame}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

interface Fixture {
	/** Requests the server received, per model id, in order. */
	requests: string[];
	/** The bearer each request carried. */
	keys: string[];
	retryStarts: AutoRetryStartEvent[];
	retryEnds: AutoRetryEndEvent[];
	/** Every scheduler wait in the turn, the transport's and the provider's included. */
	waits: number[];
	/** Requests, retry announcements and scheduler waits, in the order they happened. */
	timeline: string[];
	last: AssistantMessage;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

/** One prompt to the primary through the SDK's session; `respond` answers the primary's `n`th request. */
async function runTurn(
	apiKey: string,
	respond: (requestNumber: number) => Response,
	settings: Record<string, unknown>,
): Promise<Fixture> {
	const requests: string[] = [];
	const keys: string[] = [];
	const timeline: string[] = [];
	let pendingWaits = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			requests.push(body.model);
			timeline.push(pendingWaits > 0 ? `request ${body.model} during a wait` : `request ${body.model}`);
			keys.push(request.headers.get("authorization") ?? "");
			if (body.model !== PRIMARY) return servedReply(body.model);
			return respond(requests.filter(model => model === PRIMARY).length);
		},
	});
	cleanups.push(() => server.stop(true));

	const root = TempDir.createSync("@pi-chat-rate-limit-pacing-");
	cleanups.push(() => root.removeSync());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(PROVIDER, apiKey);
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
		cacheDbPath: root.join("models.db"),
	});
	const modelSpec = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4_096,
	});
	modelRegistry.registerProvider(PROVIDER, {
		api: "openai-completions",
		apiKey,
		baseUrl: `${server.url.origin}/v1`,
		models: [modelSpec(PRIMARY), modelSpec(FALLBACK)],
	});
	const primary = modelRegistry.find(PROVIDER, PRIMARY) as Model | undefined;
	if (!primary) throw new Error("Expected the fixture's primary model");

	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry,
		model: primary,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"retry.maxDelayMs": CAP_MS,
			...settings,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		toolNames: [],
		cacheWarming: false,
	});
	cleanups.push(() => session.dispose());

	const retryStarts: AutoRetryStartEvent[] = [];
	const retryEnds: AutoRetryEndEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") {
			retryStarts.push(event);
			timeline.push(`auto_retry_start ${event.delayMs}`);
		}
		if (event.type === "auto_retry_end") retryEnds.push(event);
	});
	const waitSpy = mockSchedulerWaitWithClock();
	const advanceClock = waitSpy.getMockImplementation();
	waitSpy.mockImplementation(async (delayMs, options) => {
		pendingWaits++;
		try {
			await advanceClock?.(delayMs, options);
			// The fake clock moves at once. A long wait also takes real time, so a request sent without
			// awaiting it reaches the server while it is pending, and the timeline marks that request.
			if (delayMs >= 1_000) await Bun.sleep(LONG_WAIT_REAL_MS);
		} finally {
			pendingWaits--;
		}
		timeline.push(`wait ${delayMs}`);
	});
	await session.prompt("Summarize the repository");
	await session.waitForIdle();
	const last = session.agent.state.messages.at(-1);
	if (last?.role !== "assistant") throw new Error("Expected a trailing assistant message");
	return {
		requests,
		keys,
		retryStarts,
		retryEnds,
		waits: waitSpy.mock.calls.map(call => Number(call[0])),
		timeline,
		last: last as AssistantMessage,
	};
}

function servedText(message: AssistantMessage): string {
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/**
 * The timeline with each run of scheduler waits merged into one total, rounded to whole seconds: the
 * session's long sleep reaches the scheduler as the wait less a sliver, then a 1 ms tick.
 */
function paced(timeline: string[]): string[] {
	const merged: string[] = [];
	let waitedMs: number | undefined;
	const flush = () => {
		if (waitedMs !== undefined) merged.push(`wait ${Math.round(waitedMs / 1_000)} s`);
		waitedMs = undefined;
	};
	for (const entry of timeline) {
		if (entry.startsWith("wait ")) {
			waitedMs = (waitedMs ?? 0) + Number(entry.slice("wait ".length));
			continue;
		}
		flush();
		merged.push(entry);
	}
	flush();
	return merged;
}

const FALLBACK_CHAIN = { "retry.fallbackChains": { [`${PROVIDER}/${PRIMARY}`]: [`${PROVIDER}/${FALLBACK}`] } };

describe.each(PRIORITIES)("Chat Completions rate-limit pacing with a %s-priority key", (_priority, apiKey) => {
	for (const seconds of [4, 61]) {
		it(`waits the ${seconds} s the refusal asked for, reports the retry, then is served`, async () => {
			const fixture = await runTurn(apiKey, n => (n === 1 ? gateway429(seconds) : servedReply(PRIMARY)), {});

			// The retry is announced, the whole wait passes, and only then does the second request leave.
			expect(paced(fixture.timeline)).toEqual([
				`request ${PRIMARY}`,
				`auto_retry_start ${seconds * 1_000}`,
				`wait ${seconds} s`,
				`request ${PRIMARY}`,
			]);
			expect(fixture.retryEnds).toHaveLength(1);
			expect(fixture.retryEnds[0]).toMatchObject({ success: true });
			expect(servedText(fixture.last)).toBe(`served by ${PRIMARY}`);
			expect(new Set(fixture.keys)).toEqual(new Set([`Bearer ${apiKey}`]));
		});
	}

	it("waits a 61 s refusal out on the primary even with a fallback chain", async () => {
		const fixture = await runTurn(apiKey, n => (n === 1 ? gateway429(61) : servedReply(PRIMARY)), FALLBACK_CHAIN);

		// A wait under the cap stays on the model that asked for it; only a wait above the cap walks the chain.
		expect(paced(fixture.timeline)).toEqual([
			`request ${PRIMARY}`,
			"auto_retry_start 61000",
			"wait 61 s",
			`request ${PRIMARY}`,
		]);
		expect(servedText(fixture.last)).toBe(`served by ${PRIMARY}`);
		expect(new Set(fixture.keys)).toEqual(new Set([`Bearer ${apiKey}`]));
	});

	it("refuses a 311 s wait above the 310 s retry.maxDelayMs after one request", async () => {
		const fixture = await runTurn(apiKey, () => gateway429(311), {});

		expect({ requests: fixture.requests, starts: fixture.retryStarts.length, waits: fixture.waits }).toEqual({
			requests: [PRIMARY],
			starts: 0,
			waits: [],
		});
		expect(fixture.retryEnds).toHaveLength(1);
		expect(fixture.retryEnds[0]).toMatchObject({ success: false });
		expect(fixture.retryEnds[0]!.finalError).toContain(
			`Provider requested 311000ms wait, exceeds retry.maxDelayMs (${CAP_MS}ms)`,
		);
		expect(fixture.last.stopReason).toBe("error");
		expect(fixture.last.errorStatus).toBe(429);
		expect(new Set(fixture.keys)).toEqual(new Set([`Bearer ${apiKey}`]));
	});

	it("moves to the fallback model when the 311 s wait is above the cap", async () => {
		const fixture = await runTurn(apiKey, () => gateway429(311), FALLBACK_CHAIN);

		// The chain is walked at once: all the waits before the fallback request add up to less than a second.
		expect(paced(fixture.timeline).filter(entry => entry !== "wait 0 s")).toEqual([
			`request ${PRIMARY}`,
			"auto_retry_start 0",
			`request ${FALLBACK}`,
		]);
		const beforeFallback = fixture.timeline.slice(0, fixture.timeline.indexOf(`request ${FALLBACK}`));
		const waitedMs = beforeFallback
			.filter(entry => entry.startsWith("wait "))
			.reduce((total, entry) => total + Number(entry.slice("wait ".length)), 0);
		expect(waitedMs).toBeLessThan(1_000);
		expect(fixture.waits.filter(ms => ms === 500)).toEqual([]);
		expect(servedText(fixture.last)).toBe(`served by ${FALLBACK}`);
		expect(new Set(fixture.keys)).toEqual(new Set([`Bearer ${apiKey}`]));
	});

	it("sends a refusal once when retry is off", async () => {
		const fixture = await runTurn(apiKey, n => (n === 1 ? gateway429(4) : servedReply(PRIMARY)), {
			"retry.enabled": false,
		});

		expect({ requests: fixture.requests, starts: fixture.retryStarts.length, waits: fixture.waits }).toEqual({
			requests: [PRIMARY],
			starts: 0,
			waits: [],
		});
		expect(fixture.last.stopReason).toBe("error");
		expect(fixture.last.errorStatus).toBe(429);
	});
});
