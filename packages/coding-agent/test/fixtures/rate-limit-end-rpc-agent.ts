import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { refusedOrAnswered } from "../helpers/rate-limit-refusal";

// Real RPC mode over a session whose model refuses every request with a 429 that states a wait of 3 s. The settings
// arrive as JSON in argv, and make that wait too long, so a turn ends at its first refusal. With "partial" after them,
// the 429 comes after a thought and the start of an answer.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: [], tools: [] },
	convertToLlm,
	streamFn: model =>
		refusedOrAnswered(
			model,
			3,
			process.argv[3] === "partial"
				? [
						{ type: "thinking", thinking: "Hm." },
						{ type: "text", text: "It starts" },
					]
				: [],
		),
});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.inMemory(cwd),
	settings: Settings.isolated({ "compaction.enabled": false, ...JSON.parse(process.argv[2] ?? "{}") }),
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
});
await runRpcMode(session);
