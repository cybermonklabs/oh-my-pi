import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompactionMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { rejectionOf } from "./helpers/rejection";

/**
 * Regression for issue #5064.
 *
 * Manual `/compact` with the default snapcompact strategy hard-threw
 * ("snapcompact cannot run locally: <id> is text-only") when the active model
 * lacked image input, even though the auto-compaction path already downgraded
 * to LLM-backed compaction in the same situation. The manual path MUST mirror
 * that behavior: warn, then summarize via the LLM fallback candidate chain
 * (which tries the active text→text model first).
 *
 * An *explicit* `/compact snapcompact` (mode override) is a deliberate no-LLM
 * archive request, so it MUST keep failing locally instead of silently
 * shipping the transcript to a provider.
 *
 * A model whose wire strips images (`compat.stripImageInput`) declares image
 * input but is text-only on the wire, so it takes the same path.
 */
describe.each([
	{
		label: "text-only",
		provider: "aimlapi",
		id: "alibaba/qwen3-coder-480b-a35b-instruct",
		reason: "alibaba/qwen3-coder-480b-a35b-instruct is text-only",
	},
	{
		label: "wire-stripped",
		provider: "deepseek",
		id: "deepseek-v4-flash",
		reason: "deepseek-v4-flash's provider strips image input",
	},
] as const)("AgentSession manual snapcompact $label fallback", ({ provider, id, reason }) => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			authStorage?.close();
			await tempDir?.remove();
			vi.restoreAllMocks();
			session = undefined;
			authStorage = undefined;
			tempDir = undefined;
		}
	});

	async function createHarness(): Promise<{
		session: AgentSession;
		sessionManager: SessionManager;
		activeModel: Model;
		notices: string[];
	}> {
		const activeModel = getBundledModel(provider, id);
		if (!activeModel) throw new Error(`Expected bundled model ${provider}/${id}`);

		tempDir = TempDir.createSync("@pi-manual-snapcompact-text-only-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime(provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage);

		const agent = new Agent({
			initialState: { model: activeModel, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const seed: Message[] = [
			{ role: "user", content: "first question", timestamp: Date.now() },
			{
				role: "assistant",
				content: [{ type: "text", text: "first answer" }],
				api: activeModel.api,
				provider: activeModel.provider,
				model: activeModel.id,
				stopReason: "stop",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			},
			{ role: "user", content: "second question", timestamp: Date.now() },
		];
		for (const message of seed) sessionManager.appendMessage(message);
		if (!sessionManager.getBranch()[0]?.id) throw new Error("Expected seeded branch entry");

		const settings = Settings.isolated({
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.keepRecentTokens": 1,
		});
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
		});

		return { session, sessionManager, activeModel, notices };
	}

	it("falls back to LLM compaction instead of throwing on a text-only active model", async () => {
		const harness = await createHarness();

		const snapcompactSpy = vi.spyOn(snapcompact, "compact");
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => ({
			summary: "llm summary",
			shortSummary: "llm",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
			details: { provider: model.provider, model: model.id },
		}));

		const result = await harness.session.compact();

		expect(result.summary).toBe("llm summary");
		// The preference resolver skips snapcompact and tries the active model for soft compaction.
		expect(snapcompactSpy).not.toHaveBeenCalled();
		expect(compactSpy).toHaveBeenCalled();
		const [, firstCandidate] = compactSpy.mock.calls[0]!;
		expect(`${firstCandidate.provider}/${firstCandidate.id}`).toBe(
			`${harness.activeModel.provider}/${harness.activeModel.id}`,
		);
		expect(harness.sessionManager.getBranch().find(entry => entry.type === "compaction")).toMatchObject({
			type: "compaction",
			summary: "llm summary",
		});
	});

	it("still fails locally for explicit /compact snapcompact on a text-only model (no-LLM contract)", async () => {
		const harness = await createHarness();

		const compactSpy = vi.spyOn(compactionModule, "compact");

		const error = String(await rejectionOf(harness.session.compact(undefined, { mode: "snapcompact" })));

		// One message carries the reason and what to run instead; no separate notice repeats it.
		expect(error).toContain(`snapcompact needs a vision-capable model (${reason})`);
		expect(error).toContain("Run /compact soft instead");
		// Explicit no-LLM request must never reach the provider-backed summarizer.
		expect(compactSpy).not.toHaveBeenCalled();
		expect(harness.notices.filter(notice => notice.includes("vision-capable"))).toEqual([]);
		expect(harness.sessionManager.getBranch().find(entry => entry.type === "compaction")).toBeUndefined();
	});
});

