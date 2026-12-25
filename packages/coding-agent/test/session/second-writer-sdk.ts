/**
 * A second process that opens a stored session through the SDK, as an embedder sets it up the CLI's way: the store
 * the environment configures (`installConfiguredSessionStorage`), `SessionManager.open` on it, `createAgentSession`
 * on that manager, one write (`setSessionName`), then a clean dispose. argv[2] is JSON: `{ file, sessionDir, cwd,
 * name, allowUnleasedResume? }`; the last is the SDK call's opt-in to resume on a store that takes no ownership lease.
 * It prints one JSON line, `{ sessionId, sessionFile, error? }` after the write, or `{ refusal }` when
 * `createAgentSession` refused the session, and exits 0.
 */
import { Settings } from "../../src/config/settings";
import { type CreateAgentSessionResult, createAgentSession } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { installConfiguredSessionStorage } from "../../src/session/session-storage-config";

const config: { file: string; sessionDir: string; cwd: string; name: string; allowUnleasedResume?: boolean } =
	JSON.parse(process.argv[2] ?? "{}");

const storage = await installConfiguredSessionStorage(config.cwd);
if ("refresh" in storage && typeof storage.refresh === "function") await storage.refresh();

const manager = await SessionManager.open(config.file, config.sessionDir, storage);
let created: CreateAgentSessionResult;
try {
	created = await createAgentSession({
		cwd: config.cwd,
		sessionManager: manager,
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
		settings: Settings.isolated({ "compaction.enabled": false }),
		allowUnleasedResume: config.allowUnleasedResume === true,
	});
} catch (err) {
	await manager.close().catch(() => undefined);
	await storage.drain().catch(() => undefined);
	process.stdout.write(`${JSON.stringify({ refusal: err instanceof Error ? err.message : String(err) })}\n`);
	process.exit(0);
}
const { session } = created;
let error: string | undefined;
try {
	await session.setSessionName(config.name, "user");
	await session.sessionManager.flush();
} catch (err) {
	error = err instanceof Error ? err.message : String(err);
}
const report = {
	sessionId: session.sessionManager.getSessionId(),
	sessionFile: session.sessionManager.getSessionFile(),
	error,
};
await session.dispose();
await storage.drain().catch(() => undefined);
process.stdout.write(`${JSON.stringify(report)}\n`);
process.exit(0);
