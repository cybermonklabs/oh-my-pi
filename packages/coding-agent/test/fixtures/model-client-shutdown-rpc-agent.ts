import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { lspSessionOwners } from "@oh-my-pi/pi-coding-agent/lsp/session";
import { mnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";

// Real RPC mode over a `createAgentSession` session whose embedding client fails to shut down at the process exit,
// the dispose that ends RPC mode. MODEL_CLIENT_RPC_STORE="broken": the session's store keeps failing too, so the
// transcript's close fails as well: its directory is replaced by a regular file, and the failure is latched.
// MODEL_CLIENT_RPC_LSP="empty-aggregate": the LSP session's dispose rejects with an AggregateError that names no error.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const brokenStore = Bun.env.MODEL_CLIENT_RPC_STORE === "broken";
const sessionManager = brokenStore
	? SessionManager.create(cwd, path.join(cwd, "sessions"))
	: SessionManager.inMemory(cwd);
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	authStorage,
	modelRegistry,
	sessionManager,
	settings: Settings.isolated({}),
	model: getBundledModel("openai", "gpt-4o-mini"),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	skipPythonPreflight: true,
});
mnemopiEmbedClient.terminate = async () => {
	throw new Error("embedding worker would not stop");
};
if (Bun.env.MODEL_CLIENT_RPC_LSP === "empty-aggregate") {
	const lsp = lspSessionOwners.get(session);
	if (!lsp) throw new Error("Expected createAgentSession to record the session's LSP session");
	lsp.dispose = async () => {
		throw new AggregateError([], "LSP reported a failure without its errors");
	};
}
if (brokenStore) {
	sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
	sessionManager.appendMessage(createAssistantMessage("yo"));
	await sessionManager.ensureOnDisk();
	const sessionDir = path.dirname(sessionManager.getSessionFile()!);
	await fs.rm(sessionDir, { recursive: true, force: true });
	await Bun.write(sessionDir, "not a directory\n");
	await sessionManager.rewriteEntries().catch(() => undefined);
	if (!sessionManager.getPersistenceFailure()) throw new Error("Expected the broken store to latch its failure");
}
process.stderr.write("model-client-shutdown-rpc-agent: RPC mode starts\n");
await runRpcMode(session);
