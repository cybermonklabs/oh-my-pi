/**
 * Thinking level `auto` on a model that takes its effort for the whole request: the level goes out ahead of every cached
 * message, so another one makes the provider write the whole conversation to its cache again. The level the first
 * prompt was sent at stays until a cut drops that cached conversation. A model that takes a new effort after the newest
 * message follows each prompt.
 */
import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	streamedAnswer,
	textOf,
} from "../helpers/anthropic-gateway";

/** Takes its effort as the request's `output_config.effort`. */
const WHOLE_REQUEST = "claude-opus-4-8";
/** Takes its effort as the request's thinking budget. */
const BUDGET = "claude-sonnet-4-5";
/** Takes a new effort after the newest message; the request keeps its first one. */
const PER_MESSAGE = "claude-opus-5-5";

const MODELS_YML = `${gatewayModelsYml()}      - {id: ${WHOLE_REQUEST}, name: Claude Opus 4.8, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25}}
      - {id: ${BUDGET}, name: Claude Sonnet 4.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 64000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;

interface AutoRun {
	session: AgentSession;
	dir: TempDir;
	/** The session's own requests, oldest first, without the judge's. */
	sent(): MessagesRequest[];
	/** The session's newest request. */
	last(): MessagesRequest;
	/** How many prompts the judge was asked to rate. */
	judged(): number;
	/** Prompts with a task the judge rates `rating`, or fails to rate; `keyword` leads the prompt. */
	prompt(rating: Effort | undefined, keyword?: string): Promise<boolean>;
}

/** Runs `run` in a session on `modelId` at thinking level `auto`, whose judge is another model of the gateway. */
async function withAutoSession(
	modelId: string,
	run: (auto: AutoRun) => Promise<void>,
	{
		settings,
		reply,
		...options
	}: Pick<CreateAgentSessionOptions, "hasUI" | "allowSessionModelFallback"> & {
		settings?: Record<string, unknown>;
		/** The reply to the session's nth request; a short text answer where it gives none. */
		reply?: (request: number) => Response | undefined;
	} = {},
): Promise<void> {
	using dir = TempDir.createSync("@auto-thinking-kept-");
	await Bun.write(dir.join("models.yml"), MODELS_YML);
	const judgeId = modelId === PER_MESSAGE ? BUDGET : PER_MESSAGE;
	let rating: Effort | undefined;
	const { requests, restore } = mockGatewayFetch(turn => {
		if (requests[turn - 1]?.model === judgeId) {
			return rating === undefined
				? Response.json(
						{ type: "error", error: { type: "invalid_request_error", message: "The judge is out" } },
						{ status: 400 },
					)
				: streamedAnswer(turn, { type: "text", text: "" }, [{ type: "text_delta", text: rating }], "end_turn");
		}
		return reply?.(sent().length) ?? answer(turn, { cacheWriteTokens: 100 });
	});
	const sent = () => requests.filter(request => request.model === modelId);
	const authStorage = createInMemoryAuthStorage();
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			...options,
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			authStorage,
			modelRegistry,
			model: modelRegistry.find("anthropic", modelId),
			settings: Settings.isolated({ modelRoles: { judge: `anthropic/${judgeId}` }, ...settings }),
			thinkingLevel: AUTO_THINKING,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			await run({
				session,
				dir,
				sent,
				last: () => {
					const request = sent().at(-1);
					if (!request) throw new Error("Expected the session to have sent a request");
					return request;
				},
				judged: () => requests.filter(request => request.model === judgeId).length,
				prompt: (next, keyword = "") => {
					rating = next;
					// The judge's answers are cached per text, across the sessions of a process.
					return session.prompt(`${keyword} Task ${crypto.randomUUID()}`);
				},
			});
		} finally {
			await session.dispose();
		}
	} finally {
		restore();
		authStorage.close();
	}
}

/** The settings of a request that key its cached messages. */
function cacheSettings({ thinking, output_config, tool_choice }: MessagesRequest) {
	return { thinking, output_config, tool_choice };
}

/** Each of `requests` reads the whole prompt of the one before it from the cache. */
function expectOneCachedPrefix(requests: readonly MessagesRequest[]): void {
	for (const [index, earlier] of requests.slice(0, -1).entries()) {
		const later = requests[index + 1]!;
		expect({
			request: index + 2,
			continues: continuesCachedPrompt(earlier, later),
			difference: firstPromptDifference(earlier, later),
			settings: cacheSettings(later),
		}).toEqual({
			request: index + 2,
			continues: true,
			difference: undefined,
			settings: cacheSettings(earlier),
		});
	}
}

const effortOf = (request: MessagesRequest | undefined) => request?.output_config?.effort;

/** A compaction that asks the session's model for the summary and keeps none of the conversation. */
const COMPACTS_ALL = { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 };

describe("the automatic thinking level on a model that takes its effort for the whole request", () => {
	it("sends prompts of different difficulty at one effort, each on the cache of the one before, until a compaction", async () => {
		await withAutoSession(
			WHOLE_REQUEST,
			async ({ session, sent, last, judged, prompt }) => {
				await prompt(Effort.Low);
				await prompt(Effort.High);
				await prompt(Effort.Medium);

				expect(sent().map(effortOf)).toEqual(["low", "low", "low"]);
				expectOneCachedPrefix(sent());
				expect(judged()).toBe(1);

				await session.compact();
				await prompt(Effort.High);
				const compacted = last();
				expect(effortOf(compacted)).toBe("high");
				await prompt(Effort.Low);
				expect(effortOf(last())).toBe("high");
				expectOneCachedPrefix([compacted, last()]);
				expect(judged()).toBe(2);
			},
			{ settings: COMPACTS_ALL },
		);
	}, 60_000);

	it("keeps the thinking budget of a model that thinks on one", async () => {
		await withAutoSession(BUDGET, async ({ session, sent, prompt }) => {
			await prompt(Effort.Low);
			await prompt(Effort.High);

			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
			expect(sent()).toHaveLength(2);
			expectOneCachedPrefix(sent());
		});
	}, 60_000);

	it("rates the prompt whose own compaction dropped the cached conversation, and compacts at the level it was sent at", async () => {
		await withAutoSession(
			WHOLE_REQUEST,
			async ({ session, sent, prompt }) => {
				await prompt(Effort.Low);
				cfgCompactionThresholdTokens.set(session.settings, 20_000);
				await prompt(Effort.High);
				await prompt(Effort.Medium);

				const [first, handoff, compacted, next] = sent();
				expect(sent().map(effortOf)).toEqual(["low", "low", "high", "high"]);
				expectOneCachedPrefix([first!, handoff!]);
				expectOneCachedPrefix([compacted!, next!]);
			},
			{
				settings: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.autoContinue": false,
					"compaction.methodOrder": ["handoff"],
					"compaction.keepRecentTokens": 1,
					"contextPromotion.enabled": false,
				},
				reply: request => {
					if (request === 1) return answer(request, { inputTokens: 24_000, cacheWriteTokens: 100 });
					if (request !== 2) return undefined;
					const document = { type: "text_delta", text: "## Goal\nGo on with the work" };
					return streamedAnswer(request, { type: "text", text: "" }, [document], "end_turn");
				},
			},
		);
	}, 60_000);

	it("raises an `ultrathink` prompt alone and then goes back to the kept level", async () => {
		await withAutoSession(WHOLE_REQUEST, async ({ sent, prompt }) => {
			await prompt(Effort.Low);
			await prompt(Effort.Medium, "ultrathink");
			await prompt(Effort.High);

			expect(sent().map(effortOf)).toEqual(["low", "max", "low"]);
		});
	}, 60_000);

	it("sends a level chosen by hand", async () => {
		await withAutoSession(WHOLE_REQUEST, async ({ session, sent, judged, prompt }) => {
			await prompt(Effort.Low);
			session.setThinkingLevel(Effort.High);
			await prompt(Effort.Medium);

			expect(sent().map(effortOf)).toEqual(["low", "high"]);
			expect(judged()).toBe(1);
		});
	}, 60_000);

	it("keeps no level for a prompt canceled before it is sent", async () => {
		await withAutoSession(WHOLE_REQUEST, async ({ session, sent, prompt }) => {
			let canceled: Promise<void> | undefined;
			const unsubscribe = session.subscribe(event => {
				if (event.type === "thinking_level_changed" && event.thinkingLevel === Effort.Low) {
					canceled ??= session.abort();
				}
			});
			await prompt(Effort.Low);
			unsubscribe();
			await canceled;
			expect(canceled).toBeDefined();
			expect(sent()).toHaveLength(0);

			await prompt(Effort.High);
			expect(sent().map(effortOf)).toEqual(["high"]);
		});
	}, 60_000);

	it.each<{ step: string; kept: boolean; take(auto: AutoRun): Promise<unknown> }>([
		{ step: "a fork", kept: true, take: ({ session }) => session.fork() },
		{
			step: "a move in the tree",
			kept: true,
			take: ({ session }) => {
				const reply = session.sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "assistant");
				return session.navigateTree(reply!.id);
			},
		},
		{ step: "`/clear`", kept: false, take: ({ session }) => session.resetSessionContext() },
		{ step: "`/new`", kept: false, take: ({ session }) => session.newSession() },
		{
			step: "reopening the session",
			kept: false,
			take: async ({ session }) => {
				await session.sessionManager.flush();
				expect(await session.switchSession(session.sessionFile!)).toBe(true);
			},
		},
		{
			step: "choosing `auto` again",
			kept: false,
			take: async ({ session }) => session.setThinkingLevel(AUTO_THINKING),
		},
	])(
		"$step keeps the level: $kept",
		async ({ kept, take }) => {
			await withAutoSession(WHOLE_REQUEST, async auto => {
				await auto.prompt(Effort.Low);
				await auto.prompt(Effort.Medium);
				await take(auto);
				await auto.prompt(Effort.High);

				expect(auto.sent().map(effortOf)).toEqual(["low", "low", kept ? "low" : "high"]);
			});
		},
		60_000,
	);

	it("keeps the level across a switch to another session that fails", async () => {
		await withAutoSession(
			WHOLE_REQUEST,
			async ({ session, dir, sent, prompt }) => {
				await prompt(Effort.Low);
				const timestamp = "2026-06-01T00:00:00.000Z";
				const target = dir.join("target.jsonl");
				const entries = [
					{ type: "session", version: 3, id: "switch-target", timestamp, cwd: dir.path() },
					{
						type: "model_change",
						id: "model",
						parentId: null,
						timestamp,
						model: "anthropic/a-model-that-is-gone",
						role: "default",
					},
					{
						type: "message",
						id: "user",
						parentId: "model",
						timestamp,
						message: { role: "user", content: "Hello", timestamp: Date.parse(timestamp) },
					},
				];
				await Bun.write(target, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
				await expect(
					session.switchSession(target, {
						onModelFallback: () => {
							throw new Error("The host refused the fallback");
						},
					}),
				).rejects.toThrow("The host refused the fallback");

				await prompt(Effort.High);
				expect(sent().map(effortOf)).toEqual(["low", "low"]);
				expect(textOf(sent()[1]!.messages)).toContain("seen");
			},
			{ hasUI: true, allowSessionModelFallback: true },
		);
	}, 60_000);
});

describe("the automatic thinking level on a model that takes a new effort after the newest message", () => {
	it("follows each prompt and keeps the cached prefix", async () => {
		await withAutoSession(PER_MESSAGE, async ({ session, sent, prompt }) => {
			await prompt(Effort.Low);
			await prompt(Effort.High);

			expect(session.autoResolvedThinkingLevel()).toBe(Effort.High);
			expectOneCachedPrefix(sent());
			expect(sent()[1]?.messages.filter(message => message.role === "system")).toEqual([
				expect.objectContaining({ output_config: { effort: "high" } }),
			]);
		});
	}, 60_000);

	it("falls back to the last rated level, not to an `ultrathink` prompt's, when a rating fails", async () => {
		await withAutoSession(PER_MESSAGE, async ({ session, prompt }) => {
			await prompt(Effort.Low);
			await prompt(Effort.Medium, "ultrathink");
			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Max);
			await prompt(undefined);
			expect(session.autoResolvedThinkingLevel()).toBe(Effort.Low);
		});
	}, 60_000);
});
