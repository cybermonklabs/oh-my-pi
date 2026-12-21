// Evaluated before the real entry. Faults a test posts on the channel for the subagent homed on this worker whose
// transcript is `file`, each answered on the channel:
// - "owe-edit": the session owes the rewrite of an in-place edit, as a store that refused the rewrite leaves it; then
//   this worker's file storage refuses the next `refusals` whole writes, or, with `crash`, stops the worker at the next.
// - "compact": the session's transcript grows past the size a resume reads from its newest compaction's cut, and ends
//   with a compaction, so a revive reads it from that cut on.
// - "history": nothing; the answer says whether the session holds the entries before its newest compaction's cut.
// - "owe-header": a header change the session owes, whose rewrite could not read the entries before the cut.
// - "dispose": main's next dispose of the session hangs, or stops the worker (`crash`).
// Tests import this module's types only: importing it would patch their own thread.
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { SESSION_HOST_SERVE } from "../../src/thread/session-publisher";

export const SUBAGENT_SESSION_FAULT_CHANNEL = "omp-test-subagent-session-fault";

export type SubagentSessionFault =
	| { kind: "owe-edit"; file: string; edit: string; refusals: number; crash?: boolean }
	| { kind: "compact"; file: string }
	| { kind: "history"; file: string }
	| { kind: "owe-header"; file: string; key: string }
	| { kind: "dispose"; file: string; fault: "hang" | "crash" };

export interface SubagentSessionFaultAnswer {
	/** The session owes a rewrite a close writes (`SessionManager.closeOwesRewrite`). */
	owed?: boolean;
	/** The session holds every entry of its transcript (`SessionManager.isHistoryLoaded`). */
	historyLoaded?: boolean;
}

const managers: WeakRef<SessionManager>[] = [];
const appendMessage = SessionManager.prototype.appendMessage;
SessionManager.prototype.appendMessage = function (this: SessionManager, ...args) {
	if (!managers.some(ref => ref.deref() === this)) managers.push(new WeakRef(this));
	return appendMessage.apply(this, args);
};

/** The newest manager of `file`: a revive opens another one for the same transcript. */
function managerOf(file: string): SessionManager | undefined {
	return managers.map(ref => ref.deref()).findLast(held => held?.getSessionFile() === file);
}

let refusals = 0;
let crashAtWrite = false;
const writeLinesAtomic = FileSessionStorage.prototype.writeLinesAtomic;
FileSessionStorage.prototype.writeLinesAtomic = async function (this: FileSessionStorage, ...args) {
	if (crashAtWrite) return crash("a whole write");
	if (refusals > 0) {
		refusals--;
		throw Object.assign(new Error("ENOSPC: synthetic publish failure"), { code: "ENOSPC" });
	}
	return writeLinesAtomic.apply(this, args);
};

const disposeFaults = new Map<string, "hang" | "crash">();
const dispose = SESSION_HOST_SERVE.dispose;
SESSION_HOST_SERVE.dispose = (publisher, ...args) => {
	const fault = disposeFaults.get(publisher.session.sessionManager.getSessionFile() ?? "");
	if (fault === "crash") return crash("a dispose");
	if (fault === "hang") return Promise.withResolvers<void>().promise;
	return dispose(publisher, ...args);
};

/** Stop this worker with an uncaught error; what it was doing never settles. */
function crash(during: string): Promise<never> {
	setTimeout(() => {
		throw new Error(`fixture crash during ${during}`);
	}, 0);
	return Promise.withResolvers<never>().promise;
}

/** The next chunked read of `storage` fails with an I/O error; the reads after it go through. */
function failNextRead(storage: FileSessionStorage): void {
	const readChunks = storage.readChunks.bind(storage);
	let failNext = true;
	storage.readChunks = ((...args: Parameters<typeof readChunks>) => {
		if (failNext) {
			failNext = false;
			throw new Error("EIO: i/o error, read");
		}
		return readChunks(...args);
	}) as typeof readChunks;
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text", text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function apply(manager: SessionManager, fault: SubagentSessionFault): Promise<void> {
	switch (fault.kind) {
		case "owe-edit": {
			const answer = manager
				.getEntries()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!answer) return;
			manager.updateEntryBody(answer.id, entry => {
				if (entry.type === "message" && entry.message.role === "assistant") {
					entry.message.content = [{ type: "text", text: fault.edit }];
				}
			});
			refusals = 1;
			await manager.rewriteEntries().catch(() => {});
			refusals = fault.refusals;
			crashAtWrite = fault.crash === true;
			return;
		}
		case "compact": {
			const padded: string[] = [];
			for (let n = 0; n < 320; n++) {
				padded.push(
					manager.appendMessage(
						n % 2 === 0
							? { role: "user", content: `request ${n} ${"r".repeat(3800)}`, timestamp: Date.now() }
							: assistant(`answer ${n} ${"a".repeat(3700)}`),
					),
				);
			}
			manager.appendCompaction("summary", undefined, padded.at(-10)!, 1000);
			manager.appendMessage({ role: "user", content: "the last request", timestamp: Date.now() });
			manager.appendMessage(assistant("the last answer"));
			await manager.flush();
			return;
		}
		case "history":
			return;
		case "owe-header":
			failNextRead(manager.getStorage() as FileSessionStorage);
			await manager.setTaskPromptCacheKey(fault.key).catch(() => {});
			return;
		case "dispose":
			disposeFaults.set(fault.file, fault.fault);
			return;
	}
}

const channel = new BroadcastChannel(SUBAGENT_SESSION_FAULT_CHANNEL);
channel.addEventListener("message", event => {
	const fault = (event as MessageEvent<SubagentSessionFault>).data;
	void (async () => {
		const manager = managerOf(fault.file);
		if (manager) await apply(manager, fault);
		channel.postMessage({
			owed: manager?.closeOwesRewrite(),
			historyLoaded: manager?.isHistoryLoaded(),
		} satisfies SubagentSessionFaultAnswer);
	})();
});
