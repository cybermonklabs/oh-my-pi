/**
 * RPC runtime for the teardown test of a session persistence failure still latched at shutdown: `runRpcMode` over a
 * real SDK session, the same two cases as print mode's rows. `argv[2]` names the failure: `unknown`, an atomic batch
 * whose write reached the session file while its outcome was reported unknown, latched before RPC started;
 * `refused`, an entry still unsaved when the session is disposed. The file system refuses every write of the session
 * file from the latch on (`unknown`) or from the dispose on (`refused`): a directory takes the file's path, so a
 * whole write's rename onto it and an append's reopen of it fail, and no later write settles the failure. The
 * client's stdin EOF ends the process through RPC teardown, which reports on stderr.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteOutcomeUnknownError } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const cwd = process.cwd();
const failure = process.argv[2];
const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
await sessionManager.ensureOnDisk();
sessionManager.appendMessage({
	role: "assistant",
	content: [{ type: "text", text: "seed" }],
	stopReason: "stop",
	timestamp: 1,
} as never);
await sessionManager.flush();
const file = sessionManager.getSessionFile();
if (!file) throw new Error("UNKNOWN: the session has no file");
/** From here the file system refuses every write of the session file. */
const refuseWrites = (): void => {
	fs.renameSync(file, `${file}.moved`);
	fs.mkdirSync(file);
};

if (failure === "unknown") {
	const storage = sessionManager.getStorage();
	const original = storage.writeLinesAtomic;
	const write = original?.bind(storage);
	if (!write) throw new Error("UNKNOWN: the session store has no writeLinesAtomic");
	// The batch's write lands, and its answer is lost: the store says the outcome is unknown. An entry of another
	// write lands with it. Only the batch's own write is replaced.
	storage.writeLinesAtomic = async (target, lines, options) => {
		storage.writeLinesAtomic = original;
		await write(target, lines, options);
		const entry = sessionManager.getEntry(sessionManager.appendCustomEntry("landed-with-the-batch", {}));
		if (!entry) throw new Error("UNKNOWN: the entry that lands with the batch was not staged");
		fs.appendFileSync(target, `${JSON.stringify(entry)}\n`);
		throw new SessionWriteOutcomeUnknownError(target, new Error("the COMMIT's answer was lost"));
	};
	const outcome = await sessionManager
		.appendEntriesAtomically(() => sessionManager.appendCustomEntry("batch-on-disk", {}))
		.then(
			() => "kept",
			(error: Error) => `${error.name}: ${error.message.slice(0, 200)}`,
		);
	if (!sessionManager.getPersistenceFailure())
		throw new Error(`UNKNOWN: the batch latched no persistence failure (the batch: ${outcome})`);
	refuseWrites();
}

const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager,
	authStorage,
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
	settings: await Settings.init({ inMemory: true, cwd }),
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});

const dispose = session.dispose.bind(session);
session.dispose = async () => {
	if (failure === "refused") {
		// The dispose writes this entry, and the file system refuses it: a refusal at shutdown, which no repair follows.
		refuseWrites();
		sessionManager.appendMessage({ role: "user", content: "refused-at-shutdown", timestamp: 2 } as never);
	}
	try {
		return await dispose();
	} catch (error) {
		const latched = sessionManager.getPersistenceFailure();
		process.stderr.write(
			`fixture: dispose rejected with ${toText(error)}; latched ${latched ? toText(latched) : "nothing"}; same ${error === latched}\n`,
		);
		throw error;
	}
};
await runRpcMode(session);

function toText(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message.slice(0, 160)}` : String(error);
}
