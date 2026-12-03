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
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { WithdrawQueued } from "./queued-withdrawal";

// Real RPC mode; only the model response is scripted. A bridge extension: `/bridge <text>` forwards
// `<text>` through `pi.sendUserInput` and reports the result as a `notify` UI request.
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const sessionManager = SessionManager.inMemory(process.cwd());
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		pi.registerCommand("bridge", {
			handler: async (args, ctx) => {
				if (args.startsWith("{")) {
					const input: unknown = JSON.parse(args);
					if (
						!isRecord(input) ||
						typeof input.text !== "string" ||
						typeof input.tag !== "string" ||
						(input.deliverAs !== "steer" && input.deliverAs !== "aside")
					) {
						throw new Error("Expected tagged steering or aside input");
					}
					const result = await pi.sendUserInput(input.text, { tag: input.tag, deliverAs: input.deliverAs });
					ctx.ui.notify(JSON.stringify(result));
				} else {
					ctx.ui.notify(JSON.stringify(await pi.sendUserInput(args)));
				}
			},
		});
		pi.registerCommand("withdraw", {
			handler: async (args, ctx) => {
				const host = ctx as { withdrawQueued?: WithdrawQueued };
				ctx.ui.notify(JSON.stringify(host.withdrawQueued?.(args.split(/\s+/)) ?? null));
			},
		});
	},
	process.cwd(),
	new EventBus(),
	runtime,
	"bridge",
);
const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
const requests: string[] = [];
const mock = createMockModel({
	handler: async context => {
		const first = requests.length === 0;
		const request = JSON.stringify(context.messages);
		requests.push(request);
		await Bun.write(path.join(process.cwd(), "model-requests.json"), `[${requests.join(",")}]`);
		if (first && request.includes("park the RPC turn")) {
			return { content: ["working"], delayMs: 60_000 };
		}
		return { content: ["ok"] };
	},
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	convertToLlm,
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
	extensionRunner,
});
await runRpcMode(session);
