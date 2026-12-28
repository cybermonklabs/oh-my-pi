/**
 * A process that drops a refused session transition's derived rejection (`dropped`), or drops an unrelated rejection
 * after a refusal (`unrelated`), then reports whether it is still alive. Run by session-transition-admission.test.ts
 * in its own process, as the process-wide rejection handler is the thing under test.
 */
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/sdk";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const mode = process.argv[2] === "unrelated" ? "unrelated" : "dropped";
// As the CLI does: an unhandled rejection no interceptor consumes ends the process.
postmortem.installProcessHandlers();
const dir = TempDir.createSync("@omp-dropped-refusal-");
const authStorage = createInMemoryAuthStorage();
const { session } = await createAgentSession({
	cwd: dir.path(),
	agentDir: dir.path(),
	authStorage,
	modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
	sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
	settings: Settings.isolated(),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	skipPythonPreflight: true,
});
let armed = true;
session.setSessionSwitchReconciler(async () => {
	if (!armed) return;
	armed = false;
	// A transition of this session from its own reconciler: refused. The async wrapper's promise rejects with the
	// refusal and nothing handles it.
	void (async () => {
		await session.newSession();
	})();
	if (mode === "unrelated") void Promise.reject(new Error("unrelated rejection"));
});
await session.newSession();
// Past the turn in which the dropped rejections reach the process-wide handler.
await new Promise<void>(resolve => setTimeout(resolve, 200));
process.stdout.write("ALIVE\n");
dir.removeSync();
process.exit(0);
