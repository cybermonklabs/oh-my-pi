/**
 * A gateway answers a request it cannot serve now with a 429 that carries `x-should-retry: false` and mostly states
 * its wait (`retry-after`): no replay before that wait. A turn whose model has no fallback waits it out and is
 * served; a turn with a chain goes on to the next model at once. A limit can also cut a reply that has begun: its
 * visible text stays, and the answer goes on from there.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const PROVIDER = "gateway-fixture";
const PRIMARY = "gateway-primary";
const FALLBACK = "gateway-fallback";
const CHAIN = { "retry.fallbackChains": { [`${PROVIDER}/${PRIMARY}`]: [`${PROVIDER}/${FALLBACK}`] } };
const APIS = ["anthropic-messages", "openai-responses", "openai-completions"] as const;
type Api = (typeof APIS)[number];

function refusal(status: number, retryAfterSeconds?: number): Response {
	return Response.json(
		{ error: { message: "litellm.RateLimitError: Rate limit reached for requests.", type: "throttling_error" } },
		{
			status,
			headers: {
				"x-should-retry": "false",
				...(retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) }),
			},
		},
	);
}

const sse = (events: { type: string }[]): string =>
	events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const REPLIES: Record<Api, (model: string, text: string) => string> = {
	"anthropic-messages": (model, text) =>
		sse([
			{
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					content: [],
					model,
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			} as { type: string },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as { type: string },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as { type: string },
			{ type: "content_block_stop", index: 0 } as { type: string },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 1 },
			} as { type: string },
			{ type: "message_stop" },
		]),
	"openai-responses": (model, text) => {
		const item = {
			type: "message",
			id: "msg_1",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text, annotations: [] }],
		};
		const response = { id: "resp_1", object: "response", model, status: "completed", output: [item] };
		return sse([
			{ type: "response.created", response: { ...response, status: "in_progress", output: [] } } as { type: string },
			{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } } as { type: string },
			{
				type: "response.output_text.delta",
				output_index: 0,
				content_index: 0,
				item_id: "msg_1",
				delta: text,
			} as { type: string },
			{ type: "response.output_item.done", output_index: 0, item } as { type: string },
			{
				type: "response.completed",
				response: { ...response, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
			} as { type: string },
		]);
	},
	"openai-completions": (model, text) => {
		const chunk = (delta: Record<string, unknown>, finish_reason: string | null) =>
			`data: ${JSON.stringify({ id: "chatcmpl_1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		return `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
	},
};

/** The frame each API reports a rate limit with once its stream has begun. */
const LIMIT_FRAMES: Record<Api, string> = {
	"anthropic-messages": `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your rate limit" } })}\n\n`,
	"openai-responses": `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_1", object: "response", status: "failed", output: [], error: { code: "rate_limit_exceeded", message: "Rate limit reached for requests" } } })}\n\n`,
	"openai-completions": `data: ${JSON.stringify({ error: { message: "Rate limit reached for requests", type: "rate_limit_error", code: 429 } })}\n\n`,
};

/** A reply of `model` that shows `text` and is then cut by a rate limit. */
function cutReply(api: Api, model: string, text: string): Response {
	const whole = REPLIES[api](model, text);
	const end = whole.indexOf("\n\n", whole.indexOf(text)) + 2;
	return new Response(whole.slice(0, end) + LIMIT_FRAMES[api], { headers: { "content-type": "text/event-stream" } });
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

/** One prompt to the primary; `answer` refuses its `n`th request, or serves it when it returns undefined. */
async function runTurn(api: Api, answer: (n: number) => Response | undefined, settings: Record<string, unknown> = {}) {
	const requests: string[] = [];
	const bodies: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = await request.text();
			bodies.push(body);
			const { model } = JSON.parse(body) as { model: string };
			requests.push(model);
			const refused = model === PRIMARY ? answer(requests.filter(asked => asked === PRIMARY).length) : undefined;
			return (
				refused ??
				new Response(REPLIES[api](model, `served by ${model}`), {
					headers: { "content-type": "text/event-stream" },
				})
			);
		},
	});
	cleanups.push(() => server.stop(true));
	const root = TempDir.createSync("@pi-gateway-rate-limit-wait-");
	cleanups.push(() => root.removeSync());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(PROVIDER, "sk-fixture");
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
		cacheDbPath: root.join("models.db"),
	});
	const spec = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4_096,
	});
	modelRegistry.registerProvider(PROVIDER, {
		api,
		apiKey: "sk-fixture",
		baseUrl: api === "anthropic-messages" ? server.url.origin : `${server.url.origin}/v1`,
		models: [spec(PRIMARY), spec(FALLBACK)],
	});
	const model = modelRegistry.find(PROVIDER, PRIMARY);
	if (!model) throw new Error("Expected the fixture's primary model");
	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry,
		model,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"retry.maxDelayMs": 310_000,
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
		cacheWarming: "off",
	});
	cleanups.push(() => session.dispose());
	const announced: number[] = [];
	const ends: Extract<AgentSessionEvent, { type: "auto_retry_end" }>[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") announced.push(event.delayMs);
		if (event.type === "auto_retry_end") ends.push(event);
	});
	const waits = mockSchedulerWaitWithClock();
	await session.prompt("Summarize the repository");
	await session.waitForIdle();
	const last = session.agent.state.messages.at(-1) as AssistantMessage;
	const replies = session.agent.state.messages.filter(message => message.role === "assistant") as AssistantMessage[];
	return {
		requests,
		bodies,
		texts: replies.map(reply => reply.content.map(block => (block.type === "text" ? block.text : "")).join("")),
		announced,
		ends,
		waitedSeconds: Math.round(waits.mock.calls.reduce((total, call) => total + Number(call[0]), 0) / 1_000),
		stopReason: last.stopReason,
		text: last.content.map(block => (block.type === "text" ? block.text : "")).join(""),
	};
}

