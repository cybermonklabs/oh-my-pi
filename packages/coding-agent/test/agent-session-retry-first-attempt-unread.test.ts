/**
 * A retry policy's record of the attempt that failed, when the session cannot read where its stored branch ends. A
 * session whose every request fails with OVERLOAD, one retry, then the spent budget's close. In the first policy call
 * (the one that writes the failed first attempt and records it as the saga's pending error), every read of the end of
 * the stored branch (`lastMessageReducer`) is refused while the history is not loaded. The policy's write of the
 * failed turn is checked against the branch end, so it is not written; the rule (a failed turn the session does not
 * save is named to the user) asks that the first attempt's failed turn is on disk after a reopen, or that a notice
 * names it. The control refuses nothing.
 *
 * Row from the Anthropic-family review of the wake-run-scope resolution (F1). The review's other fault, a refused read
 * of the index of written turns in the same call, ends the run with a maintenance notice at the cut as well; it is
 * H1's, and not here.
 */
import { describe, expect, it, vi } from "bun:test";
import { dirname } from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastMessageReducer } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { useKeptTurnSessions } from "./helpers/kept-turn-session";

const OVERLOAD = "503 service unavailable: overloaded_error";
const SPENT = `Retry budget exhausted after 1 retry: ${OVERLOAD}`;
const REFUSAL = "the stored session could not be read";

async function inTenSeconds(work: Promise<unknown>): Promise<string> {
	const deadline = Promise.withResolvers<string>();
	const timer = setTimeout(() => deadline.resolve("still pending after 10000 ms"), 10_000);
	try {
		return await Promise.race([
			work.then(
				() => "settled",
				error => `rejected: ${String(error)}`,
			),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

describe("a retry policy that cannot read the branch end saves or names the failed attempt", () => {
	const sessions = useKeptTurnSessions();

	async function firstAttemptRun(refuse: boolean) {
		const manager = sessions.createSessionManager();
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const mock = createMockModel({ handler: { throw: OVERLOAD } });
		const session = await sessions.startSession(manager, {
			streamFn: (model, context, options) => mock.stream(model, context, options),
			settings: { "retry.modelFallback": false, "retry.maxRetries": 1 },
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		let armed = false;
		let calls = 0;
		let refused = 0;
		const isLoaded = manager.isHistoryLoaded.bind(manager);
		const read = manager.readReducer.bind(manager);
		vi.spyOn(manager, "isHistoryLoaded").mockImplementation(() => (armed ? false : isLoaded()));
		vi.spyOn(manager, "readReducer").mockImplementation((...args: Parameters<typeof read>) => {
			if (armed && args[0] === lastMessageReducer) {
				refused++;
				throw new Error(REFUSAL);
			}
			return read(...args);
		});
		const handle = TurnRecovery.prototype.handleRetryableError;
		const policy = vi.spyOn(TurnRecovery.prototype, "handleRetryableError");
		policy.mockImplementation(async function (this: TurnRecovery, message, options) {
			calls++;
			// The first policy call only: the later ones (the spent budget's close) read as they do in a sound session.
			armed = refuse && calls === 1;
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
			return { prompt, idle, calls, refused, notices, onDisk };
		} finally {
			await reopened.close();
		}
	}

	const firstAttemptNamed = (notices: string[]) => notices.some(notice => notice.includes(`(${OVERLOAD})`));

	it("saves both failed turns and tells nothing when no read is refused (control)", async () => {
		const run = await firstAttemptRun(false);
		expect({ prompt: run.prompt, idle: run.idle, onDisk: run.onDisk, notices: run.notices }).toEqual({
			prompt: "settled",
			idle: "settled",
			onDisk: [OVERLOAD, SPENT],
			notices: [],
		});
	}, 30_000);

	it("saves the failed first attempt or names it when the first policy call cannot read the branch end", async () => {
		const run = await firstAttemptRun(true);
		expect({
			refused: run.refused > 0,
			settled: run.prompt === "settled" && run.idle === "settled",
			firstAttemptSavedOrNamed: run.onDisk.includes(OVERLOAD) || firstAttemptNamed(run.notices),
		}).toEqual({ refused: true, settled: true, firstAttemptSavedOrNamed: true });
		// The spent budget's close still writes its own failed turn.
		expect(run.onDisk).toContain(SPENT);
	}, 30_000);
});
