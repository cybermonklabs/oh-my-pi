import { expect, it } from "bun:test";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { AgentClientMessageSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { cursorConnectFrame, cursorTextFrame, cursorTurnEndedFrame, startCursorRunSse } from "./helpers/uai7";

async function drain(response: AssistantMessageEventStream, onEvent?: (type: string) => void) {
	const terminalEvents: string[] = [];
	for await (const event of response) {
		onEvent?.(event.type);
		if (event.type === "done" || event.type === "error") terminalEvents.push(event.type);
	}
	return { result: await response.result(), terminalEvents };
}

it("streams through RunSSE and sends a unary AgentClientMessage through BidiAppend", async () => {
	const opens: Array<{ id: string; streaming: string | null }> = [];
	const appends: Array<{
		id: string | undefined;
		seq: bigint;
		message: string | undefined;
		streaming: string | null;
	}> = [];
	const runSse = startCursorRunSse({
		onOpen(request, id) {
			opens.push({ id, streaming: request.headers.get("x-cursor-streaming") });
		},
		onAppend(request, append) {
			appends.push({
				id: append.requestId?.requestId,
				seq: append.appendSeqno,
				message: fromBinary(AgentClientMessageSchema, append.dataBinary).message.case,
				streaming: request.headers.get("x-cursor-streaming"),
			});
		},
	});
	try {
		const { result, terminalEvents } = await drain(runSse.turn({ transport: "http1" }));
		expect(terminalEvents).toEqual(["done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: "http1 ok" })]);
		expect(opens).toEqual([{ id: expect.any(String), streaming: "true" }]);
		expect(appends).toEqual([{ id: opens[0]?.id, seq: 0n, message: "runRequest", streaming: "true" }]);
	} finally {
		runSse.stop();
	}
});

it("settles a turn with the error an end-stream frame carries", async () => {
	const runSse = startCursorRunSse({
		onRun(controller) {
			controller.enqueue(cursorTextFrame("partial"));
			controller.enqueue(cursorConnectFrame(Buffer.from('{"error":{"code":"resource_exhausted"}}'), 0x02));
			controller.close();
		},
	});
	try {
		const { result, terminalEvents } = await drain(runSse.turn({ transport: "http1" }));
		expect(terminalEvents).toEqual(["error"]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("resource_exhausted");
	} finally {
		runSse.stop();
	}
}, 2_000);

it("settles a caller abort on a live RunSSE stream as aborted", async () => {
	const abort = new AbortController();
	const runSse = startCursorRunSse({
		onRun(controller) {
			// turnEnded without a transport close must not turn the subsequent abort into a success.
			controller.enqueue(Buffer.concat([cursorTextFrame("partial"), cursorTurnEndedFrame()]));
		},
	});
	try {
		const { result, terminalEvents } = await drain(
			runSse.turn({ transport: "http1", signal: abort.signal }),
			type => {
				if (type === "text_delta") abort.abort();
			},
		);
		expect(terminalEvents).toEqual(["error"]);
		expect(result.stopReason).toBe("aborted");
	} finally {
		runSse.stop();
	}
}, 2_000);

// The HTTP/1 transport reads the model-call guards right before its RunSSE request opens, after the `onPayload`
// hooks, as the HTTP/2 transport does. A hold that begins in the hook holds the request: nothing reaches the
// server, and the call ends on the hold's error. The control sends the same request.
it.each([
	["holds the HTTP/1 request when a model-call hold begins in its onPayload hook", true, 0],
	["sends the HTTP/1 request when no hold begins (control)", false, 1],
] as const)(
	"%s",
	async (_label, holdInHook, expectedRuns) => {
		const runSse = startCursorRunSse();
		let held = false;
		const removeGuard = addModelCallGuard({
			refuse: candidate => (held && candidate.provider === "cursor" ? "held: cyber_policy" : undefined),
		});

		try {
			const { result, terminalEvents } = await drain(
				runSse.turn({
					transport: "http1",
					onPayload: async () => {
						held = holdInHook;
						return undefined;
					},
				}),
			);

			expect(runSse.runSseOpens).toBe(expectedRuns);
			if (holdInHook) {
				expect(terminalEvents).toEqual(["error"]);
				expect(result.errorMessage).toContain("held: cyber_policy");
			} else {
				expect(terminalEvents).toEqual(["done"]);
				expect(result.stopReason).toBe("stop");
			}
		} finally {
			removeGuard();
			runSse.stop();
		}
	},
	2_000,
);
