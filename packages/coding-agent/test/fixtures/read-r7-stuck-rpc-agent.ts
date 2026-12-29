import * as path from "node:path";
import { Shell, type ShellRunResult } from "@oh-my-pi/pi-natives";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real RPC dispatch, native bash execution and transcript storage; model requests are forbidden.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const agent = new Agent({
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: [], tools: [] },
	convertToLlm,
	streamFn: () => {
		throw new Error("bash-rpc-agent must not call a model");
	},
});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.inMemory(cwd),
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
});
const nativeRun = Shell.prototype.run;
let firstRunSignal: AbortSignal | undefined;
Shell.prototype.run = function (options, onChunk) {
	if (options.command.includes("hold-reader-r7")) {
		return Bun.write(path.join(cwd, "ready"), "running").then(() => Promise.withResolvers<ShellRunResult>().promise);
	}
	const keepsPreviousSignal = process.env.PI_R7_STALE_ABORT_SIGNAL === "1";
	const runOptions =
		keepsPreviousSignal && options.command.includes("second-ran") ? { ...options, signal: firstRunSignal } : options;
	const run = nativeRun.call(this, runOptions, onChunk);
	if (!options.command.includes("r7-native-ended")) return run;
	firstRunSignal = options.signal as AbortSignal | undefined;
	return run.then(async result => {
		await Bun.write(path.join(cwd, "native-ended"), "");
		const release = Bun.file(path.join(cwd, "let-first-answer"));
		const deadline = performance.now() + 10_000;
		while (!(await release.exists())) {
			if (performance.now() >= deadline) throw new Error("test did not release the first answer");
			await Bun.sleep(20);
		}
		return result;
	});
};
const nativeAbort = Shell.prototype.abort;
Shell.prototype.abort = function () {
	void Bun.write(path.join(cwd, "abort-sent"), "");
	return nativeAbort.call(this);
};
await runRpcMode(session);
