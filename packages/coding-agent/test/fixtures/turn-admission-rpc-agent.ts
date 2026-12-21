import { existsSync, watch, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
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
import { untilAborted } from "@oh-my-pi/pi-utils";

const cwd = process.cwd();
const localWake = process.argv.includes("--local-wake");
const retry = process.argv.includes("--retry");
const manualRetry = process.argv.includes("--manual-retry");
const auth = await AuthStorage.create(":memory:");
auth.keys.setRuntime("anthropic", "test-key");
const settings = Settings.isolated({
	"compaction.enabled": false,
	...(retry
		? {
				"features.unexpectedStopDetection": "none",
				"retry.enabled": true,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			}
		: {}),
});
const modelRegistry = new ModelRegistry(auth, undefined, { settings });
const sessionManager = SessionManager.inMemory(cwd);
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		if (process.argv.includes("--unrestricted")) return;
		const localWaiting = localWake ? Promise.withResolvers<void>() : undefined;
		if (localWaiting) {
			pi.on("session_start", () => {
				pi.sendMessage(
					{ customType: "test-local-wake", content: "Local wake", display: true },
					{ triggerTurn: true },
				);
				return localWaiting.promise;
			});
		}
		const announce = async (id: string, rpcRequestId?: string) => {
			await Bun.write("waiting.tmp", JSON.stringify({ id, rpcRequestId }));
			await rename("waiting.tmp", "waiting");
		};
		// Keep the basic fixture runnable on hosts that predate admission.
		pi.registerTurnAdmission?.(
			async ({ id, source, rpcRequestId, signal }) => {
				const isLocal = localWake && source === "extension";
				const isRetry = source === "automatic-retry";
				const release = isLocal ? "allow-local" : isRetry ? "allow-retry" : "allow";
				const allowed = Promise.withResolvers<void>();
				const watcher = watch(cwd, () => {
					if (existsSync(release)) allowed.resolve();
				});
				watcher.once("error", allowed.reject);
				if (existsSync(release)) allowed.resolve();
				try {
					if (isLocal) localWaiting?.resolve();
					await Promise.all([
						(!localWake && !isRetry) || source === "manual-retry" ? announce(id, rpcRequestId) : undefined,
						untilAborted(signal, allowed.promise),
					]);
				} finally {
					watcher.close();
					if (signal.aborted) writeFileSync("aborted", id);
				}
			},
			localWake && !manualRetry
				? {
						// The RPC is observable while it waits behind the local run,
						// without asking for an ordinary permit before its turn.
						async tryReserved({ id, rpcRequestId }) {
							await announce(id, rpcRequestId);
							return false;
						},
					}
				: undefined,
		);
	},
	cwd,
	new EventBus(),
	runtime,
	"turn-admission-test",
);
const remoteFailure = {
	stopReason: "error",
	errorMessage: "400 invalid_request_error: scripted remote failure",
} as const;
const mock = createMockModel({
	responses:
		localWake || manualRetry
			? [
					...(manualRetry ? [remoteFailure] : []),
					...(localWake ? [{ content: ["Local wake completed."] }] : []),
					remoteFailure,
				]
			: retry
				? [{ throw: "503 service unavailable: overloaded_error" }, { content: ["Recovered after retry."] }]
				: undefined,
	handler: { content: ["Done"] },
});
const agent = new Agent({
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"] },
	getApiKey: () => "test-key",
	streamFn: mock.stream,
});
if (manualRetry) await agent.prompt("Original failed prompt.");
const session = new AgentSession({
	agent,
	settings,
	sessionManager,
	modelRegistry,
	extensionRunner: new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry),
});
await runRpcMode(session);
