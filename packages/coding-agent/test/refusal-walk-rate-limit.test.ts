/**
 * Two behaviours of one side caller's candidate walk, together (the per-request refusal walk and the side-caller
 * 429 fast-fail):
 * - OpenAI's `cyber_policy` refusal ends the request it answers, and that request's own walk skips its other
 *   OpenAI and unknown-family candidates (`refusal-walk.ts`);
 * - a candidate with a usable later candidate hands a 429 on after one request; the last usable candidate keeps
 *   its provider retries.
 * A candidate the walk skips is no later usable candidate, so the last one the refusal leaves keeps its retries;
 * and the fast-fail still runs inside a refused request's walk. Callers: the title generator and auto-compaction's
 * summary walk (the stdio gateway's rows are in auth-gateway-stdio-cyber-policy.test.ts). Only the upstream is a
 * fixture (a local server, OpenAI Responses and Anthropic Messages); synthetic refusals only. Provider and caller
 * waits advance a fake clock.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const OPENAI = "fixture-openai";
const ANTHROPIC = "fixture-anthropic";
const GPT_A = "gpt-5.5";
const GPT_B = "gpt-5.4";
const SONNET = "claude-sonnet-4-5";
const HAIKU = "claude-haiku-4-5";
const SENTENCE = "This content was flagged for possible cybersecurity risk.";
// The fixture upstream reads no key; each provider needs one to send.
const placeholderKey = "fixture-key";

/** The retry settings a Legion session runs with. */
const RETRY_SETTINGS = { "retry.maxRetries": 3, "retry.maxDelayMs": 310_000 } as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.restoreAllMocks();
	}
});

function filler(request: number, words: number): string {
	let text = "";
	for (let index = 0; index < words; index++) text += ` w${request}x${index}`;
	return text;
}

function sse(events: unknown[], named: boolean): Response {
	const body = events
		.map(event =>
			named
				? `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`
				: `data: ${JSON.stringify(event)}\n\n`,
		)
		.join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** An answered OpenAI Responses reply: the model's name in a `<title>` marker, then filler. */
function openAiReply(model: string, request: number, padWords: number): Response {
	const text = `<title>served by ${model}</title> request ${request}.${filler(request, padWords)}`;
	const item = { type: "message", id: `msg_${model}_${request}`, role: "assistant" };
	return sse(
		[
			{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
			{ type: "response.output_text.delta", output_index: 0, item_id: item.id, delta: text },
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
			},
			{
				type: "response.completed",
				response: {
					id: `resp_${model}_${request}`,
					status: "completed",
					usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
				},
			},
		],
		false,
	);
}

/** An answered Anthropic Messages reply, shaped as {@link openAiReply}'s. */
function anthropicReply(model: string, request: number, padWords: number): Response {
	const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	return sse(
		[
			{ type: "message_start", message: { id: `msg_${model}_${request}`, usage: { ...usage, output_tokens: 0 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "text_delta",
					text: `<title>served by ${model}</title> request ${request}.${filler(request, padWords)}`,
				},
			},
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
			{ type: "message_stop" },
		],
		true,
	);
}

interface Upstream {
	/** HTTP requests received, per model id. */
	requests: Record<string, number>;
	/** Every request received, in order: its model and its body. */
	sent: Array<{ model: string; text: string }>;
	/** OpenAI models that refuse every request with `cyber_policy` (HTTP 400). */
	refused: Set<string>;
	/** Anthropic models that answer HTTP 429 this many more times (`Infinity`: always) before serving. */
	rateLimited: Map<string, number>;
	/** Filler words after each served reply's title marker. */
	pad(words: number): void;
	origin: string;
}

function startUpstream(): Upstream {
	let padWords = 0;
	const requests: Record<string, number> = {};
	const refused = new Set<string>();
	const rateLimited = new Map<string, number>();
	const sent: Array<{ model: string; text: string }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { model: string };
			const count = (requests[body.model] ?? 0) + 1;
			requests[body.model] = count;
			sent.push({ model: body.model, text: JSON.stringify(body) });
			if (new URL(request.url).pathname.endsWith("/messages")) {
				const left = rateLimited.get(body.model) ?? 0;
				if (left > 0) {
					rateLimited.set(body.model, left - 1);
					return Response.json(
						{ type: "error", error: { type: "rate_limit_error", message: "Synthetic rate limit" } },
						{ status: 429, headers: { "retry-after": "2" } },
					);
				}
				return anthropicReply(body.model, count, padWords);
			}
			if (refused.has(body.model)) {
				return Response.json(
					{ error: { type: "invalid_request_error", code: "cyber_policy", message: SENTENCE } },
					{ status: 400 },
				);
			}
			return openAiReply(body.model, count, padWords);
		},
	});
	cleanups.push(() => server.stop(true));
	return {
		origin: server.url.origin,
		requests,
		sent,
		refused,
		rateLimited,
		pad: words => {
			padWords = words;
		},
	};
}

