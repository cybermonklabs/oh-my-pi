/**
 * A Spotlight ranking is charged to the session that asked for it, whenever its reply comes: before the session is
 * left, after `/new`, or after a switch back to it. Its usage is journaled in that session (in the file it was left
 * at, which the switch back waits for), so the gate the session gets when it is current again counts it, and the
 * session is past `session.maxCost`. Real SDK sessions, with Spotlight's endpoint behind a stubbed `fetch`.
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

it.each(["before the session is left", "after /new", "after the switch back"])(
	"a Spotlight charge whose reply comes %s stays on the session that asked",
	async timing => {
		using dir = TempDir.createSync("@pi-spotlight-late-charge-");
		const authStorage = await AuthStorage.create(dir.join("auth.db"));
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), undefined, { suppressBreadcrumb: true });
		manager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
		const earlier = createAssistantMessage("earlier reply");
		earlier.usage.cost.total = 0.99;
		manager.appendMessage(earlier);
		await manager.flush();
		const endpoint = "http://spotlight.cost-cap.invalid/v1/spotlight";
		const settings = Settings.isolated({
			"session.maxCost": 1,
			"spotlight.experiment.enabled": true,
			"spotlight.url": endpoint,
			"compaction.enabled": false,
		});
		const model = buildModel({
			id: "spotlight-late-charge",
			name: "Spotlight late charge test model",
			provider: "llama.cpp",
			api: "openai-completions",
			baseUrl: "http://127.0.0.1:9/v1",
			reasoning: false,
			input: ["text"],
			contextWindow: 4096,
			maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		// The warm-up ranking's reply waits until the test sends it.
		const arrived = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<Response>();
		let sends = 0;
		const credential = vi.spyOn(StencilCredential.prototype, "resolve").mockResolvedValue("test-key");
		const realFetch = globalThis.fetch;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			if ((input instanceof Request ? input.url : String(input)) !== endpoint) return realFetch(input, init);
			sends++;
			arrived.resolve();
			return reply.promise;
		}) as typeof fetch);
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
		const pricedReply = () =>
			Response.json({ answers: { q: { scores: [1] } } }, { headers: { "stencil-cost-usd": "0.02" } });
		try {
			const { session } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.path(),
				sessionManager: manager,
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
				await arrived.promise;
				expect(rankings).toHaveLength(1);
				const file = session.sessionFile!;
				const asking = session.sessionId;
				const admitted = session.costGate;
				expect(admitted.spent).toBeCloseTo(0.99, 10);
				const leave = async () => {
					expect(await session.newSession()).toBe(true);
					expect(session.sessionId).not.toBe(asking);
					expect(session.costGate.spent).toBe(0);
				};
				const switchBack = async () => {
					expect(await session.switchSession(file, { keepModel: true })).toBe(true);
					expect(session.sessionId).toBe(asking);
					expect(session.costGate).not.toBe(admitted);
				};
				if (timing !== "before the session is left") await leave();
				if (timing === "after the switch back") await switchBack();
				reply.resolve(pricedReply());
				expect((await rankings[0]!).costUsd).toBe(0.02);
				expect(sends).toBe(1);
				expect(admitted.spent).toBeCloseTo(1.01, 10);
				if (timing === "after /new") {
					// The session current when the reply came is not charged.
					expect(session.costGate.spent).toBe(0);
					await switchBack();
				} else if (timing === "before the session is left") {
					await leave();
					await switchBack();
				}
				expect(manager.getUsageStatistics().cost).toBeCloseTo(1.01, 10);
				expect(session.costGate.spent).toBeCloseTo(1.01, 10);
				expect(() => session.costGate.admit()).toThrow(CostCapError);
				expect(manager.getEntries().filter(entry => entry.type === "model_usage")).toHaveLength(1);
			} finally {
				reply.resolve(pricedReply());
				await session.dispose();
			}
		} finally {
			rankSpy.mockRestore();
			fetchSpy.mockRestore();
			credential.mockRestore();
			authStorage.close();
		}
	},
);
