import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord } from "@oh-my-pi/pi-utils";
import { fileBlobTier } from "../helpers/file-blob-tier";

const root = process.argv[2];
const sessionFile = process.argv[3];
const manifest = process.argv[4];
if (!root || !sessionFile || !manifest) throw new Error("Expected temp root, session file and blob manifest");
process.chdir(root);
const files: [string, string][] = await Bun.file(manifest).json();
const storage = Object.assign(new FileSessionStorage(), { blobTier: fileBlobTier(new Map(files)) });
const sessionManager = await SessionManager.open(sessionFile, path.dirname(sessionFile), storage, {
	suppressBreadcrumb: true,
	throwIfMissing: true,
});
const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
const agent = new Agent({
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: [], tools: [] },
	streamFn: () => {
		throw new Error("Image retrieval must not call a model");
	},
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
});
agent.replaceMessages(session.buildDisplaySessionContext().messages);
for (const message of session.messages) {
	if (message.role === "user" && Array.isArray(message.content)) {
		for (const block of message.content) Object.freeze(block);
	}
	const payload = "providerPayload" in message ? message.providerPayload : undefined;
	if (!isRecord(payload) || !Array.isArray(payload.items)) continue;
	for (const item of payload.items) {
		if (!isRecord(item) || !Array.isArray(item.content)) continue;
		for (const part of item.content) if (isRecord(part)) Object.freeze(part);
	}
}
if (process.argv[5] === "deny-first-image") {
	const first = session.messages.find(message => message.role === "user");
	const content = first?.role === "user" && Array.isArray(first.content) ? first.content : [];
	const image = content.find(block => block.type === "image");
	const denied = image?.type === "image" ? image.data.slice(12) : undefined;
	const get = BlobStore.prototype.get;
	BlobStore.prototype.get = function (this: BlobStore, hash: string, verifyHash?: boolean) {
		if (hash === denied) throw new Error("get_entries read an image before its since cursor");
		return get.call(this, hash, verifyHash);
	};
}
await runRpcMode(session);