describe.each(APIS)("a gateway's rate limit with x-should-retry: false on %s", api => {
	for (const seconds of [4, 61]) {
		it(`waits the stated ${seconds} s and is served by the same model when no other can serve`, async () => {
			const turn = await runTurn(api, n => (n === 1 ? refusal(429, seconds) : undefined));
			expect(turn).toMatchObject({
				requests: [PRIMARY, PRIMARY],
				announced: [seconds * 1_000],
				waitedSeconds: seconds,
				text: `served by ${PRIMARY}`,
			});
			expect(turn.ends).toMatchObject([{ success: true }]);
		});
	}

	it("ends once the session's own retries are spent", async () => {
		const turn = await runTurn(api, () => refusal(429, 4), { "retry.maxRetries": 2 });
		expect(turn).toMatchObject({ requests: [PRIMARY, PRIMARY, PRIMARY], waitedSeconds: 8, stopReason: "error" });
		expect(turn.ends).toMatchObject([{ success: false }]);
	});

	it("goes to the next model of a chain at once", async () => {
		const turn = await runTurn(api, () => refusal(429, 61), CHAIN);
		expect(turn).toMatchObject({
			requests: [PRIMARY, FALLBACK],
			waitedSeconds: 0,
			text: `served by ${FALLBACK}`,
		});
	});

	it("sends nothing more after a wait above retry.maxDelayMs", async () => {
		const turn = await runTurn(api, () => refusal(429, 311));
		expect(turn).toMatchObject({ requests: [PRIMARY], announced: [], waitedSeconds: 0, stopReason: "error" });
		expect(turn.ends[0]?.finalError).toContain("exceeds retry.maxDelayMs (310000ms)");
	});

	it.each([
		["states no wait", undefined],
		["states a wait of 0 s", 0],
		["states a time that has passed", -5],
	])("waits the usual window of a limit that %s", async (_name, seconds) => {
		const turn = await runTurn(api, n => (n === 1 ? refusal(429, seconds) : undefined));
		expect(turn).toMatchObject({
			requests: [PRIMARY, PRIMARY],
			announced: [30_000],
			waitedSeconds: 30,
			text: `served by ${PRIMARY}`,
		});
	});

	it("sends no replay of a server error", async () => {
		const turn = await runTurn(api, () => refusal(503, 4));
		expect(turn).toMatchObject({ requests: [PRIMARY], announced: [], waitedSeconds: 0, stopReason: "error" });
	});
});

describe.each(APIS)("a rate limit that cuts a reply after its text rendered on %s", api => {
	const BEGUN = "The repository holds three";

	it("keeps the text, waits and goes on from there on the same model", async () => {
		const turn = await runTurn(api, n => (n === 1 ? cutReply(api, PRIMARY, BEGUN) : undefined));
		expect(turn).toMatchObject({
			requests: [PRIMARY, PRIMARY],
			texts: [BEGUN, `served by ${PRIMARY}`],
			stopReason: "stop",
		});
		expect(turn.waitedSeconds).toBeGreaterThan(0);
		expect(turn.ends).toMatchObject([{ success: true }]);
		// The second request carries what the user has seen, then the request to go on from there.
		const begun = turn.bodies[1]!.indexOf(BEGUN);
		expect(begun).toBeGreaterThan(-1);
		expect(turn.bodies[1]!.indexOf("Continue exactly where it stopped")).toBeGreaterThan(begun);
	});

	it("lets the next model of a chain go on from there", async () => {
		const turn = await runTurn(api, () => cutReply(api, PRIMARY, BEGUN), CHAIN);
		expect(turn).toMatchObject({
			requests: [PRIMARY, FALLBACK],
			texts: [BEGUN, `served by ${FALLBACK}`],
			stopReason: "stop",
		});
	});

	it("ends with what was shown once the session's own retries are spent, or when retry is off", async () => {
		const spent = await runTurn(api, () => cutReply(api, PRIMARY, BEGUN), { "retry.maxRetries": 1 });
		expect(spent).toMatchObject({ requests: [PRIMARY, PRIMARY], texts: [BEGUN, BEGUN], stopReason: "error" });
		vi.restoreAllMocks();
		const off = await runTurn(api, () => cutReply(api, PRIMARY, BEGUN), { "retry.enabled": false });
		expect(off).toMatchObject({ requests: [PRIMARY], texts: [BEGUN], stopReason: "error" });
	});
});
