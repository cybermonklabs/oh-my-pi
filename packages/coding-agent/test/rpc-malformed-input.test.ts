import { describe, expect, test } from "bun:test";
import { readRpcInputFrames } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-input";

/**
 * Regression test for issue #5194: a non-JSON stdin line crashed the whole RPC
 * process with an uncaught parse error escaping the frame loop. A malformed
 * line must instead be reported and the reader must keep yielding later frames.
 */
describe("RPC mode malformed stdin", () => {
	test("reports a bad line and keeps reading subsequent commands", async () => {
		const input = new Blob([
			"this is not json\n",
			`${JSON.stringify({ type: "get_state", id: "probe" })}\n`,
			`${JSON.stringify({ type: "get_messages_page", id: "page-probe", limit: 1 })}\n`,
		]).stream();
		const frames: unknown[] = [];
		const parseErrors: string[] = [];

		await readRpcInputFrames(
			input,
			frame => frames.push(frame),
			message => parseErrors.push(message),
		);

		expect(parseErrors).toHaveLength(1);
		expect(parseErrors[0]).toContain("Failed to parse command");
		expect(frames).toEqual([
			{ type: "get_state", id: "probe" },
			{ type: "get_messages_page", id: "page-probe", limit: 1 },
		]);
	});

	test("hands every frame of one chunk over before any of them can start", async () => {
		const encoder = new TextEncoder();
		const chunks = [
			`${JSON.stringify({ type: "compact", id: "c" })}\n${JSON.stringify({ type: "abort", id: "a" })}\n{"type":"get_`,
			`state","id":"g"}\n${JSON.stringify({ type: "get_messages", id: "tail" })}`,
		];
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		});
		const steps: string[] = [];

		await readRpcInputFrames(
			input,
			frame => {
				const id = typeof frame === "object" && frame !== null && "id" in frame ? String(frame.id) : "?";
				steps.push(`read:${id}`);
				// What a frame's handler starts runs a microtask later, as the dispatcher's serial queue does.
				queueMicrotask(() => steps.push(`start:${id}`));
			},
			() => {},
		);
		await Promise.resolve();

		// The first chunk's two frames are both read before either starts; a line split across chunks is one frame,
		// and a last line without a newline is read when the input ends.
		expect(steps.slice(0, 4)).toEqual(["read:c", "read:a", "start:c", "start:a"]);
		expect(steps.slice(4)).toEqual(["read:g", "start:g", "read:tail", "start:tail"]);
	});
});
