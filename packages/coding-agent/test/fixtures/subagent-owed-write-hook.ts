// Evaluated before the real entry. On a request posted on the channel, has the subagent homed on this worker whose
// transcript is `file` owe the rewrite of an in-place edit, as a store that refused the rewrite leaves it, then has
// this worker's file storage refuse the next `refusals` whole writes, or, with `crash`, stop the worker at the next
// one. It answers whether the session owes the rewrite. Tests import this module's types only: importing it would
// patch their own thread.
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";

export const SUBAGENT_OWED_WRITE_CHANNEL = "omp-test-subagent-owed-write";

export interface SubagentOwedWriteRequest {
	file: string;
	edit: string;
	refusals: number;
	crash?: boolean;
}

export interface SubagentOwedWriteAnswer {
	owed: boolean;
}

const managers: WeakRef<SessionManager>[] = [];
const appendMessage = SessionManager.prototype.appendMessage;
SessionManager.prototype.appendMessage = function (this: SessionManager, ...args) {
	if (!managers.some(ref => ref.deref() === this)) managers.push(new WeakRef(this));
	return appendMessage.apply(this, args);
};

let refusals = 0;
let crash = false;
const writeLinesAtomic = FileSessionStorage.prototype.writeLinesAtomic;
FileSessionStorage.prototype.writeLinesAtomic = async function (this: FileSessionStorage, ...args) {
	if (crash) {
		setTimeout(() => {
			throw new Error("fixture crash during a whole write");
		}, 0);
		return Promise.withResolvers<void>().promise;
	}
	if (refusals > 0) {
		refusals--;
		throw Object.assign(new Error("ENOSPC: synthetic publish failure"), { code: "ENOSPC" });
	}
	return writeLinesAtomic.apply(this, args);
};

const channel = new BroadcastChannel(SUBAGENT_OWED_WRITE_CHANNEL);
channel.addEventListener("message", event => {
	const request = (event as MessageEvent<SubagentOwedWriteRequest>).data;
	void (async () => {
		const manager = managers.map(ref => ref.deref()).find(held => held?.getSessionFile() === request.file);
		const answer = manager
			?.getEntries()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!manager || !answer) {
			channel.postMessage({ owed: false } satisfies SubagentOwedWriteAnswer);
			return;
		}
		manager.updateEntryBody(answer.id, entry => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				entry.message.content = [{ type: "text", text: request.edit }];
			}
		});
		refusals = 1;
		await manager.rewriteEntries().catch(() => {});
		refusals = request.refusals;
		crash = request.crash === true;
		channel.postMessage({ owed: !manager.captureState().owedNothing } satisfies SubagentOwedWriteAnswer);
	})();
});
