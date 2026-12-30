import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { cfgAsyncEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

// Real SDK session and RPC dispatch for the retry-end notice row: every request fails with a server error, so one
// retry runs and the spent budget's close ends it. With OMP_TEST_REFUSE_BRANCH_END=1, each read of the stored
// branch's end inside the retry policy is refused (REFUSAL), as a session read from its newest compaction on refuses
// it once its resume record no longer holds.
// The row states these texts itself: importing this module would start RPC mode in the test's process.
const OVERLOAD = "503 service unavailable: overloaded_error";
const REFUSAL = "The stored branch end could not be read";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!MODEL) throw new Error("bundled test model missing");

const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = Settings.isolated({
	"compaction.enabled": false,
	"retry.baseDelayMs": 1,
	"retry.maxRetries": 1,
	"retry.modelFallback": false,
});
cfgAsyncEnabled.set(settings, false);

const sessionManager = SessionManager.inMemory(cwd);
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager,
	authStorage,
	modelRegistry,
	settings,
	model: MODEL,
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});

const mock = createMockModel();
session.agent.streamFn = (model, context, options) => {
	mock.push({ throw: OVERLOAD });
	return mock.stream(model, context, options);
};

if (process.env.OMP_TEST_REFUSE_BRANCH_END === "1") {
	let armed = false;
	const isLoaded = sessionManager.isHistoryLoaded.bind(sessionManager);
	const read = sessionManager.readReducer.bind(sessionManager);
	sessionManager.isHistoryLoaded = () => (armed ? false : isLoaded());
	sessionManager.readReducer = ((...args: Parameters<typeof read>) => {
		if (armed && args[0] === lastMessageReducer) throw new Error(REFUSAL);
		return read(...args);
	}) as typeof sessionManager.readReducer;
	const handle = TurnRecovery.prototype.handleRetryableError;
	TurnRecovery.prototype.handleRetryableError = async function (this: TurnRecovery, message, options) {
		armed = true;
		try {
			return await handle.call(this, message, options);
		} finally {
			armed = false;
		}
	};
}

await runRpcMode(session);
