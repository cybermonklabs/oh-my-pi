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
const firstModel = Promise.withResolvers<void>();
const releaseFirstModel = Promise.withResolvers<void>();
const dequeued = Promise.withResolvers<string[]>();
const releaseDequeued = Promise.withResolvers<void>();
let parkDequeued = false;
const extension = await loadExtensionFromFactory(
	pi => {
		pi.registerCommand("bridge", {
			handler: async (args, ctx) => {
				ctx.ui.notify(JSON.stringify(await pi.sendUserInput(args)));
			},
		});
		pi.registerCommand("bridge-options", {
			handler: async (args, ctx) => {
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
			},
		});
		pi.registerCommand("withdraw", {
			handler: async (args, ctx) => {
				const host = ctx as { withdrawQueued?: WithdrawQueued };
				ctx.ui.notify(JSON.stringify(host.withdrawQueued?.(args.split(/\s+/)) ?? null));
			},
		});
		pi.registerCommand("dequeue", {
			handler: async (args, ctx) => {
				if (args === "wait") {
					await firstModel.promise;
					ctx.ui.notify(JSON.stringify("first model started"));
					return;
				}
				parkDequeued = true;
				releaseFirstModel.resolve();
				ctx.ui.notify(JSON.stringify(await dequeued.promise));
			},
		});
		pi.registerCommand("withdraw-and-abort", {
			handler: async (args, ctx) => {
				const result = ctx.withdrawQueued?.(args.split(/\s+/), { forInterrupt: true });
				ctx.abort();
				releaseDequeued.resolve();
				await session.waitForIdle();
				ctx.ui.notify(JSON.stringify(result ?? null));
			},
		});
		pi.registerCommand("inspect-transcript", {
			handler: async (_args, ctx) => {
				ctx.ui.notify(JSON.stringify(sessionManager.getBranch()));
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
		if (first && request.includes("hold RPC before dequeue")) {
			firstModel.resolve();
			await releaseFirstModel.promise;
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
agent.addBeforeModelCallHook(async () => {
	if (!parkDequeued) return;
	parkDequeued = false;
	dequeued.resolve(
		agent
			.peekUndeliveredQueuedMessages()
			.flatMap(message => (message.role === "user" && message.tag !== undefined ? [message.tag] : [])),
	);
	await releaseDequeued.promise;
});
await runRpcMode(session);
