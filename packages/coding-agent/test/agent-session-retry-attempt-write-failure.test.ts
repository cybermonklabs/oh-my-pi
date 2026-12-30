/**
 * A retry policy that cannot write the failed turn of the attempt it retries. A session whose every request fails with
 * OVERLOAD, one retry, then the spent budget's close. Inside the FIRST retry policy call (the one that writes the
 * failed first attempt and records it as the retry's pending error):
 * - `index`: the read of the session's index of written turns is refused (the index made stale first), so the policy
 *   cannot check whether the turn is saved;
 * - `append`: the append of that turn throws before the session records the turn;
 * - `append-recorded`: the append throws after the session recorded the turn.
 * The user is told by one warning that names the turn by its error and the failure, and counts as one about a record
 * that may not be saved (`omp -p` exits 1 after it). With `index` or `append` the turn is not written; with
 * `append-recorded` it is in the session's memory, its next write saves it, and the warning says only that it may
 * not be saved yet. The retry goes on to the spent budget's close, which writes its own failed turn. Before, the throw
 * ended the run with "Post-turn maintenance failed: …", which named neither the turn nor that it was not saved. The
 * control refuses nothing.
 */
import { describe, expect, it, vi } from "bun:test";
import { dirname } from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { turnPersistenceReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { useKeptTurnSessions } from "./helpers/kept-turn-session";

const OVERLOAD = "503 service unavailable: overloaded_error";
const SPENT = `Retry budget exhausted after 1 retry: ${OVERLOAD}`;
const INDEX_REFUSED = "storage refused the read of the index of written turns";
const APPEND_REFUSED = "storage refused the append of the failed turn";

/** "settled" or "rejected: …"; a session that never settles reads "still pending", rather than hanging the file. */
async function inTenSeconds(work: Promise<unknown>): Promise<string> {
	const deadline = Promise.withResolvers<string>();
	const timer = setTimeout(() => deadline.resolve("still pending after 10000 ms"), 10_000);
	try {
		return await Promise.race([
			work.then(
				() => "settled",
				error => `rejected: ${error instanceof Error ? error.message : String(error)}`,
			),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

describe("a retry policy that cannot write the failed turn it retries", () => {
	const sessions = useKeptTurnSessions();

	async function firstAttemptRun(fault: "none" | "index" | "append" | "append-recorded") {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.modelFallback": false, "retry.maxRetries": 1 },
		});
		const notices: { source: string | undefined; message: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push({ source: event.source, message: event.message });
		});
		let armed = false;
		let calls = 0;
		const refused: string[] = [];
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (armed && fault === "index" ? false : isLoaded()));
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (armed && fault === "index" && args[0] === turnPersistenceReducer) {
				const stack = new Error().stack ?? "";
				if (stack.includes("buildPersistedMessageKeys")) {
					refused.push("index");
					throw new Error(INDEX_REFUSED);
				}
			}
			return read(...args);
		});
		const append = manager.appendMessage.bind(manager);
		vi.spyOn(manager, "appendMessage").mockImplementation((...args: Parameters<typeof append>) => {
			const [message] = args;
			if (
				armed &&
				(fault === "append" || fault === "append-recorded") &&
				message.role === "assistant" &&
				message.errorMessage === OVERLOAD
			) {
				refused.push(fault);
				if (fault === "append-recorded") append(...args);
				throw new Error(APPEND_REFUSED);
			}
			return append(...args);
		});
		const handle = TurnRecovery.prototype.handleRetryableError;
		const policy = vi.spyOn(TurnRecovery.prototype, "handleRetryableError");
		policy.mockImplementation(async function (this: TurnRecovery, message, options) {
			calls++;
			// A custom entry moves the leaf, so the policy's check rebuilds the index from the stored session.
			if (calls === 1 && fault === "index") manager.appendCustomEntry("retry-attempt-write-stale-index", {});
			armed = calls === 1 && fault !== "none";
			try {
				return await handle.call(this, message, options);
			} finally {
				armed = false;
			}
		});
		let prompt: string;
		let idle: string;
		try {
			prompt = await inTenSeconds(session.prompt("Answer while the server is down"));
			idle = await inTenSeconds(session.waitForIdle());
			await session.sessionManager.flush();
		} finally {
			policy.mockRestore();
		}
		const reopened = await SessionManager.open(file, dirname(file), undefined, { suppressBreadcrumb: true });
		try {
			const onDisk = reopened
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
						? [entry.message.errorMessage]
						: [],
				);
			return { prompt, idle, calls, refused, notices, warnings: session.unsavedRecordWarnings, onDisk };
		} finally {
			await reopened.close();
		}
	}

	it("writes both failed turns and warns of nothing when nothing is refused (control)", async () => {
		const run = await firstAttemptRun("none");
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.calls).toBe(2);
		expect(run.onDisk).toEqual([OVERLOAD, SPENT]);
		expect(run.notices).toEqual([]);
		expect(run.warnings).toBe(0);
	}, 30_000);

	it("names the failed turn it could not check, and the refused read, and the retry goes on", async () => {
		const run = await firstAttemptRun("index");
		console.log("index", JSON.stringify(run));
		expect(run.refused).toEqual(["index"]);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		// The retry went on to the spent budget's close.
		expect(run.calls).toBe(2);
		expect(run.onDisk).toEqual([SPENT]);
		expect(run.notices).toEqual([
			{
				source: "retry",
				message: `The session retries the request, but it could not confirm whether the failed turn (${OVERLOAD}) was saved: ${INDEX_REFUSED}.`,
			},
		]);
		expect(run.warnings).toBe(1);
	}, 30_000);

	it("names the failed turn whose append threw as not saved, and the retry goes on", async () => {
		const run = await firstAttemptRun("append");
		console.log("append", JSON.stringify(run));
		expect(run.refused).toEqual(["append"]);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.calls).toBe(2);
		expect(run.onDisk).toEqual([SPENT]);
		expect(run.notices).toEqual([
			{
				source: "retry",
				message: `The session retries the request, but it could not write to its saved conversation (${APPEND_REFUSED}). So it did not save the failed turn (${OVERLOAD}).`,
			},
		]);
		expect(run.warnings).toBe(1);
	}, 30_000);

	// The append records the turn, then throws: the reopened file holds it, once, so "did not save" would be false. The
	// row above, whose append throws before the record, is the control.
	it("says the failed turn may not be saved yet when its append throws after the session recorded it", async () => {
		const run = await firstAttemptRun("append-recorded");
		expect(run.refused).toEqual(["append-recorded"]);
		expect(run.prompt).toBe("settled");
		expect(run.idle).toBe("settled");
		expect(run.calls).toBe(2);
		expect(run.onDisk).toEqual([OVERLOAD, SPENT]);
		expect(run.notices).toEqual([
			{
				source: "retry",
				message: `The session retries the request, but a write to its saved conversation failed (${APPEND_REFUSED}). So it may not have saved the failed turn (${OVERLOAD}) yet, and a reloaded session may not show it.`,
			},
		]);
		expect(run.warnings).toBe(1);
	}, 30_000);
});
