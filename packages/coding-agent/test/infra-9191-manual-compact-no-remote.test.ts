import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactionSettings as EngineCompactionSettings } from "@oh-my-pi/pi-agent-core/compaction";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { canUseRemoteCompaction } from "@oh-my-pi/pi-coding-agent/session/compaction-methods";
import { findCompactMode, parseCompactArgs } from "@oh-my-pi/pi-coding-agent/session/compact-modes";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgCompactionMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Manual `/compact` on a Claude model with `compaction.methodOrder:
 * [remote, handoff, shake]` (Sami's configured order, dotfiles omp/config.yml)
 * threw "No configured compaction method can run manually.": `handoff` and
 * `shake` never run manually, and `remote` needs a provider-native route, which
 * an Anthropic model reached through a gateway `baseUrl` does not have.
 *
 * A manual pass must still compact, the way Claude Code's `/compact` summarizes
 * the conversation in place: the configured order ends in a soft (in-place,
 * model-written) summary when it omits one.
 */
describe("manual /compact on a Claude model without a usable remote route", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	const REMOTE_SETTINGS: EngineCompactionSettings = {
		enabled: true,
		keepRecentTokens: 1,
		remoteEnabled: true,
	};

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

	async function createHarness({
		gatewayRoute,
		credentialed,
	}: {
		gatewayRoute: boolean;
		credentialed: boolean;
	}): Promise<{ session: AgentSession; activeModel: Model; notices: string[] }> {
		const bundled = getBundledModel("anthropic", "claude-opus-5-5");
		if (!bundled) throw new Error("Expected bundled model anthropic/claude-opus-5-5");
		// A provider `baseUrl` override (Sami's models.local.yml points the built-in
		// `anthropic` provider at Theorem's model gateway) lands on every model of
		// the provider, which is what takes the Anthropic compaction beta away.
		const activeModel: Model = gatewayRoute
			? { ...bundled, baseUrl: "https://model-gateway.internal.theorem.dev" }
			: bundled;

		tempDir = TempDir.createSync("@pi-infra-9191-manual-compact-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		if (credentialed) authStorage.keys.setRuntime("anthropic", "test-key");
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
			"compaction.methodOrder": ["remote", "handoff", "shake"],
			"compaction.keepRecentTokens": 1,
		});
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
		});
		return { session, activeModel, notices };
	}

	function mockSoftSummary() {
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "llm summary",
			shortSummary: "llm",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
			details: {},
		}));
	}

	it("has no provider-native route when the Anthropic model is reached through a gateway", async () => {
		const harness = await createHarness({ gatewayRoute: true, credentialed: true });
		// The control: the same model on its official route does have one.
		const official = getBundledModel("anthropic", "claude-opus-5-5");
		if (!official) throw new Error("Expected bundled model anthropic/claude-opus-5-5");
		expect(canUseRemoteCompaction(official, REMOTE_SETTINGS)).toBe(true);
		expect(canUseRemoteCompaction(harness.activeModel, REMOTE_SETTINGS)).toBe(false);
	});

	it("summarizes in place when no configured method runs manually", async () => {
		const harness = await createHarness({ gatewayRoute: true, credentialed: true });
		const compactSpy = mockSoftSummary();

		const result = await harness.session.compact();

		expect(result.summary).toBe("llm summary");
		expect(compactSpy).toHaveBeenCalledTimes(1);
		const [, firstCandidate] = compactSpy.mock.calls[0]!;
		expect(`${firstCandidate.provider}/${firstCandidate.id}`).toBe(
			`${harness.activeModel.provider}/${harness.activeModel.id}`,
		);
	});

	it("falls to a soft summary when the selected remote method fails", async () => {
		// Official route, so `remote` is selected and attempted; its failure must
		// reach the next method a manual pass can run, which is the appended soft
		// summary, rather than the handoff/shake entries that cannot run manually.
		const harness = await createHarness({ gatewayRoute: false, credentialed: true });
		let attempts = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			attempts += 1;
			if (attempts === 1) throw new Error("server compaction refused");
			return {
				summary: "llm summary",
				shortSummary: "llm",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 42,
				details: {},
			};
		});

		const result = await harness.session.compact();

		expect(result.summary).toBe("llm summary");
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(harness.notices.some(notice => notice.includes("server compaction refused"))).toBe(true);
	});

	it("walks the chain it resolved when the configured order changes mid-pass", async () => {
		// `compaction.methodOrder` is file-watched, so a settings reload (or a model
		// switch) can shorten the order while a method is in flight. The fallback
		// index belongs to the chain the pass resolved, not to whatever the order
		// says when the nested pass starts.
		const harness = await createHarness({ gatewayRoute: false, credentialed: true });
		let attempts = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			attempts += 1;
			if (attempts === 1) {
				cfgCompactionMethodOrder.override(harness.session.settings, ["remote", "soft"]);
				throw new Error("server compaction refused");
			}
			return {
				summary: "llm summary",
				shortSummary: "llm",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 42,
				details: {},
			};
		});

		const result = await harness.session.compact();

		expect(result.summary).toBe("llm summary");
		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("leaves /compact handoff as focus text and still summarizes in place", async () => {
		// `handoff` is no `/compact` mode on this line (the handoff document has its
		// own `/handoff` command), so the token stays focus text for a normal pass.
		expect(findCompactMode("handoff")).toBeUndefined();
		expect(parseCompactArgs("handoff")).toEqual({ instructions: "handoff" });

		const harness = await createHarness({ gatewayRoute: true, credentialed: true });
		const compactSpy = mockSoftSummary();

		const result = await harness.session.compact("handoff");

		expect(result.summary).toBe("llm summary");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});

	it("keeps a pinned /compact remote chain and ends it on its own soft entry", async () => {
		const harness = await createHarness({ gatewayRoute: true, credentialed: true });
		const compactSpy = mockSoftSummary();

		const result = await harness.session.compact(undefined, { mode: "remote" });

		expect(result.summary).toBe("llm summary");
		expect(compactSpy).toHaveBeenCalledTimes(1);
	});
});
