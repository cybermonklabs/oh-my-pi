import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { getTestModel } from "./helpers/model-fixtures";
import { assistantMsg, userMsg } from "./utilities";

const SENTENCE = "This content was flagged for possible cybersecurity risk.";

function reply(
	model: Model,
	outcome: { text: string; input?: number } | { errorMessage: string },
): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const base = assistantMsg("text" in outcome ? outcome.text : "");
	const input = "text" in outcome ? (outcome.input ?? 1) : 0;
	const message: AssistantMessage = {
		...base,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...base.usage, input, totalTokens: input + 1 },
		...("errorMessage" in outcome ? { content: [], stopReason: "error", errorMessage: outcome.errorMessage } : {}),
	};
	events.push({ type: "start", partial: message });
	if ("errorMessage" in outcome) events.push({ type: "error", reason: "error", error: message });
	else events.push({ type: "done", reason: "stop", message });
	return events;
}

interface Setup {
	methods: ("remote" | "soft")[];
	/** What OpenAI answers a summary request with. */
	refusal?: string;
	/** Puts Claude after the two OpenAI models. */
	withClaude?: boolean;
	/** Answers the session's own turns. */
	turn?: (model: Model) => AssistantMessageEventStream;
}

describe("a compaction whose history OpenAI refuses with cyber_policy", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("@compaction-content-refusal-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai", "openai-key");
		authStorage.keys.setRuntime("anthropic", "anthropic-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
	});

	/** A session on one OpenAI model, with a second one and optionally Claude among the compaction's candidates. */
	function start({ methods, refusal = `cyber_policy: ${SENTENCE}`, withClaude = false, turn }: Setup) {
		const nativeCapable = (candidate: Model) =>
			candidate.api === "openai-responses" &&
			compactionModule.shouldUseProviderNativeCompaction(candidate, {
				remoteEnabled: true,
				remoteStreamingV2Enabled: true,
			});
		const model = getTestModel("openai", nativeCapable);
		const second = getTestModel("openai", candidate => candidate.id !== model.id && nativeCapable(candidate));
		const claude = getTestModel("anthropic");
		const settings = Settings.isolated({
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": methods,
			"contextPromotion.enabled": false,
		});
		settings.setModelRole("smol", `${second.provider}/${second.id}`);
		if (withClaude) settings.setModelRole("slow", `${claude.provider}/${claude.id}`);
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(withClaude ? [model, second, claude] : [model, second]);
		const summarized: string[] = [];
		const turns: string[] = [];
		const summarize = (target: Model) => {
			summarized.push(`${target.provider}/${target.id}`);
			return reply(target, target.provider === "openai" ? { errorMessage: refusal } : { text: "The summary." });
		};
		const live = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: target => {
					turns.push(`${target.provider}/${target.id}`);
					if (!turn) throw new Error("This case sends no turn");
					return turn(target);
				},
			}),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			sideStreamFn: summarize,
			// A remote attempt's requests take the guarded side transport, as production wires it: admitted as they go out.
			guardedSideStreamFn: (policy, target) => {
				policy.admit();
				return summarize(target);
			},
		});
		for (const message of [userMsg("first"), assistantMsg("one"), userMsg("second"), assistantMsg("two")]) {
			live.agent.appendMessage(message);
			live.sessionManager.appendMessage(message);
		}
		session = live;
		return {
			live,
			summarized,
			turns,
			model,
			first: `${model.provider}/${model.id}`,
			claude: `${claude.provider}/${claude.id}`,
		};
	}

	/** OpenAI's compaction endpoint refuses every request; returns the requests it got. */
	/**
	 * OpenAI's compaction endpoint refuses the history. The remote request is a guarded request, which goes out over
	 * the global fetch as in production: a fetch given in compact()'s options would be refused.
	 */
	function refuseRemote(): string[] {
		const requested: string[] = [];
		const fetchMock: FetchImpl = async input => {
			requested.push(input instanceof Request ? input.url : input.toString());
			return Response.json({ error: { message: SENTENCE, code: "cyber_policy" } }, { status: 400 });
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);
		return requested;
	}

	it.each([
		["cyber_policy", `cyber_policy: ${SENTENCE}`],
		["a 403", `403 {"error":{"message":"${SENTENCE}","code":"cyber_policy"}}`],
	])("asks no second OpenAI model for the summary when the refusal comes as %s", async (_as, refusal) => {
		const { live, summarized, first } = start({ methods: ["soft"], refusal });
		await expect(live.compact()).rejects.toThrow("cyber_policy");
		expect([...new Set(summarized)]).toEqual([first]);
	});

	it.each(["manual", "idle"] as const)("lets a model of another family write the summary (%s)", async trigger => {
		const { live, summarized, first, claude } = start({ methods: ["soft"], withClaude: true });
		await (trigger === "manual" ? live.compact() : live.runIdleCompaction({ methods: ["soft"] }));
		expect([...new Set(summarized)]).toEqual([first, claude]);
		expect(live.sessionManager.getBranch().find(entry => entry.type === "compaction")).toMatchObject({
			summary: expect.stringContaining("The summary."),
		});
	});

	it("does not ask again when a gateway relays the refusal as a 503", async () => {
		const { live, summarized, first } = start({
			methods: ["soft"],
			refusal: `503 upstream error {"code":"cyber_policy"}`,
		});
		await live.runIdleCompaction({ methods: ["soft"] });
		expect([...new Set(summarized)]).toEqual([first]);
		// The two halves of one summary go out together.
		expect(summarized.length).toBeLessThanOrEqual(2);
	});

	it("sends the history to OpenAI's compaction endpoint once", async () => {
		const { live, summarized } = start({ methods: ["remote"] });
		const requested = refuseRemote();
		await live.runIdleCompaction({ methods: ["remote"] });
		expect(requested).toHaveLength(1);
		expect(summarized).toEqual([]);
	});

	// Each method sends a request of its own, and a refusal ends only the request it answers.
	it.each(["manual", "idle"] as const)(
		"asks OpenAI for the soft summary after its endpoint refused (%s)",
		async trigger => {
			const { live, summarized, first, claude } = start({ methods: ["remote", "soft"], withClaude: true });
			const requested = refuseRemote();
			await (trigger === "manual" ? live.compact() : live.runIdleCompaction({ methods: ["remote", "soft"] }));
			expect(requested).toHaveLength(1);
			expect([...new Set(summarized)]).toEqual([first, claude]);
		},
	);

	it("asks OpenAI's endpoint again after it refused a speculative compaction", async () => {
		const { live } = start({
			methods: ["remote", "soft"],
			turn: target =>
				reply(target, { text: "near the limit", input: Math.floor((target.contextWindow ?? 0) * 0.78) }),
		});
		const requested = refuseRemote();
		const speculated = Promise.withResolvers<void>();
		live.subscribeSpeculationState(() => {
			if (live.compactionSpeculation === "idle") speculated.resolve();
		});
		await live.prompt("a question near the limit");
		await live.waitForIdle();
		await speculated.promise;
		expect(requested).toHaveLength(1);
		await live.runIdleCompaction({ methods: ["remote", "soft"] });
		expect(requested).toHaveLength(2);
	});

	it("starts no compaction for a refused turn whose error also reads as an overflow", async () => {
		const { live, turns, summarized, first } = start({
			methods: ["soft"],
			turn: target => reply(target, { errorMessage: `context_length_exceeded: ${SENTENCE} (code=cyber_policy)` }),
		});
		await live.prompt("a question");
		await live.waitForIdle();
		expect(turns).toEqual([first]);
		expect(summarized).toEqual([]);
	});
});
