import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC mode over a stored session with a scripted model and one extension command, `/leave <new|switch|reload>`:
// it leaves the session and waits for that, as an extension's command may. It notifies the client ("leaving") once the
// outgoing session is being saved, and the save goes on only when the session has answered one steer and one follow-up.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const sessionManager = SessionManager.create(cwd, cwd);
const runtime = new ExtensionRuntime();
const answered = Promise.withResolvers<void>();

const extension = await loadExtensionFromFactory(
	pi => {
		pi.registerCommand("leave", {
			handler: async (how, ctx) => {
				// `/new` saves the session it leaves by the one, a switch and a reload by the other.
				for (const save of ["saveBeforeNewSession", "flushBeforeLeaving"] as const) {
					const saveSession = sessionManager[save].bind(sessionManager);
					sessionManager[save] = async () => {
						session.emitNotice("info", "leaving");
						await answered.promise;
						return saveSession();
					};
				}
				if (how === "new") await ctx.newSession();
				else if (how === "switch") await ctx.switchSession(SessionManager.createEmptySessionFile(cwd));
				else await ctx.reload();
			},
		});
	},
	cwd,
	new EventBus(),
	runtime,
	"refused-input",
);
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: createMockModel({ handler: () => ({ content: ["Done"] }) }).stream,
	}),
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
	modelRegistry,
	extensionRunner: new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry),
});
let pending = 2;
const settle = (): void => {
	if (--pending === 0) answered.resolve();
};
const { steer, followUp } = session;
session.steer = (...args) => steer.apply(session, args).finally(settle);
session.followUp = (...args) => followUp.apply(session, args).finally(settle);
await runRpcMode(session);
