/**
 * A Spotlight experiment session wakes Spotlight with a warm-up ranking, which is priced like any other. The warm-up
 * waits for the session's cost gate: a resumed session already past `session.maxCost` sends none, and one below it
 * sends one. Real SDK startup, with Spotlight's endpoint behind a stubbed `fetch`.
 */
import { expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CostCapError } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SpotlightClient, type SpotlightReply } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";

it.each([0.5, 1.25])("a session resumed at $%s of a $1 cap warms Spotlight only below the cap", async spend => {
	using dir = TempDir.createSync("@pi-spotlight-warm-cost-cap-");
	const authStorage = await AuthStorage.create(dir.join("auth.db"));
	const sessionManager = SessionManager.inMemory(dir.path());
	sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
	const assistant = createAssistantMessage("earlier reply");
	assistant.usage.cost.total = spend;
	sessionManager.appendMessage(assistant);
	const endpoint = "http://spotlight.cost-cap.invalid/v1/spotlight";
	const settings = Settings.isolated({
		"session.maxCost": 1,
		"spotlight.experiment.enabled": true,
		"spotlight.url": endpoint,
		"compaction.enabled": false,
	});
	const model = buildModel({
		id: "spotlight-warm-cost-cap",
		name: "Spotlight warm-up test model",
		provider: "llama.cpp",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9/v1",
		reasoning: false,
		input: ["text"],
		contextWindow: 4096,
		maxTokens: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const warmed: unknown[] = [];
	const credential = vi.spyOn(StencilCredential.prototype, "resolve").mockResolvedValue("test-key");
	const realFetch = globalThis.fetch;
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url !== endpoint) return realFetch(input, init);
		warmed.push(JSON.parse(String(init?.body)).state.task);
		return Response.json({ answers: { q: { scores: [1] } } }, { headers: { "stencil-cost-usd": "0.01" } });
	}) as typeof fetch);
	// Every ranking the client starts, so the test awaits the warm-up instead of guessing when it ran.
	const rankings: Array<Promise<SpotlightReply>> = [];
	const realRank = SpotlightClient.prototype.rank;
	const rankSpy = vi.spyOn(SpotlightClient.prototype, "rank").mockImplementation(function (
		this: SpotlightClient,
		...args: Parameters<SpotlightClient["rank"]>
	) {
		const ranking = realRank.apply(this, args);
		rankings.push(ranking);
		return ranking;
	});
	try {
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			sessionManager,
			authStorage,
			settings,
			model,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			cacheWarming: false,
			toolNames: [],
		});
		try {
			expect(rankings).toHaveLength(1);
			const [outcome] = await Promise.allSettled(rankings);
			expect(session.costGate.check() !== undefined).toBe(spend >= 1);
			if (spend >= 1) {
				expect(outcome.status === "rejected" ? outcome.reason : undefined).toBeInstanceOf(CostCapError);
				expect(warmed).toEqual([]);
			} else {
				expect(outcome.status).toBe("fulfilled");
				expect(warmed).toEqual(["warm-up"]);
			}
		} finally {
			await session.dispose();
		}
	} finally {
		rankSpy.mockRestore();
		fetchSpy.mockRestore();
		credential.mockRestore();
		authStorage.close();
	}
});
