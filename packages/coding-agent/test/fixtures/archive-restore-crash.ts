import { restoreArchivedSession } from "../../src/session/session-archive";
import { crash } from "./archive-crash-boundary";

const restored = await restoreArchivedSession(crash.archiveFile, crash.agentDir);
throw new Error(`Restore finished without reaching the crash barrier: ${JSON.stringify(restored)}`);
