import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Main's lifecycle neither counts nor parks an idle agent while its turn is in flight, and observes the session's
 * wake state to run the idle cap again once the turn ends: the session tells its wake-state observers when
 * `turnInFlight` changes, and a worker's publisher republishes then for main's mirror.
 */
describe("AgentSession.turnInFlight", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-turn-in-flight-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function open(name: string, responses: MockHandler[]): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join(name));
		const mock = createMockModel({ responses });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});
		return session;
	}

	it("tells wake-state observers when a prompt's turn starts and when it ends", async () => {
		const requested = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		const session = open("turn", [
			async () => {
				requested.resolve();
				await reply.promise;
				return { content: ["done"] };
			},
		]);
		try {
			const seen: boolean[] = [];
			session.subscribeWakeState(() => seen.push(session.turnInFlight));
			expect(session.turnInFlight).toBe(false);

			const prompting = session.prompt("go on");
			await requested.promise;
			expect(session.turnInFlight).toBe(true);
			expect(seen).toContain(true);

			reply.resolve();
			await prompting;
			// The session tells its observers on the next microtask, once every term has settled.
			await Promise.resolve();
			await Promise.resolve();
			expect(session.turnInFlight).toBe(false);
			expect(seen.at(-1)).toBe(false);
		} finally {
			await session.dispose();
		}
	});
});
