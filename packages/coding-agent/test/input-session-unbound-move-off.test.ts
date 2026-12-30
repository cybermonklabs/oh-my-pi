import { expect, it } from "bun:test";
import { rename } from "node:fs/promises";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry, createAgentSession, Settings } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { streamedAnswer } from "./helpers/input-session-rpc";

const B_MODEL = "claude-opus-5-5";

for (const moveOff of [false, true]) {
	it(`delivers an unbound SDK prompt while its journal ${moveOff ? "moves off" : "stays selected"}`, async () => {
		using dir = TempDir.createSync("@pi-input-unbound-move-off-");
		const modelsPath = dir.join("models.yml");
		const requests: string[] = [];
		using gateway = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") {
					return new Response("Unknown fixture route", { status: 404 });
				}
				requests.push(await request.text());
				return streamedAnswer(
					requests.length,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: "seen" }],
					"end_turn",
				);
			},
		});
		await Bun.write(
			modelsPath,
			`providers:
  anthropic:
    baseUrl: ${gateway.url.origin}
    api: anthropic-messages
    auth: apiKey
    apiKey: sdk-fixture-key
    models:
      - {id: ${B_MODEL}, name: SDK Fixture Opus, reasoning: true, input: [text], contextWindow: 200000, maxTokens: 16384}
`,
		);
		const authStorage = createInMemoryAuthStorage();
		const sessionsDir = dir.join("sessions");
		const holder = SessionManager.create(dir.path(), sessionsDir, new FileSessionStorage());
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const input = "This unbound SDK prompt survives a transcript move";
		let session: AgentSession | undefined;
		let manager: SessionManager | undefined;
		let running: Promise<boolean> | undefined;
		try {
			holder.appendMessage({ role: "user", content: "First journal turn", timestamp: Date.now() });
			holder.appendMessage({ ...createAssistantMessage("First journal answer"), model: B_MODEL });
			await holder.ensureOnDisk();
			const previousFile = holder.getSessionFile();
			if (!previousFile) throw new Error("Expected the original file-backed journal");
			await holder.close();
			manager = await SessionManager.open(previousFile, sessionsDir, new FileSessionStorage());
			const initialId = manager.getSessionId();
			const modelRegistry = new ModelRegistry(authStorage, modelsPath);
			const model = modelRegistry.find("anthropic", B_MODEL);
			if (!model) throw new Error("Expected the gateway's Claude model");
			const made = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.path(),
				disableExtensionDiscovery: true,
				enableLsp: false,
				enableMCP: false,
				skipPythonPreflight: true,
				agentRegistry: new AgentRegistry(),
				sessionManager: manager,
				authStorage,
				modelRegistry,
				model,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"providers.cacheWarming": "off",
				}),
				contextFiles: [],
				skills: [],
			});
			session = made.session;
			expect(manager.getSessionFile()).toBe(previousFile);
			const lookup = modelRegistry.getApiKey.bind(modelRegistry);
			let held = false;
			modelRegistry.getApiKey = async (...args) => {
				if (!held) {
					held = true;
					entered.resolve();
					await release.promise;
				}
				return lookup(...args);
			};
			running = session.prompt(input, { throwOnDrop: true });
			await Promise.race([
				entered.promise,
				running.then(() => {
					throw new Error("The prompt finished before its credential lookup");
				}),
			]);
			expect(requests).toHaveLength(0);
			if (moveOff) {
				const foreign = SessionManager.create(dir.path(), sessionsDir, new FileSessionStorage());
				foreign.appendMessage({
					role: "user",
					content: "A different session will occupy the original path.",
					timestamp: Date.now(),
				});
				await foreign.ensureOnDisk();
				const foreignFile = foreign.getSessionFile();
				await foreign.close();
				if (!foreignFile) throw new Error("Expected a separate journal file for the replacement");
				await rename(foreignFile, previousFile);
				manager.appendCustomEntry("test-move-off", { marker: "The replaced file forced this manager to move" });
				await manager.flush();
				expect(manager.getSessionId()).not.toBe(initialId);
				expect(manager.getSessionFile()).not.toBe(previousFile);
			}
			release.resolve();
			await running;
			await session.waitForIdle();
			await manager.flush();
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain(input);
			const selectedFile = manager.getSessionFile();
			if (!selectedFile) throw new Error("Expected the selected journal to be persisted");
			expect(await Bun.file(selectedFile).text()).toContain(input);
			if (moveOff) expect(await Bun.file(previousFile).text()).not.toContain(input);
		} finally {
			release.resolve();
			await Promise.allSettled([running]);
			try {
				if (session) await session.dispose();
				else await manager?.close();
				await holder.close();
			} finally {
				authStorage.close();
			}
		}
	}, 30_000);
}
