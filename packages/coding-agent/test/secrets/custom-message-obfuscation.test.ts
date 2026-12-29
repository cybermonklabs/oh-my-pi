import { describe, expect, it } from "bun:test";
import type { Context, Message } from "@oh-my-pi/pi-ai";
import { obfuscateProviderContext } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";

// Synthetic values only.
const PLAIN_SECRET = "9c1e7a3b5d2f4e6a8b0c1d3e5f7a9b2c4d6e8f0a1b3c5d7e9f2a4b6c8d0e1f3a";
const REGEX_SECRET = "tok_Zq8LmR2vT6yW0pXc4NbK1sJd";

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator([
		{ type: "plain", content: PLAIN_SECRET },
		{ type: "regex", content: "tok_[A-Za-z0-9]{24}" },
	]);
}

function outbound(messages: Message[]): string {
	const context: Context = { systemPrompt: ["system prompt"], messages, tools: [] };
	return JSON.stringify(obfuscateProviderContext(obfuscator(), context).messages);
}

function custom(customType: string, content: CustomMessage["content"], attribution?: "user" | "agent"): CustomMessage {
	return { role: "custom", customType, content, display: true, details: undefined, attribution, timestamp: 1 };
}

const JOB_OUTPUT = `$ printenv\nBROKER_TOKEN=${PLAIN_SECRET}\nSERVICE_TOKEN=${REGEX_SECRET}\n`;

describe("custom messages that carry tool output reach the provider masked", () => {
	it("masks a background job delivery (async-result) as it masks the same output in a tool result", () => {
		const delivery = buildAsyncResultBatchMessage([
			{ jobId: "bg_1", result: JOB_OUTPUT, job: undefined, durationMs: 5, epoch: 0 },
		]);
		if (!delivery) throw new Error("no delivery built");
		const converted = convertToLlm([delivery]);
		// The control: the provider-bound conversion holds both secrets before masking.
		expect(JSON.stringify(converted)).toContain(PLAIN_SECRET);
		expect(JSON.stringify(converted)).toContain(REGEX_SECRET);
		expect(converted.map(message => message.role)).toEqual(["developer"]);

		const sent = outbound(converted);
		expect(sent).not.toContain(PLAIN_SECRET);
		expect(sent).not.toContain(REGEX_SECRET);

		const asToolResult = outbound([
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "bash",
				content: [{ type: "text", text: JOB_OUTPUT }],
				isError: false,
				timestamp: 1,
			},
		]);
		expect(asToolResult).not.toContain(PLAIN_SECRET);
		const maskedOutput = JSON.parse(asToolResult)[0].content[0].text as string;
		expect(JSON.parse(sent)[0].content[0].text).toContain(maskedOutput.trim());
	});

	it.each([
		["an IRC message with no attribution", custom("irc:incoming", `peer pasted ${JOB_OUTPUT}`)],
		["an extension hook message", { ...custom("hook", JOB_OUTPUT, "agent"), role: "hookMessage" } as never],
		[
			"the text part of an image-bearing custom message",
			custom(
				"async-result",
				[
					{ type: "text", text: JOB_OUTPUT },
					{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
				],
				"agent",
			),
		],
	])("masks %s", (_name, message) => {
		const converted = convertToLlm([message]);
		expect(JSON.stringify(converted)).toContain(PLAIN_SECRET);
		const sent = outbound(converted);
		expect(sent).not.toContain(PLAIN_SECRET);
		expect(sent).not.toContain(REGEX_SECRET);
	});

	it("leaves a system prompt change as it is, as it leaves the system prompt", () => {
		const change: Message = {
			role: "developer",
			content: [{ type: "text", text: `prompt ${PLAIN_SECRET}` }],
			promptChange: true,
			timestamp: 1,
		};
		const context: Context = { systemPrompt: ["system prompt"], messages: [change], tools: [] };
		expect(obfuscateProviderContext(obfuscator(), context).messages[0]).toBe(change);
	});
});