interface Registry {
	modelRegistry: ModelRegistry;
	authStorage: AuthStorage;
	root: TempDir;
}

/** Two OpenAI and two Anthropic models on the upstream; `gpt-5.4` has the largest context window. */
function createRegistry(upstream: Upstream): Registry {
	const root = TempDir.createSync("@pi-refusal-rate-limit-");
	cleanups.push(() => root.removeSync());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime(OPENAI, "fixture-key");
	authStorage.keys.setRuntime(ANTHROPIC, "fixture-key");
	const modelRegistry = new ModelRegistry(authStorage, root.join("models.yml"), {
		cacheDbPath: root.join("models.db"),
	});
	const spec = (id: string, contextWindow = 200_000) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 4_096,
	});
	modelRegistry.registerProvider(OPENAI, {
		api: "openai-responses",
		apiKey: placeholderKey,
		baseUrl: `${upstream.origin}/v1`,
		models: [spec(GPT_A), spec(GPT_B, 400_000)],
	});
	modelRegistry.registerProvider(ANTHROPIC, {
		api: "anthropic-messages",
		apiKey: placeholderKey,
		baseUrl: upstream.origin,
		models: [spec(SONNET), spec(HAIKU)],
	});
	// The refusal skips OpenAI's family; Anthropic's models are of another family.
	const family = (provider: string, id: string) => modelRegistry.find(provider, id)?.identity.class;
	expect([family(OPENAI, GPT_A), family(OPENAI, GPT_B)]).toEqual(["openai", "openai"]);
	expect([family(ANTHROPIC, SONNET), family(ANTHROPIC, HAIKU)]).toEqual(["anthropic", "anthropic"]);
	return { modelRegistry, authStorage, root };
}

function selector(provider: string, id: string): string {
	return `${provider}/${id}`;
}

describe("the title generator's walk after a cyber_policy refusal", () => {
	async function title(roles: Record<string, string>, setup: (upstream: Upstream) => void) {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		setup(upstream);
		const registry = createRegistry(upstream);
		const generated = await generateSessionTitle(
			"Investigate the resolver",
			registry.modelRegistry,
			Settings.isolated({ ...RETRY_SETTINGS, modelRoles: roles }),
			"title-session",
		);
		return { upstream, title: generated };
	}

	// The refusal skips the OpenAI model after Claude: Claude is the last model this title request can go to, so it
	// keeps its provider retries through a 429.
	it("lets the last model the refusal leaves keep its retries through a 429", async () => {
		const { upstream, title: generated } = await title(
			{ tiny: selector(OPENAI, GPT_A), commit: selector(ANTHROPIC, SONNET), smol: selector(OPENAI, GPT_B) },
			upstream => {
				upstream.refused.add(GPT_A);
				upstream.rateLimited.set(SONNET, 1);
			},
		);

		expect(generated?.toLowerCase()).toContain(SONNET);
		expect(upstream.requests).toEqual({ [GPT_A]: 1, [SONNET]: 2 });
	});

	// The fast-fail still runs inside the refused request's walk: Claude, with another Claude model after it, hands
	// its 429 on after one request.
	it("fast-fails a model's 429 to a later usable model after the refusal", async () => {
		const { upstream, title: generated } = await title(
			{ tiny: selector(OPENAI, GPT_A), commit: selector(ANTHROPIC, SONNET), smol: selector(ANTHROPIC, HAIKU) },
			upstream => {
				upstream.refused.add(GPT_A);
				upstream.rateLimited.set(SONNET, Number.POSITIVE_INFINITY);
			},
		);

		expect(generated?.toLowerCase()).toContain(HAIKU);
		expect(upstream.requests).toEqual({ [GPT_A]: 1, [SONNET]: 1, [HAIKU]: 1 });
	});
});

