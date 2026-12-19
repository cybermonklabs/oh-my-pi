import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { countUserTurns, extractAppendRecords, extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { stripImagesFromMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

describe("countUserTurns", () => {
	it("recounts a user message after its images are stripped in place", () => {
		const message: AgentMessage = {
			role: "user",
			content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
			timestamp: 0,
		};
		const entry: SessionMessageEntry = {
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message,
		};
		const session = { getEntries: () => [entry] };

		const before = countUserTurns(session);
		expect(before).toBe(extractMessages(session).filter(m => m.role === "user").length);

		expect(stripImagesFromMessage(message)).toBe(1);

		const userCount = extractMessages(session).filter(m => m.role === "user").length;
		expect(userCount).toBe(1);
		expect(countUserTurns(session)).toBe(userCount);
	});
});

describe("extractAppendRecords", () => {
	it("reads no user or assistant body before the window to join its calls with their results", () => {
		const options = { cwd: "/work", excludePatterns: [], editMode: "replace" as never };
		const bodiesRead: string[] = [];
		/** A message entry whose `content` read is logged: the parse of its body. */
		const entry = (id: string, message: Record<string, unknown>): SessionMessageEntry => {
			const { content, ...rest } = message;
			const logged: object = Object.defineProperty(rest, "content", {
				enumerable: true,
				get: () => {
					bodiesRead.push(id);
					return content;
				},
			});
			return {
				type: "message",
				id,
				parentId: null,
				timestamp: new Date(0).toISOString(),
				// Built by hand, with a getter in place of `content`: the fields are those of the role it names.
				message: logged as AgentMessage,
			};
		};
		const older = Array.from({ length: 50 }, (_, n) => [
			entry(`user-${n}`, { role: "user", content: `question ${n}`, timestamp: 0 }),
			entry(`reply-${n}`, {
				role: "assistant",
				content: [{ type: "text", text: `answer ${n}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: {},
				stopReason: "stop",
				timestamp: 0,
			}),
		]).flat();
		const call = entry("call", {
			role: "assistant",
			content: [{ type: "toolCall", id: "c-1", name: "write", arguments: { path: "/work/a.ts" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: {},
			stopReason: "toolUse",
			timestamp: 0,
		});
		const result = entry("result", {
			role: "toolResult",
			toolCallId: "c-1",
			toolName: "write",
			content: [{ type: "text", text: "written" }],
			details: { resolvedPath: "/work/out-a.ts" },
			isError: false,
			timestamp: 0,
		});
		const entries = [result, ...older, call];
		// The window is the last entry; the results read from the session's start, as a first append reads them.
		const records = extractAppendRecords(entries, entries.length - 1, options, 0);
		expect(records.flatMap(record => record.files)).toEqual(["out-a.ts"]);
		expect(bodiesRead.filter(id => id.startsWith("user-") || id.startsWith("reply-"))).toEqual([]);
	});
});
