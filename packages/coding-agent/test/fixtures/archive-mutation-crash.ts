import * as path from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { crash } from "./archive-crash-boundary";

const { archiveFile, agentDir, boundary } = crash;
setAgentDir(agentDir);
const manager = await SessionManager.open(archiveFile, undefined, undefined, {
	suppressBreadcrumb: true,
	throwIfMissing: true,
});
if (boundary.startsWith("rewrite-")) await manager.setSessionName("crash title", "user");
else await manager.moveTo(path.join(agentDir, "moved-project"), path.join(agentDir, "moved-sessions"));
throw new Error(`Session mutation finished without reaching crash barrier: ${boundary}`);