describe("auto-compaction's summary walk after a cyber_policy refusal", () => {
	async function createSession(registry: Registry, settings: Settings): Promise<AgentSession> {
		const model = registry.modelRegistry.find(OPENAI, GPT_A) as Model | undefined;
		if (!model) throw new Error("Expected the fixture model");
		const { session } = await createAgentSession({
			cwd: registry.root.path(),
			agentDir: registry.root.path(),
			modelRegistry: registry.modelRegistry,
			model,
			sessionManager: SessionManager.inMemory(registry.root.path()),
			settings,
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
		return session;
	}

	/**
	 * Two turns on `gpt-5.5`, then an idle `soft` compaction. The summary walk's candidates are the session's model,
	 * each role's model, then the largest-context model left (`gpt-5.4`). `refuse` runs once the turns are done.
	 */
	async function compactAfterTwoTurns(roles: Record<string, string>, refuse: (upstream: Upstream) => void) {
		mockSchedulerWaitWithClock();
		const upstream = startUpstream();
		const registry = createRegistry(upstream);
		const session = await createSession(
			registry,
			Settings.isolated({
				"compaction.enabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1_000,
				"todo.enabled": false,
				"todo.reminders": false,
				...RETRY_SETTINGS,
				modelRoles: roles,
			}),
		);
		// A long first reply and a short second one: the 1,000-token budget keeps the second turn whole, so one
		// compaction attempt sends one summary request.
		upstream.pad(1_000);
		await session.prompt("first task");
		await session.waitForIdle();
		upstream.pad(0);
		await session.prompt("second task");
		await session.waitForIdle();
		const turnRequests = upstream.sent.length;
		refuse(upstream);
		await session.runIdleCompaction().catch(() => {});
		const entry = session.sessionManager.getEntries().findLast(item => item.type === "compaction");
		// The summary requests the walk sent; the short change summary the compaction asks of its serving model
		// afterwards (the one that reads `<previous-summary>`) is no step of the walk.
		const summaryRequests: Record<string, number> = {};
		for (const { model, text } of upstream.sent.slice(turnRequests)) {
			if (text.includes("<previous-summary>")) continue;
			summaryRequests[model] = (summaryRequests[model] ?? 0) + 1;
		}
		return { summary: entry?.type === "compaction" ? entry.summary : undefined, summaryRequests };
	}

	// The refusal skips `gpt-5.4`, the only candidate after Claude: Claude is the last one this summary can go to,
	// so it keeps its provider retries through a 429.
	it("lets the last candidate the refusal leaves keep its retries through a 429", async () => {
		const { summary, summaryRequests } = await compactAfterTwoTurns(
			{ smol: selector(ANTHROPIC, SONNET) },
			upstream => {
				upstream.refused.add(GPT_A);
				upstream.rateLimited.set(SONNET, 1);
			},
		);

		expect(summary).toContain(`served by ${SONNET}`);
		expect(summaryRequests).toEqual({ [GPT_A]: 1, [SONNET]: 2 });
	});

	// The fast-fail still runs inside the refused summary's walk: Claude, with another Claude model after it, hands
	// its 429 on after one request.
	it("fast-fails a candidate's 429 to a later usable one after the refusal", async () => {
		const { summary, summaryRequests } = await compactAfterTwoTurns(
			{ smol: selector(ANTHROPIC, SONNET), slow: selector(ANTHROPIC, HAIKU) },
			upstream => {
				upstream.refused.add(GPT_A);
				upstream.rateLimited.set(SONNET, Number.POSITIVE_INFINITY);
			},
		);

		expect(summary).toContain(`served by ${HAIKU}`);
		expect(summaryRequests).toEqual({ [GPT_A]: 1, [SONNET]: 1, [HAIKU]: 1 });
	});
});
