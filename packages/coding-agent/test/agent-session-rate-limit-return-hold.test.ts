/**
 * `retry.rateLimitReturnHoldMs`: after a rate limit, how soon a session goes back to the model that refused it. Each
 * row drives one AgentSession over a simulated clock, on which every tool call takes 45 seconds, and reads which model
 * each request went to. A return to the primary writes the whole context to its prompt cache, so the rows count returns.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryRateLimitReturnHoldMs } from "@oh-my-pi/pi-coding-agent/session/settings";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { clockAt, turn } from "./helpers/model-route-rows";

const PRIMARY = "claude-opus-5-5";
const FALLBACK = "claude-fable-5-2";
const LAST = "claude-sonnet-5-5";
const HOLD_MS = 60_000;
const TURN_MS = 45_000;
const HOUR_MS = 60 * 60_000;
/** The wait the provider states with each refusal: over long before the next turn. */
const STATED_WAIT_MS = 3_000;

type Failure = "refuse" | "reject";
type Reply = "work" | "done" | Failure;

function anthropicModel(id: string): Model<Api> {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected bundled anthropic/${id}`);
	return model;
}

/**
 * `work` calls the tool once and `done` ends the turn. `refuse` is a rate limit and `reject` an error no retry can mend,
 * each as a provider stream ends with it.
 */
function replyStream(
	model: Model<Api>,
	reply: Reply,
	failures: Record<Failure, AIError.FinalizeResult>,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 1_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		if (reply === "refuse" || reply === "reject") {
			const failure = failures[reply];
			Object.assign(message, {
				stopReason: failure.stopReason,
				errorMessage: failure.message,
				errorStatus: failure.status,
				errorId: failure.id,
				errorRetryAfterMs: reply === "refuse" ? STATED_WAIT_MS : undefined,
			});
			stream.push({ type: "error", reason: "error", error: message });
			return;
		}
		stream.push({ type: "start", partial: message });
		if (reply === "work") {
			const toolCall = { type: "toolCall" as const, id: crypto.randomUUID(), name: "work", arguments: {} };
			message.content = [toolCall];
			message.stopReason = "toolUse";
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
			return;
		}
		message.content = [{ type: "text", text: "done" }];
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: "done", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

describe("retry.rateLimitReturnHoldMs", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let failures: Record<Failure, AIError.FinalizeResult>;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-rate-limit-return-hold-");
		await initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		// Anthropic's refusal as a LiteLLM gateway passes it on, its links included.
		const anthropic = JSON.stringify({
			type: "error",
			error: {
				type: "rate_limit_error",
				message: `This request would exceed your organization's rate limit of 10,000,000 input tokens per minute (org: test-org, model: ${PRIMARY}). For details, refer to: https://docs.claude.com/en/api/rate-limits. Reduce the prompt length or the maximum tokens requested, or try again later. View your current limits at https://platform.claude.com/spending/rate-limits.`,
			},
		});
		const body = JSON.stringify({
			type: "error",
			error: { type: "rate_limit_error", message: `litellm.RateLimitError: AnthropicException - ${anthropic}` },
		});
		const refusal = await AIError.finalize(
			Object.assign(new Error(`429 ${body}`), {
				status: 429,
				headers: { "retry-after": String(STATED_WAIT_MS / 1000) },
			}),
			{ api: "anthropic-messages", provider: "anthropic", model: PRIMARY },
		);
		const invalid = JSON.stringify({
			type: "error",
			error: { type: "invalid_request_error", message: "tools.0: this model does not take the tool" },
		});
		const rejection = await AIError.finalize(
			Object.assign(new Error(`400 ${invalid}`), { status: 400, headers: {} }),
			{ api: "anthropic-messages", provider: "anthropic", model: FALLBACK },
		);
		failures = { refuse: refusal, reject: rejection };
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	beforeEach(() => {
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		setSystemTime();
	});

	/** A session on the primary with one fallback, or with `chain`. `answer` gets a request's model, its number on that model, and the time. */
	function start(
		holdMs: number | undefined,
		answer: (id: string, attempt: number, elapsedMs: number) => Reply,
		chain = [FALLBACK],
	) {
		const startedAt = Date.now();
		clockAt(startedAt);
		mockSchedulerWaitWithClock();
		let turns = 0;
		const work: AgentTool = {
			name: "work",
			label: "Work",
			description: "Takes 45 seconds",
			parameters: type({}),
			execute: async () => {
				clockAt(startedAt + ++turns * TURN_MS);
				return { content: [{ type: "text", text: "worked" }] };
			},
		};
		const requests: Array<{ model: string; reply: Reply }> = [];
		const attempts = new Map<string, number>();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: anthropicModel(PRIMARY), systemPrompt: ["Test"], tools: [work], messages: [] },
			streamFn: model => {
				const attempt = (attempts.get(model.id) ?? 0) + 1;
				attempts.set(model.id, attempt);
				const reply = answer(model.id, attempt, Date.now() - startedAt);
				requests.push({ model: model.id, reply });
				return replyStream(model, reply, failures);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 1,
				"retry.rateLimitWalksChain": true,
				...(holdMs === undefined ? {} : { "retry.rateLimitReturnHoldMs": holdMs }),
				"retry.fallbackChains": { [`anthropic/${PRIMARY}`]: chain.map(id => `anthropic/${id}`) },
			}),
			modelRegistry,
		});
		return { live: session, requests };
	}

	const served = (requests: ReadonlyArray<{ model: string; reply: Reply }>): string[] =>
		requests.filter(request => request.reply === "work" || request.reply === "done").map(request => request.model);

	it.each([
		{ label: "every other turn when the setting is left at its default", holdMs: undefined, returns: 40 },
		{ label: "after 1, 2, 4, 8 and then 10 minutes with a hold of a minute", holdMs: HOLD_MS, returns: 8 },
	])("a primary that accepts one request and refuses the next is gone back to $label", async ({ holdMs, returns }) => {
		const { live, requests } = start(holdMs, (id, attempt, elapsedMs) => {
			if (elapsedMs >= HOUR_MS) return "done";
			return id === PRIMARY && attempt % 2 === 0 ? "refuse" : "work";
		});

		await turn(live, "Work for an hour");

		const answered = requests.filter(request => request.reply === "work" && request.model === PRIMARY);
		expect(answered).toHaveLength(returns);
	});

	it.each([
		{ label: "again before it served ten turns holds twice as long", servedTurns: 9, heldTurns: 3 },
		{ label: "after it served ten turns holds for the setting again", servedTurns: 10, heldTurns: 2 },
	])("a rate limit $label", async ({ servedTurns, heldTurns }) => {
		// The primary refuses its first request, serves `servedTurns`, refuses once more, then ends the task.
		const { live, requests } = start(HOLD_MS, (id, attempt) => {
			if (id !== PRIMARY) return "work";
			if (attempt === 1 || attempt === servedTurns + 2) return "refuse";
			return attempt > servedTurns + 2 ? "done" : "work";
		});

		await turn(live, "Work through two rate limits");

		expect(served(requests)).toEqual([
			...Array.from({ length: 2 }, () => FALLBACK),
			...Array.from({ length: servedTurns }, () => PRIMARY),
			...Array.from({ length: heldTurns }, () => FALLBACK),
			PRIMARY,
		]);
	});

	it.each([
		{ label: "a turn later", fallbackServes: 1 },
		{ label: "at once, so that the turn waits only the time the provider stated", fallbackServes: 0 },
	])("a held primary serves when the fallback is rate limited too, $label", async ({ fallbackServes }) => {
		const { live, requests } = start(HOLD_MS, (id, attempt) => {
			if (id === PRIMARY) return attempt === 1 ? "refuse" : "done";
			return attempt <= fallbackServes ? "work" : "refuse";
		});
		const startedAt = Date.now();

		await turn(live, "Work while both refuse");

		expect(requests.map(request => request.model)).toEqual([
			PRIMARY,
			...Array.from({ length: fallbackServes + 1 }, () => FALLBACK),
			PRIMARY,
		]);
		expect(requests.at(-1)!.reply).toBe("done");
		expect(Date.now() - startedAt).toBeLessThan(HOLD_MS);
	});

	it.each([
		{ label: "during the hold", requestMs: 0 },
		{ label: "in a request that outlasts the hold", requestMs: 20_000 },
	])("the primary takes the turn over when its fallback fails for good $label", async ({ requestMs }) => {
		const { live, requests } = start(HOLD_MS, (id, attempt) => {
			if (id === PRIMARY) return attempt === 1 ? "refuse" : "done";
			if (attempt === 1) return "work";
			clockAt(Date.now() + requestMs);
			return "reject";
		});

		await turn(live, "Work until the fallback cannot go on");

		expect(requests.map(request => request.model)).toEqual([PRIMARY, FALLBACK, FALLBACK, PRIMARY]);
		expect(requests.at(-1)!.reply).toBe("done");
	});

	it("a fallback's failure for good ends the turn when the primary has no key and the last model cools", async () => {
		const { live, requests } = start(
			HOLD_MS,
			(id, attempt) => (id === PRIMARY ? "refuse" : attempt === 1 ? "done" : "reject"),
			[FALLBACK, LAST],
		);
		await turn(live, "Refused once");
		clockAt(Date.now() + 2 * STATED_WAIT_MS);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async model =>
			model.id === PRIMARY ? undefined : "anthropic-test-key",
		);
		modelRegistry.suppressSelector(`anthropic/${LAST}`, Date.now() + 4 * 60_000);

		await turn(live, "The fallback cannot go on");

		expect(requests.map(request => request.model)).toEqual([PRIMARY, FALLBACK, FALLBACK]);
	});

	it("a held model in the middle of the chain takes the turn over while the primary cools", async () => {
		const { live, requests } = start(
			HOLD_MS,
			(id, attempt) => {
				if (id === PRIMARY) return "reject";
				if (id === FALLBACK) return attempt === 1 ? "refuse" : "done";
				return attempt === 1 ? "done" : "reject";
			},
			[FALLBACK, LAST],
		);
		await turn(live, "The last model answers");
		clockAt(Date.now() + 2 * STATED_WAIT_MS);

		await turn(live, "The last model cannot go on");

		expect(requests.map(request => request.model)).toEqual([PRIMARY, FALLBACK, LAST, LAST, FALLBACK]);
	});

	it("a turn both models reject ends at once, whatever hold ran before", async () => {
		const { live, requests } = start(HOLD_MS, (id, attempt) => {
			if (attempt > 1) return "reject";
			return id === PRIMARY ? "refuse" : "done";
		});
		await turn(live, "Refused once");
		clockAt(Date.now() + 2 * HOLD_MS);
		const before = Date.now();

		await turn(live, "Rejected by both");

		expect(requests.map(request => request.model)).toEqual([PRIMARY, FALLBACK, PRIMARY, FALLBACK]);
		expect(Date.now() - before).toBeLessThan(HOLD_MS);
	});

	it.each([
		{ label: "someone chooses the model", end: (live: AgentSession) => live.setModel(anthropicModel(PRIMARY)) },
		{ label: "a new conversation starts", end: (live: AgentSession) => live.newSession() },
		{
			label: "the setting goes back to 0",
			end: (live: AgentSession) => cfgRetryRateLimitReturnHoldMs.override(live.settings, 0),
		},
	])("a hold counts no longer when $label", async ({ end }) => {
		const { live, requests } = start(HOLD_MS, (id, attempt) => (id === PRIMARY && attempt === 1 ? "refuse" : "done"));
		await turn(live, "Refused once");
		clockAt(Date.now() + 2 * STATED_WAIT_MS);
		await turn(live, "Still held");

		await end(live);
		await turn(live, "Held no longer");

		expect(served(requests)).toEqual([FALLBACK, FALLBACK, PRIMARY]);
	});

	it.each<{ label: string; reserve: string[] }>([
		{ label: "the fallback alone is", reserve: [FALLBACK] },
		{ label: "both are", reserve: [PRIMARY, FALLBACK] },
	])("a fallback serves before a held primary when $label at the usage reserve", async ({ reserve }) => {
		const router = new ModelRouter({ registry: modelRegistry, settings: Settings.isolated({}) });

		const answer = await router.choose({
			candidates: [{ model: anthropicModel(PRIMARY), requested: true }, { model: anthropicModel(FALLBACK) }],
			key: false,
			admits: candidate => (reserve.includes(candidate.model.id) ? "reserve" : true),
			defers: candidate => (candidate.model.id === PRIMARY ? "held" : undefined),
		});

		expect(answer).toMatchObject({ kind: "model", candidate: { model: { id: FALLBACK } } });
	});

	it("a held primary serves when the key read of the model after it throws", async () => {
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async model => {
			if (model.id === FALLBACK) throw new Error("the key command failed");
			return "anthropic-test-key";
		});
		const router = new ModelRouter({ registry: modelRegistry, settings: Settings.isolated({}) });

		const answer = await router.choose({
			candidates: [{ model: anthropicModel(PRIMARY), requested: true }, { model: anthropicModel(FALLBACK) }],
			throwOnKeyError: true,
			defers: candidate => (candidate.model.id === PRIMARY ? "held" : undefined),
		});

		expect(answer).toMatchObject({ kind: "model", candidate: { model: { id: PRIMARY } } });
	});

	it("a held fallback that serves names why the primary did not, not its own hold", async () => {
		const router = new ModelRouter({ registry: modelRegistry, settings: Settings.isolated({}) });

		const answer = await router.choose({
			candidates: [{ model: anthropicModel(PRIMARY), requested: true }, { model: anthropicModel(FALLBACK) }],
			key: false,
			admits: candidate => candidate.model.id !== PRIMARY,
			defers: candidate => (candidate.model.id === FALLBACK ? "held" : undefined),
		});

		expect(answer).toMatchObject({
			kind: "model",
			candidate: { model: { id: FALLBACK } },
			passedOver: `usage spent for anthropic/${PRIMARY}`,
		});
	});
});
