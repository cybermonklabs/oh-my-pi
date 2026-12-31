/**
 * RPC runtime for the teardown test of a session persistence failure still latched at shutdown: `runRpcMode` over a
 * real agent session, the same two cases as print mode's rows. `argv[2]` names the failure: `unknown`, an atomic batch
 * whose write reached the session file while its outcome was reported unknown, latched before RPC started;
 * `refused`, an entry still unsaved when the session is disposed. From the latch on (`unknown`) or from the dispose on
 * (`refused`) every write of the session fails with ENOSPC: each whole-file write of the session store, and each write
 * to a descriptor open on a file under the session directory (the append writer's). Neither a repair nor a move of
 * the session gets past it, and no later write settles the failure; RPC frames and stderr still go out. The client's
 * stdin EOF ends the process through RPC teardown, which reports on stderr. Linux only: a descriptor's file is read
 * from `/proc/self/fd`.
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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
/** From here every write of the session fails (see the header). */
const refuseWrites = (): void => {
	const refusal = (): never => {
		throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
	};
	const storage = sessionManager.getStorage();
	storage.writeTextSync = refusal;
	storage.writeLinesSync = refusal;
	storage.writeText = async () => refusal();
	storage.writeTextAtomic = async () => refusal();
	storage.writeLinesAtomic = async () => refusal();
	const sessions = path.dirname(file);
	const opensSessionFile = (fd: number): boolean => {
		try {
			return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(sessions);
		} catch {
			return false;
		}
	};
	const { writeSync } = fs;
	spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: unknown[]) =>
		opensSessionFile(fd) ? refusal() : Reflect.apply(writeSync, fs, [fd, ...rest])) as typeof fs.writeSync);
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
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: createMockModel({ responses: [] }).stream,
	}),
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
});

const dispose = session.dispose.bind(session);
session.dispose = async () => {
	if (failure === "refused") {
		// The dispose writes this entry, and the file system refuses it: a refusal at shutdown, which no repair follows.
		refuseWrites();
		sessionManager.appendMessage({ role: "user", content: "refused-at-shutdown", timestamp: 2 } as never);
	}
	try {
		await dispose();
		const latched = sessionManager.getPersistenceFailure();
		process.stderr.write(`fixture: dispose resolved; latched ${latched ? toText(latched) : "nothing"}\n`);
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
