/** A session that closes while `/pause` holds its memory's requests. Nothing here ends the process: it must end alone. */
import * as path from "node:path";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const [dir, endpoint] = process.argv.slice(2);
if (!dir || !endpoint) throw new Error("usage: pause-held-exit <dir> <endpoint>");
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Missing bundled test model: anthropic/claude-sonnet-4-5");

const auth = await AuthStorage.create(":memory:");
const settings = Settings.isolated({
	"memory.backend": "mnemopi",
	"mnemopi.scoping": "global",
	"mnemopi.dbPath": path.join(dir, "memory.db"),
	"mnemopi.autoRetain": false,
	"mnemopi.llmMode": "remote",
	"mnemopi.llmBaseUrl": endpoint,
	"mnemopi.llmApiKey": "fake",
	"mnemopi.llmModel": "review-model",
	"mnemopi.embeddingModel": "openai/text-embedding-3-small",
	"mnemopi.embeddingApiUrl": endpoint,
	"mnemopi.embeddingApiKey": "fake",
});
const session = new AgentSession({
	agent: new Agent({ initialState: { model, tools: [] } }),
	sessionManager: SessionManager.inMemory(dir),
	settings,
	modelRegistry: new ModelRegistry(auth, path.join(dir, "models.yml")),
});
await mnemopiBackend.start({ session, settings, agentDir: dir, modelRegistry: session.modelRegistry, taskDepth: 0 });
const memory = getMnemopiSessionState(session)?.memory;
if (!memory) throw new Error("Expected a Mnemopi session state");
await memory.flushExtractions();

const held = Promise.withResolvers<void>();
const wait = agentPauseGate.waitUntilResumed;
agentPauseGate.waitUntilResumed = signal => {
	held.resolve();
	return wait.call(agentPauseGate, signal);
};
agentPauseGate.pause();
await memory.remember("Sam works at Globex.", { extract: true });
await held.promise;
console.log("held");
await session.dispose();
auth.close();
console.log("closed");
