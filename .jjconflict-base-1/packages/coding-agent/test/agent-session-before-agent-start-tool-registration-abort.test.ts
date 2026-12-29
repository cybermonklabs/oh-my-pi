/**
 * A tool an event handler registers belongs to the session, not to the turn whose event ran the handler: a
 * `before_agent_start` handler during the turn's preparation, a `context` handler before one of its requests. An abort of
 * that turn stops waiting for the handler, but must not cancel the tool's activation: the session caches each
 * activation, so a cancelled one would leave the extension without its tool for the rest of the session.
 */
import { afterEach, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { answer, gatewayModelsYml, gatewaySessionOptions, mockGatewayFetch } from "./helpers/anthropic-gateway";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

it.each(["before_agent_start", "context"] as const)(
	"keeps a tool a %s handler registers when an abort lands during its activation",
	async event => {
		using dir = TempDir.createSync("@pi-before-agent-start-tool-abort-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { restore } = mockGatewayFetch(turn => answer(turn));
		cleanups.push(restore);
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => authStorage.close());
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const registered = Promise.withResolvers<void>();
		const registersAtFirstTurn: ExtensionFactory = pi => {
			let done = false;
			const register = () => {
				if (done) return;
				done = true;
				pi.registerTool({
					name: "late_tool",
					label: "late_tool",
					description: "Tool registered at the first turn",
					parameters: type({}),
					async execute() {
						return { content: [{ type: "text", text: "late_tool ok" }] };
					},
				});
				registered.resolve();
			};
			if (event === "before_agent_start") pi.on("before_agent_start", register);
			else pi.on("context", register);
		};
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.inMemory(dir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated(),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
			extensions: [registersAtFirstTurn],
		});
		try {
			// A registry mutation already running holds the tool's activation queued behind it.
			const mutation = Promise.withResolvers<void>();
			void session.runToolRegistryMutation(() => mutation.promise);
			const prompted = session.prompt("first");
			await registered.promise;
			await session.abort();
			mutation.resolve();
			await prompted;
			// Runs after every mutation queued before it, the tool's activation included.
			await session.runToolRegistryMutation(async () => {});

			expect(session.getAllToolNames()).toContain("late_tool");
		} finally {
			await session.dispose();
		}
	},
	30_000,
);
