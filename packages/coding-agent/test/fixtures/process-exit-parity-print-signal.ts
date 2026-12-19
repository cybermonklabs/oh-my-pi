/**
 * An `omp -p` process for the single-session parity row's end-state case: print mode over a session
 * `createAgentSession` made, on a file journal, whose provider has not answered when SIGTERM lands. postmortem's
 * signal handlers are installed, as the CLI installs them, and the run ends as `omp -p` ends it (`runPrintMode`, then
 * main's second close). The file `PARITY_TRACE` names gets one line per model client drop and per journal close; the
 * test reads the process's exit code and the files it left.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeSessionQuietly } from "@oh-my-pi/pi-coding-agent/main";
import { mnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { postmortem } from "@oh-my-pi/pi-utils";

const tracePath = process.env.PARITY_TRACE;
if (!tracePath) throw new Error("PARITY_TRACE is required");
const trace = (event: string): void => fs.appendFileSync(tracePath, `${event}\n`);

postmortem.installProcessHandlers();
const tinyTerminate = tinyTitleClient.terminate.bind(tinyTitleClient);
tinyTitleClient.terminate = async () => {
	trace("tiny");
	await tinyTerminate();
};
const embedTerminate = mnemopiEmbedClient.terminate.bind(mnemopiEmbedClient);
mnemopiEmbedClient.terminate = async () => {
	trace("embed");
	await embedTerminate();
};
const journalClose = SessionManager.prototype.close;
SessionManager.prototype.close = function (this: SessionManager, ...args: Parameters<SessionManager["close"]>) {
	trace("journal-close");
	return journalClose.apply(this, args);
};

const cwd = process.cwd();
const agentDir = path.join(cwd, "agent");
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
// The session streams through the global API registry: the mock provider is registered there.
registerMockApi();
let calls = 0;
const mock = createMockModel({
	provider: "anthropic",
	handler: () => {
		calls++;
		// SIGTERM lands while the provider request is in flight.
		if (calls === 1) setTimeout(() => process.kill(process.pid, "SIGTERM"), 300);
		return { delayMs: 60_000, content: ["never sent"] };
	},
});
const { session } = await createAgentSession({
	cwd,
	agentDir,
	modelRegistry,
	model: mock.model,
	sessionManager: SessionManager.create(cwd, path.join(agentDir, "sessions")),
	settings: Settings.isolated(),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});
const code = await runPrintMode(session, { mode: "text", messages: ["first"], processExit: true } as Parameters<
	typeof runPrintMode
>[1]);
await disposeSessionQuietly(session);
// As main ends `omp -p`: a signal already under way keeps its own exit status.
await postmortem.quit(code);
