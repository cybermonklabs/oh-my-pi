import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Shell } from "@oh-my-pi/pi-natives";

// Real SDK session (the Bash tool and its session wiring), RPC dispatch and native bash runs. Two things are
// scripted:
// - The model: a turn whose last message is the user's and holds `<cmd>COMMAND</cmd>` calls the Bash tool with
//   COMMAND; any other turn (the tool's result included) answers "done" at once. Each turn is logged on stderr.
// - The shell's cancel: a command containing "# ignores-cancel" runs natively, but neither its cancel nor the
//   shell's abort reaches it, so it goes on until it ends by itself; its run's promise settles only then. The
//   command's own marker files show when it really ended.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");

const nativeRun = Shell.prototype.run;
const nativeAbort = Shell.prototype.abort;
const ignoring = new WeakSet<Shell>();
Shell.prototype.run = function (options, onChunk) {
	if (!options.command.includes("# ignores-cancel")) return nativeRun.call(this, options, onChunk);
	ignoring.add(this);
	return nativeRun.call(this, { ...options, signal: undefined }, onChunk).finally(() => ignoring.delete(this));
};
Shell.prototype.abort = function () {
	return ignoring.has(this) ? Promise.resolve() : nativeAbort.call(this);
};

const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
	settings: Settings.isolated({ "compaction.enabled": false }),
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
	toolNames: ["bash"],
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});
let calls = 0;
const mock = createMockModel({
	handler: context => {
		// The user's turn: the messages after the last non-user one (the session can add its own after the prompt).
		const messages = context.messages;
		let start = messages.length;
		while (start > 0 && messages[start - 1]?.role === "user") start--;
		const text = JSON.stringify(messages.slice(start).map(message => message.content));
		console.error(`mock turn: last=${messages.at(-1)?.role} user=${text.slice(0, 300)}`);
		const match = /<cmd>(.*?)<\/cmd>/s.exec(text);
		if (!match) return { content: ["done"] };
		// The match is of the JSON text: decode its escapes.
		const command = JSON.parse(`"${match[1]}"`) as string;
		return {
			content: [{ type: "toolCall", id: `call-${++calls}`, name: "bash", arguments: { command } }],
		};
	},
});
session.agent.streamFn = mock.stream;
await runRpcMode(session);
