import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Bun.sleep(10);
}

describe("a record kept without a turn whose transcript append fails", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-record-without-turn-append-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
	});

	function planModeSession(): AgentSession {
		const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: () => new AssistantMessageEventStream(),
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map(),
		});
		// Plan mode folds an aside without a turn, through the writer that keeps records without one.
		created.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		return created;
	}

	for (const failWrite of [false, true]) {
		const write = failWrite ? "the append fails" : "the append succeeds";
		it(`folds a plan-mode aside with no unhandled rejection (${write})`, async () => {
			// If this regresses, a failed transcript append on a path that does not await the writer reaches the
			// process as an unhandled rejection, which ends the session and every subagent in its process. bun test
			// fails the running test with that rejection's error.
			const live = planModeSession();
			session = live;
			let attempted = false;
			const manager = live.sessionManager;
			const append = manager.appendCustomMessageEntry.bind(manager);
			spyOn(manager, "appendCustomMessageEntry").mockImplementation((...args) => {
				if (args[0] === "ext-aside") {
					attempted = true;
					if (failWrite) throw new Error("injected transcript append failure");
				}
				return append(...args);
			});
			const dispatched = await live.sendCustomMessage(
				{ customType: "ext-aside", content: "FOLDED_ASIDE", display: true, attribution: "agent" },
				{ deliverAs: "aside" },
			);
			await settle();
			expect(dispatched).toBe(false);
			expect(attempted).toBe(true);
		});
	}
});
