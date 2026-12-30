import { describe, expect, it } from "bun:test";
import {
	ACP_LINE_BYTE_LIMIT,
	boundAcpMessage,
	WIRE_TRUNCATED_META_KEY,
	type WireTruncation,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-line-limit";
import type {
	AnyMessage,
	AnyNotification,
	AnyRequest,
	RequestPermissionRequest,
	SessionNotification,
	SessionUpdate,
} from "@oh-my-pi/pi-utils/acp";
import { stringifyJsonLine } from "@oh-my-pi/pi-utils/json";

const overLimit = ACP_LINE_BYTE_LIMIT + 1024;

function lineLength(message: AnyMessage): number {
	return Buffer.byteLength(stringifyJsonLine(message)) + 1;
}

function sessionUpdate(update: SessionUpdate): AnyNotification {
	return { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } };
}

function updateOf(message: AnyMessage | undefined): SessionUpdate {
	if (!message || !("method" in message) || message.method !== "session/update") throw new Error("Not an update");
	// The method names the type of the params.
	const params = message.params as SessionNotification;
	return params.update;
}

function truncationOf(value: { _meta?: Record<string, unknown> | null }): WireTruncation | undefined {
	return value._meta?.[WIRE_TRUNCATED_META_KEY] as WireTruncation | undefined;
}

describe("boundAcpMessage", () => {
	it("sends a message within the limit as it is", () => {
		const message = sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi." } });
		expect(boundAcpMessage(message)[0]).toBe(message);
	});

	it("sends a long response as it is: only updates and permission requests are cut", () => {
		const message: AnyMessage = { jsonrpc: "2.0", id: 1, result: { text: "x".repeat(overLimit) } };
		expect(boundAcpMessage(message)[0]).toBe(message);
	});

	it("splits long message text into chunks of the same message, with no text lost", () => {
		// Characters that JSON writes as escapes, characters of several bytes, and a pair of surrogates at each step.
		const text = `${'\u2028"é😀'.repeat(overLimit / 8)}end`;
		const message = sessionUpdate({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
			messageId: "m1",
		});
		const pieces = boundAcpMessage(message);
		expect(pieces.length).toBeGreaterThan(1);
		for (const piece of pieces) {
			expect(lineLength(piece)).toBeLessThanOrEqual(ACP_LINE_BYTE_LIMIT);
			expect(updateOf(piece)).toMatchObject({ sessionUpdate: "agent_message_chunk", messageId: "m1" });
		}
		const texts = pieces.map(piece => {
			const update = updateOf(piece);
			return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
				? update.content.text
				: "";
		});
		expect(texts.join("")).toBe(text);
		expect(texts.some(part => part.length === 0)).toBe(false);
	});

	it("cuts rawOutput first and keeps the content that a client shows", () => {
		const output = "x".repeat(overLimit);
		const update: SessionUpdate = {
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			rawOutput: { output, exitCode: 0 },
			content: [{ type: "content", content: { type: "text", text: "Done." } }],
			_meta: { kept: true },
		};
		const message = sessionUpdate(update);
		const [cut] = boundAcpMessage(message);
		expect(lineLength(cut!)).toBeLessThanOrEqual(ACP_LINE_BYTE_LIMIT);
		const cutUpdate = updateOf(cut);
		expect(cutUpdate).toMatchObject({
			toolCallId: "t1",
			status: "completed",
			rawOutput: { exitCode: 0 },
			content: update.content,
			_meta: { kept: true },
		});
		expect(truncationOf(cutUpdate)).toEqual({
			limit: ACP_LINE_BYTE_LIMIT,
			originalBytes: Buffer.byteLength(stringifyJsonLine(update)),
			parts: [{ path: "rawOutput.output", bytes: overLimit }],
		});
		// The update of the session is not changed.
		expect(update.rawOutput).toEqual({ output, exitCode: 0 });
	});

	it("leaves out a picture that does not fit, and names it", () => {
		const data = "A".repeat(overLimit);
		const update: SessionUpdate = {
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			content: [
				{ type: "content", content: { type: "text", text: "Here is the picture." } },
				{ type: "content", content: { type: "image", data, mimeType: "image/png" } },
			],
		};
		const [cut] = boundAcpMessage(sessionUpdate(update));
		expect(lineLength(cut!)).toBeLessThanOrEqual(ACP_LINE_BYTE_LIMIT);
		const cutUpdate = updateOf(cut);
		expect(cutUpdate).toMatchObject({ content: [update.content![0]] });
		expect(truncationOf(cutUpdate)?.parts).toEqual([
			{ path: "content[1]", bytes: Buffer.byteLength(stringifyJsonLine(update.content![1])) },
		]);
	});

	it("cuts the tool call of a long permission request and keeps its options", () => {
		const params: RequestPermissionRequest = {
			sessionId: "s1",
			toolCall: {
				toolCallId: "t1",
				title: "Write file",
				rawInput: { path: "a.txt", content: "x".repeat(overLimit) },
			},
			options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
		};
		const message: AnyRequest = { jsonrpc: "2.0", id: 7, method: "session/request_permission", params };
		const [cut] = boundAcpMessage(message);
		expect(lineLength(cut!)).toBeLessThanOrEqual(ACP_LINE_BYTE_LIMIT);
		if (!cut || !("method" in cut)) throw new Error("Not a request");
		// The method names the type of the params.
		const cutParams = cut.params as RequestPermissionRequest;
		expect(cutParams.options).toEqual(params.options);
		expect(cutParams.toolCall).toMatchObject({ toolCallId: "t1", title: "Write file", rawInput: { path: "a.txt" } });
		expect(truncationOf(cutParams.toolCall)?.parts).toEqual([{ path: "rawInput.content", bytes: overLimit }]);
	});
});
