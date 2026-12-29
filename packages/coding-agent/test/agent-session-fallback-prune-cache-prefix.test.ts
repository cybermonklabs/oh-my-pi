/**
 * A session that a rate limit moves off a Claude model comes back to it, often while Claude still caches the
 * conversation. The prune pass that ends the fallback model's run must leave what Claude cached as it was sent: a read
 * result blanked in there makes the return write the whole conversation to the cache again.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { SUPERSEDED_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	copiesIn,
	firstPromptDifference,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	textOf,
	toolCallAnswer,
	toolResultOf,
} from "./helpers/anthropic-gateway";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { gatewayModel, responsesTextAnswer, responsesToolCallAnswer } from "./helpers/openai-gateway";

const MINUTE_MS = 60_000;
const OPUS = "claude-opus-5-5";
/** Prunes results it already sent, unlike Fable 5.1 and later, which bind their thinking to the prompt. */
const FABLE = "claude-fable-5";
const GPT = "gpt-6.1-sol";
const READ = { i: "Reading the notes", path: "notes.txt" };

const CARD =
	"reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}";
const MODELS_YML = `${gatewayModelsYml()}      - {id: ${FABLE}, name: Claude Fable 5, ${CARD}}
  openai:
    baseUrl: ${GATEWAY}/v1
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      statefulResponses: false
    models:
      - {id: ${GPT}, name: GPT-6.1 Sol, ${CARD}}
`;

const FALLBACKS = [
	["a GPT model", `openai/${GPT}`],
	["a Claude model with a cache of its own", `anthropic/${FABLE}`],
] as const;

/**
 * Opus reads notes.txt and answers. `idleMs` later it is rate limited, and `fallback` takes the prompt: it reads the
 * file twice and answers, which ends its run and prunes the reads its last one replaced. Two minutes later Opus answers
 * again. Returns the last prompt Opus cached before the rate limit and the first one it got after it.
 */
async function detour(fallback: string, idleMs = 0): Promise<{ cached: MessagesRequest; back: MessagesRequest }> {
	using tempDir = TempDir.createSync("@pi-fallback-prune-cache-");
	await Bun.write(tempDir.join("models.yml"), MODELS_YML);
	await Bun.write(tempDir.join("notes.txt"), "alpha\n");
	const realNow = Date.now.bind(Date);
	let aheadMs = 0;
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + aheadMs);
	const served: MessagesRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = String(input);
			const onMessages = url === `${GATEWAY}/v1/messages`;
			if (!onMessages && url !== `${GATEWAY}/v1/responses`) throw new Error(`Unexpected request to ${url}`);
			const request: MessagesRequest = JSON.parse(requestBodyText(init) ?? "{}");
			const turn = served.length + 1;
			if (request.model === OPUS && turn > 2 && turn < 6) {
				return Response.json(
					{ type: "error", error: { type: "rate_limit_error", message: "This request exceeds the rate limit." } },
					{ status: 429, headers: { "retry-after": "60" } },
				);
			}
			served.push(request);
			const reads = turn === 1 || turn === 3 || turn === 4;
			if (!onMessages) {
				return reads ? responsesToolCallAnswer(turn, "read", READ) : responsesTextAnswer(turn, `seen ${turn}`);
			}
			const usage = { cacheWriteTokens: 100 };
			return reads ? toolCallAnswer(turn, "read", READ, usage) : answer(turn, usage);
		}),
	);
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const { session } = await createAgentSession({
		...gatewaySessionOptions(tempDir),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		authStorage,
		modelRegistry,
		model: gatewayModel(modelRegistry),
		settings: Settings.isolated({
			"providers.cacheRetention": "long",
			"retry.rateLimitWalksChain": true,
			"retry.fallbackChains": { [`anthropic/${OPUS}`]: [fallback] },
		}),
		toolNames: ["read"],
		contextFiles: [],
		skills: [],
	});
	try {
		for (const waitMs of [0, idleMs, 2 * MINUTE_MS]) {
			aheadMs += waitMs;
			await session.prompt("Read the notes.");
			await session.waitForIdle();
		}
	} finally {
		await session.dispose();
		authStorage.close();
	}
	const away = fallback.split("/")[1];
	expect(served.map(request => request.model)).toEqual([OPUS, OPUS, away, away, away, OPUS]);
	return { cached: served[1], back: served[5] };
}

describe("a return to a Claude model after a fallback model pruned", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(FALLBACKS)(
		"sends the prompt Claude cached after a fallback to %s",
		async (_name, fallback) => {
			const { cached, back } = await detour(fallback);
			expect(firstPromptDifference(cached, back)).toBeUndefined();
			// The pass did run: it blanked the fallback's own first read, which Claude never cached.
			expect(copiesIn(back.messages, SUPERSEDED_NOTICE)).toBe(1);
		},
		30_000,
	);

	// Claude's hour starts when the request that wrote the cache went out. The reply's timestamp is taken before that
	// request and its retries, so after a retry the cache is still warm an hour past the timestamp.
	it("sends the prompt Claude cached when the rate limit comes 61 minutes after the reply's timestamp", async () => {
		const { cached, back } = await detour(`openai/${GPT}`, 61 * MINUTE_MS);
		expect(firstPromptDifference(cached, back)).toBeUndefined();
	}, 30_000);

	// The same detours, so these also show that nothing but the reply's age keeps the read whole in the rows above.
	it.each(FALLBACKS)(
		"sends the replaced read as blanked after a fallback to %s once Claude's cache has lapsed",
		async (_name, fallback) => {
			const { back } = await detour(fallback, 91 * MINUTE_MS);
			expect(textOf(toolResultOf(back, "toolu_1"))).toContain(SUPERSEDED_NOTICE);
		},
		30_000,
	);
});
