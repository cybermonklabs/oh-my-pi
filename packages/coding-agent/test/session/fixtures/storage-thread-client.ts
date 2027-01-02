/**
 * A Bun worker that is one more client of a session storage thread, as a subagent worker is: it gets its ends from
 * the test (`StorageThreadHost.clientEnds`), opens a session on a `RemoteSessionStorage` over them, writes `count`
 * turns and answers once the manager has flushed them (with `announce`, it first answers `made`: the turns are made,
 * so spooled, and the flush is still to come). It then waits; `append` writes more turns and answers the same way,
 * and `close` closes the session (releasing its claim) and answers again. `spin` makes synchronous calls back to
 * back until one fails, and writes the time it failed into `woke`, so one call is held open when the storage thread
 * dies. Used by `sql-storage-thread.test.ts` and `storage-thread-process.ts`.
 */
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { StorageCapabilities, StorageClientEnds } from "@oh-my-pi/pi-coding-agent/session/storage-thread-protocol";
import { createAssistantMessage } from "../../helpers/agent-session-setup";

declare const self: Worker;

interface Start {
	type: "start";
	ends: StorageClientEnds;
	capabilities: StorageCapabilities;
	cwd: string;
	sessionDir: string;
	/** Write into this file instead of a new session. */
	file?: string;
	count: number;
	label: string;
	/** Answer `made` once the turns are made, before the flush. */
	announce?: boolean;
}

interface Spin {
	type: "spin";
	ends: StorageClientEnds;
	capabilities: StorageCapabilities;
	path: string;
	/** A shared `Float64Array` slot: the time the held call failed. */
	woke: SharedArrayBuffer;
}

interface Append {
	type: "append";
	count: number;
	label: string;
	/** Answer `made` once the turns are made, before the flush. */
	announce?: boolean;
}

let manager: SessionManager | undefined;

function turn(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

self.addEventListener("message", async (event: MessageEvent) => {
	const data = event.data as Start | Spin | Append | { type: "close" };
	try {
		if (data.type === "start") {
			// As a subagent worker's client: every entry its session makes is spooled on the storage thread.
			const storage = new RemoteSessionStorage(data.ends, data.capabilities, {
				onSyncFailure: error => error,
				spool: true,
			});
			manager = data.file
				? await SessionManager.open(data.file, data.sessionDir, storage)
				: SessionManager.create(data.cwd, data.sessionDir, storage);
			for (let i = 0; i < data.count; i++) manager.appendMessage(turn(`${data.label} ${i}`));
			// A session gets its file at its first assistant message (`#shouldHaveSessionFile`).
			manager.appendMessage(createAssistantMessage(`${data.label} reply`));
			if (data.announce) {
				self.postMessage({ type: "made", file: manager.getSessionFile(), sessionId: manager.getSessionId() });
			}
			await manager.flush();
			self.postMessage({ type: "flushed", file: manager.getSessionFile(), sessionId: manager.getSessionId() });
		} else if (data.type === "append") {
			if (!manager) throw new Error("no session");
			for (let i = 0; i < data.count; i++) manager.appendMessage(turn(`${data.label} ${i}`));
			manager.appendMessage(createAssistantMessage(`${data.label} reply`));
			if (data.announce) {
				self.postMessage({ type: "made", file: manager.getSessionFile(), sessionId: manager.getSessionId() });
			}
			await manager.flush();
			self.postMessage({ type: "flushed", file: manager.getSessionFile(), sessionId: manager.getSessionId() });
		} else if (data.type === "spin") {
			const storage = new RemoteSessionStorage(data.ends, data.capabilities, { onSyncFailure: error => error });
			// [0] the wake, [1] the time the test killed the storage thread, [2] a failure before that death.
			const woke = new Float64Array(data.woke);
			self.postMessage({ type: "spinning" });
			for (;;) {
				try {
					storage.existsSync(data.path);
				} catch {
					// A call that failed before the death is no death wake: it is reported as its own fault.
					if (woke[1] === 0) woke[2] = Date.now();
					else woke[0] = Date.now();
					break;
				}
			}
		} else if (data.type === "close") {
			await manager?.close();
			self.postMessage({ type: "closed" });
		}
	} catch (err) {
		self.postMessage({ type: "error", message: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
	}
});