/**
 * A manual `/compact` whose method fails falls back to the next method of `compaction.methodOrder`, and asks the
 * `session_before_compact` hook again with that method's preparation: an answer for one method is no answer for
 * another, and a hook may refuse a model-backed method after it let a local one try.
 */
describe("AgentSession manual compaction method fallback", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			authStorage?.close();
			vi.restoreAllMocks();
			session = undefined;
			authStorage = undefined;
		}
	});

	/**
	 * A two-turn session on a vision model with `methodOrder: [snapcompact, soft]`: the session is cheaper as text
	 * than as frames, so snapcompact fails and soft compaction runs. `answer` is the hook's reply for a preparation;
	 * it gets the session's settings too.
	 */
	async function createFallbackHarness(answer: (preparation: CompactionPreparation, settings: Settings) => unknown) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-6");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-6");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory();
		const assistant = (text: string): Message => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 1000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({ role: "user", content: "first request", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("first answer"));
		sessionManager.appendMessage({ role: "user", content: "second request", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("second answer"));
		const strategies: (string | undefined)[] = [];
		const settings = Settings.isolated({
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.keepRecentTokens": 1,
		});
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner: {
				hasHandlers: (type: string) => type === "session_before_compact",
				emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
					if (event.type !== "session_before_compact" || !event.preparation) return undefined;
					strategies.push(event.preparation.settings.strategy);
					return answer(event.preparation, settings);
				},
				emitBeforeAgentStart: async () => undefined,
			} as never,
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
		});
		const summarize = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "llm summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
		}));
		return { session, sessionManager, strategies, notices, summarize };
	}

	it("asks session_before_compact again, with the fallback method's preparation, and runs it on a go-ahead", async () => {
		const harness = await createFallbackHarness(() => undefined);

		const result = await harness.session.compact();

		expect(harness.notices).toEqual([expect.stringContaining("snapcompact compaction failed")]);
		expect(harness.strategies).toEqual(["snapcompact", "context-full"]);
		expect(result.summary).toBe("llm summary");
		expect(harness.summarize).toHaveBeenCalledTimes(1);
	});

	it("lets a hook that allowed snapcompact cancel the model-backed method it falls back to", async () => {
		const harness = await createFallbackHarness(preparation =>
			preparation.settings.strategy === "snapcompact" ? undefined : { cancel: true },
		);

		const error = await rejectionOf(harness.session.compact());

		expect(String(error)).toContain("Compaction cancelled");
		expect(harness.strategies).toEqual(["snapcompact", "context-full"]);
		expect(harness.summarize).not.toHaveBeenCalled();
		expect(harness.sessionManager.getBranch().find(entry => entry.type === "compaction")).toBeUndefined();
	});

	it("tries the order the command started with, so a method is asked about once when the order changes", async () => {
		// The first hook round puts handoff (which a manual command does not run) ahead of the order: an order read
		// again by each fallback round would land on snapcompact a second time.
		const harness = await createFallbackHarness((preparation, settings) => {
			if (preparation.settings.strategy === "snapcompact") {
				cfgCompactionMethodOrder.override(settings, ["handoff", "snapcompact", "soft"]);
			}
			return undefined;
		});

		const result = await harness.session.compact();

		expect(harness.strategies).toEqual(["snapcompact", "context-full"]);
		expect(result.summary).toBe("llm summary");
		expect(harness.summarize).toHaveBeenCalledTimes(1);
	});
});
