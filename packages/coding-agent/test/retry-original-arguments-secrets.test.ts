/**
 * A tool call a `beforeToolCall` hook revised keeps the model's arguments in `originalArguments`, so a retry prepares
 * the call from them. The field holds the same kind of data as `arguments`, and it is harness state: no provider and
 * no share viewer reads it. These rows check that the outbound copy for a provider and a shared session leave it out,
 * so a value the redaction of `arguments` masks cannot leave beside it.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Context, Message, ToolCall } from "@oh-my-pi/pi-ai";
import { buildShareSnapshot } from "@oh-my-pi/pi-coding-agent/export/share";
import { obfuscateMessages, obfuscateProviderContext } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const SECRET = "hunter2-ORIGINAL-ARGS";

/** A reply whose call a hook revised; both argument sets hold the secret (it was configured after the call ran). */
function revisedReply(): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "call-1",
				name: "echo",
				arguments: { value: `${SECRET}+` },
				originalArguments: { value: SECRET },
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

function toolCallOf(messages: readonly unknown[]): ToolCall {
	for (const message of messages as Message[]) {
		if (message.role !== "assistant") continue;
		const call = message.content.find((block): block is ToolCall => block.type === "toolCall");
		if (call) return call;
	}
	throw new Error("no tool call");
}

describe("a hook-revised tool call's original arguments under secrets", () => {
	it("the outbound copy for a provider leaves the original arguments out", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		const reply = revisedReply();
		const outbound: Message[] = obfuscateMessages(obfuscator, [reply]);
		expect(JSON.stringify(outbound)).not.toContain(SECRET);
		expect(toolCallOf(outbound)).not.toHaveProperty("originalArguments");
		const context: Context = { systemPrompt: ["Test"], messages: [reply] };
		const sent = obfuscateProviderContext(obfuscator, context);
		expect(JSON.stringify(sent.messages)).not.toContain(SECRET);
		expect(toolCallOf(sent.messages)).not.toHaveProperty("originalArguments");
		// The live reply keeps them for a retry.
		expect(toolCallOf([reply]).originalArguments).toEqual({ value: SECRET });
	});

	it("a shared session leaves the original arguments out", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		const sm = SessionManager.inMemory("/tmp/project");
		sm.appendMessage(revisedReply());
		// The uploaded blob is the snapshot's JSON.
		const shared = JSON.stringify(buildShareSnapshot(sm, { obfuscator }));
		expect(shared).not.toContain(SECRET);
		const { entries } = JSON.parse(shared) as { entries: { type: string; message?: Message }[] };
		const messages = entries.flatMap(entry => (entry.type === "message" && entry.message ? [entry.message] : []));
		expect(toolCallOf(messages)).not.toHaveProperty("originalArguments");
		// The session keeps them for a retry.
		const kept = sm.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(toolCallOf(kept).originalArguments).toEqual({ value: SECRET });
	});
});
