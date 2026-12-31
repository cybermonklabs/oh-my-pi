import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Shell, type ShellRunResult } from "@oh-my-pi/pi-natives";

// Real RPC dispatch, session queues, native bash runs and transcript storage. Three things are scripted:
// - The model: a turn whose last user text contains "hold the turn" streams until it is aborted; any other
//   turn answers at once.
// - The shell's word on a stop: a command containing "# abandoned-stop" runs natively, but its cancel ends
//   the run's promise with the result a native shell gives when it gives up on a run with no word of its
//   end (`stopUnconfirmed`), while the command goes on; the shell's abort reaches nothing. The command's
//   own marker files show when it really ended.
// - A run that never ends: a command containing "# never-ends" writes `ready` and its run never settles,
//   as a runaway read whose stop the shell never confirms.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
// The delay only bounds a leaked process: the mock honours the turn's abort signal.
const held: MockResponse = { content: ["Started"], delayMs: 600_000 };
const mock = createMockModel({
	handler: context => {
		const user = context.messages.findLast(message => message.role === "user");
		const text =
			typeof user?.content === "string"
				? user.content
				: (user?.content ?? []).map(part => (part.type === "text" ? part.text : "")).join("");
		return text.includes("hold the turn") ? held : { content: ["Handled"] };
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
	sessionManager: SessionManager.inMemory(cwd),
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
});

const nativeRun = Shell.prototype.run;
const nativeAbort = Shell.prototype.abort;
const abandoned = new WeakSet<Shell>();
Shell.prototype.run = function (options, onChunk) {
	// A run that never ends, as a runaway read: it writes `ready` and its promise never settles.
	if (options.command.includes("# never-ends")) {
		return Bun.write(path.join(cwd, "ready"), "running").then(() => Promise.withResolvers<ShellRunResult>().promise);
	}
	if (!options.command.includes("# abandoned-stop")) return nativeRun.call(this, options, onChunk);
	abandoned.add(this);
	const running = nativeRun.call(this, { ...options, signal: undefined }, onChunk);
	void running.finally(() => abandoned.delete(this)).catch(() => undefined);
	const gaveUp = Promise.withResolvers<ShellRunResult>();
	(options.signal as AbortSignal | undefined)?.addEventListener(
		"abort",
		() =>
			gaveUp.resolve({
				exitCode: 143,
				cancelled: true,
				timedOut: false,
				exited: false,
				movedCwd: false,
				errexit: false,
				outputIncomplete: false,
				jobs: [],
				stopUnconfirmed: true,
			}),
		{ once: true },
	);
	return Promise.race([running, gaveUp.promise]);
};
Shell.prototype.abort = function () {
	return abandoned.has(this) ? Promise.resolve() : nativeAbort.call(this);
};

await runRpcMode(session);
