/**
 * Contract: on a session resumed from its newest compaction, every history-guard failure its manager throws reaches a
 * person once a turn ends or the session closes, even where a catch nobody listed swallowed it. A failure a route
 * delivered (shown, written to stderr, sent in a frame) or a catch answered as its own mechanism is not sent again.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { registerRpcHistoryFailureSink } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSessionEventForwarder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-events";
import type { HistoryGuardFailure } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink as captureSink,
	failAssistantStore,
	HISTORY_FAILURE_KINDS as KINDS,
	HISTORY_FAILURE_LABELS as LABELS,
	macrotask,
	meetHistoryFailure as meet,
	openResumedSession,
	type ResumedSession,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

let dir: TempDir;
let file: string;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-history-failure-ledger-");
	file = await writeSessionReadFromItsCut(dir.path());
	return () => dir.remove();
});

afterEach(() => {
	vi.restoreAllMocks();
});

function openResumed(): Promise<ResumedSession> {
	return openResumedSession(file, dir.path());
}

describe("the history-failure ledger of a session resumed from its newest compaction", () => {
	// If this regresses, a failure a catch nobody listed swallowed during a turn reaches nobody.
	it.each(KINDS)("sends a %s a test-only catch swallowed during a turn to the sink at the turn's end", async kind => {
		const sink = captureSink();
		const opened = await openResumed();
		const swallowed: HistoryGuardFailure[] = [];
		try {
			opened.session.subscribe(event => {
				if (event.type !== "message_end" || event.message.role !== "assistant" || swallowed.length > 0) return;
				swallowed.push(meet(kind, opened));
			});
			await opened.session.prompt("first request");
			await opened.session.waitForIdle();
			await macrotask();

			expect(swallowed).toHaveLength(1);
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS[kind]), error: swallowed[0]! }]);
		} finally {
			await opened.close();
			sink.restore();
		}
		expect(sink.reports).toHaveLength(1);
	});

	// If this regresses, a failure swallowed after the last turn ended is lost when the session is disposed.
	it.each(KINDS)("sends a %s swallowed after the last turn to the sink when the session is disposed", async kind => {
		const sink = captureSink();
		const opened = await openResumed();
		let swallowed: HistoryGuardFailure | undefined;
		try {
			await opened.session.prompt("first request");
			await opened.session.waitForIdle();
			await macrotask();
			swallowed = meet(kind, opened);
			await macrotask();
			expect(sink.reports).toEqual([]);
		} finally {
			await opened.close();
			sink.restore();
		}
		expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS[kind]), error: swallowed! }]);
	});

	// If this regresses, every resumed turn whose read loads the older history reports the fence it expected.
	it("sends nothing for a turn whose withHistory read meets the fence and loads the older history", async () => {
		const sink = captureSink();
		const opened = await openResumed();
		const fences = SessionManager.historyFenceHits.total;
		const reads: Promise<number>[] = [];
		try {
			opened.session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "user" && reads.length === 0) {
					reads.push(opened.manager.withHistory(() => opened.manager.getEntries().length));
				}
			});
			await opened.session.prompt("first request");
			await opened.session.waitForIdle();
			const [count] = await Promise.all(reads);
			await macrotask();

			expect(SessionManager.historyFenceHits.total - fences).toBeGreaterThan(0);
			expect(opened.manager.isHistoryLoaded()).toBe(true);
			expect(count).toBeGreaterThan(320);
		} finally {
			await opened.close();
			sink.restore();
		}
		expect(sink.reports).toEqual([]);
	});

	// If this regresses, a failure the RPC client already received as a notice frame is sent again as an orphan.
	it.each(KINDS)("does not send a %s again once an RPC notice frame delivered it", async kind => {
		const sink = captureSink();
		const opened = await openResumed();
		const frames: object[] = [];
		const forwarder = new RpcSessionEventForwarder(
			frame => frames.push(frame),
			async frame => {
				frames.push(frame);
				return true;
			},
		);
		const { thrown } = failAssistantStore(kind, opened);
		try {
			opened.session.subscribe(event => forwarder.forward(event));
			await opened.session.prompt("first request").catch(() => {});
			await opened.session.waitForIdle();
			await macrotask();
		} finally {
			await opened.close();
			sink.restore();
		}
		const notices = frames.filter(frame => "type" in frame && frame.type === "notice");
		expect(thrown).toHaveLength(1);
		expect(notices).toEqual([
			{
				type: "notice",
				level: "error",
				message: `Handling the agent's message_end event failed: ${thrown[0]!.message}`,
				source: "session",
			},
		]);
		expect(JSON.stringify(notices[0])).not.toContain("cause");
		expect(sink.reports).toEqual([]);
	});

	// If this regresses, an error notice no host subscribes to (an SDK session's) counts as reported and is lost.
	it.each(KINDS)("writes a %s whose notice no host delivered to stderr at the turn's end", async kind => {
		const opened = await openResumed();
		const { thrown } = failAssistantStore(kind, opened);
		const lines: string[] = [];
		const write = process.stderr.write.bind(process.stderr);
		spyOn(process.stderr, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
			if (String(chunk).includes(LABELS[kind])) {
				lines.push(String(chunk));
				return true;
			}
			return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
		}) as never);
		try {
			await opened.session.prompt("first request").catch(() => {});
			await opened.session.waitForIdle();
			await macrotask();
			expect(thrown).toHaveLength(1);
			expect(lines).toEqual([
				`Session ${opened.manager.getSessionId()}: ${LABELS[kind]} failed: ${thrown[0]!.message}\n`,
			]);
		} finally {
			await opened.close();
		}
		expect(lines).toHaveLength(1);
	});
});

describe("RPC mode's history-failure sink", () => {
	// If this regresses, an orphaned failure goes to stderr, which no RPC client reads.
	it.each(KINDS)("sends a %s no route delivered as an error notice frame", async kind => {
		const frames: object[] = [];
		const restore = registerRpcHistoryFailureSink(async frame => {
			frames.push(frame);
			return true;
		});
		const opened = await openResumed();
		let error: HistoryGuardFailure | undefined;
		try {
			error = meet(kind, opened);
			opened.manager.flushHistoryFailures();
		} finally {
			restore();
			await opened.close();
		}
		expect(frames).toEqual([
			{
				type: "notice",
				level: "error",
				message: `Session ${opened.manager.getSessionId()}: ${LABELS[kind]} failed: ${error!.message}`,
				source: "session-history",
			},
		]);
	});
});
