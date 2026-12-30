/**
 * Quits a resumable interactive session, or exits through hard-exit/signal/fatal
 * cleanup, on a PTY the test is not reading. Abrupt exits can begin while running
 * or after an ordinary stop has released input but still holds undelivered restore bytes.
 *
 * Reports progress over IPC without holding anything up: `shutdown` as the
 * quit starts, `exit-cleanup` once it reaches postmortem's exit cleanup.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem } from "@oh-my-pi/pi-utils";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { pushTerminalTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { activeTerminalDriver } from "@oh-my-pi/pi-tui/driver/session";

const dir = process.argv[2];
if (!dir) throw new Error("usage: stalled-terminal-quit.ts <dir>");
const exitPath = process.argv[3] ?? "quit";
const stopFirst = exitPath.startsWith("stop-");
const trigger = stopFirst ? exitPath.slice("stop-".length) : exitPath;

initTheme();
await Settings.init({ inMemory: true, cwd: dir });
const modelRegistry = new ModelRegistry(await AuthStorage.create(path.join(dir, "auth.db")));
const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("expected bundled model");
const sessionManager = SessionManager.create(dir, path.join(dir, "sessions"));
const session = new AgentSession({
	agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages: [] } }),
	sessionManager,
	settings: Settings.isolated(),
	modelRegistry,
});
// One exchange puts the session on disk, so the quit prints the resume hint.
sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
sessionManager.appendMessage({
	role: "assistant",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	content: [{ type: "text", text: "yo" }],
	stopReason: "stop",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	api: "anthropic-messages",
	timestamp: Date.now(),
});
await sessionManager.ensureOnDisk();

// Registered before the driver, so this report runs only after terminal restoration.
if (exitPath !== "quit") {
	postmortem.installProcessHandlers();
	postmortem.register("report-terminal-handoff", () => {
		fs.writeSync(2, "\nterminal exit boundary\n");
	});
}

const mode = new InteractiveMode(session, "test");
await mode.shell.start({ theme: currentTheme, native: false });
pushTerminalTitle();
mode.shell.host!.driver.writeRaw("x".repeat(4 * 1024 * 1024));

// Registered last, so it runs first in the exit cleanup; it only reports.
postmortem.register("report-exit-cleanup", () => {
	process.send?.("exit-cleanup");
});
process.send?.("shutdown");
if (stopFirst) {
	let stopped = false;
	void mode.shell.host!.stop().then(() => {
		stopped = true;
	});
	while (activeTerminalDriver()) await Bun.sleep(1);
	if (stopped) throw new Error("ordinary hand-back drained before the terminal started reading");
	process.send?.("handoff-pending");
}
switch (trigger) {
	case "quit":
		await mode.shutdown();
		break;
	case "exit":
		process.exit(0);
		break;
	case "signal":
		process.kill(process.pid, "SIGTERM");
		await Bun.sleep(60_000);
		throw new Error("SIGTERM did not exit");
	case "fatal":
		await postmortem.fatal(new Error("terminal fatal fixture"));
		break;
	default:
		throw new Error(`unknown exit path: ${exitPath}`);
}
