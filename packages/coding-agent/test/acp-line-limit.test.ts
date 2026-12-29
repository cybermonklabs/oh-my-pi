/** The length of the lines an ACP client gets, measured on the bytes that the transport of `omp acp` writes. */
import { describe, expect, it } from "bun:test";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import {
	buildToolCallStartUpdate,
	mapAgentSessionEventToAcpSessionUpdates,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import { ACP_LINE_BYTE_LIMIT, WIRE_TRUNCATED_META_KEY } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-line-limit";
import { createAcpTransport } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type Agent,
	AgentSideConnection,
	type AnyMessage,
	type SessionUpdate,
	zSessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";

const MIB = 1024 * 1024;
/** Base64 length of one image at the default resize budget of 500 KiB. */
const DEFAULT_IMAGE = 682_668;

const picture = (length: number) => ({
	type: "image" as const,
	data: "A".repeat(length),
	mimeType: "image/png",
});

/** The messages that `send` puts on the wire, each on a line that a client can read. */
async function wire(send: (connection: AgentSideConnection) => unknown): Promise<AnyMessage[]> {
	const output = new TransformStream<Uint8Array, Uint8Array>();
	const input = new TransformStream<Uint8Array, Uint8Array>();
	const written = new Response(output.readable).text();
	const connection = new AgentSideConnection(() => ({}) as Agent, createAcpTransport(output.writable, input.readable));
	await send(connection);
	// Goes out behind everything `send` wrote.
	await connection.extNotification("_test/last", {});
	await output.writable.close();
	const lines = (await written).split("\n").filter(Boolean);
	for (const line of lines) expect(Buffer.byteLength(line) + 1).toBeLessThanOrEqual(ACP_LINE_BYTE_LIMIT);
	return lines.slice(0, -1).map(line => JSON.parse(line));
}

async function sendUpdate(update: SessionUpdate): Promise<Array<Record<string, unknown>>> {
	const messages = await wire(connection => connection.sessionUpdate({ sessionId: "session-1", update }));
	return messages.map(message => {
		const { params } = message as { params: { update: Record<string, unknown> } };
		expect(zSessionNotification.safeParse(params).success).toBe(true);
		return params.update;
	});
}

async function sendToolResult(result: unknown): Promise<Record<string, unknown>> {
	const [notification] = mapAgentSessionEventToAcpSessionUpdates(
		{
			type: "tool_execution_end",
			toolCallId: "tc-1",
			toolName: "probe",
			result,
			isError: false,
		} as AgentSessionEvent,
		"session-1",
	);
	const sent = await sendUpdate(notification!.update);
	expect(sent).toHaveLength(1);
	return sent[0]!;
}

function truncationOf(carrier: Record<string, unknown>) {
	const meta = carrier._meta as Record<string, unknown> | undefined;
	return meta?.[WIRE_TRUNCATED_META_KEY] as
		| { limit: number; originalBytes: number; parts: Array<{ path: string; bytes: number }> }
		| undefined;
}
const cutPaths = (carrier: Record<string, unknown>) => truncationOf(carrier)?.parts.map(part => part.path);
const text = (value: unknown) => ({ type: "content", content: { type: "text", text: value } });

describe("the length of a line to an ACP client", () => {
	it("leaves an update within the limit as it is", async () => {
		const pictures = [picture(DEFAULT_IMAGE), picture(DEFAULT_IMAGE)];
		const update: SessionUpdate = {
			sessionUpdate: "tool_call_update",
			toolCallId: "tc-1",
			rawOutput: { content: pictures },
			content: pictures.map(content => ({ type: "content", content })),
		};
		expect(await sendUpdate(update)).toEqual([{ ...update }]);
	});

	it("keeps the pictures an editor shows and cuts their second copy", async () => {
		const pictures = Array.from({ length: 5 }, () => picture(DEFAULT_IMAGE));
		const update = await sendToolResult({ content: pictures, details: { page: 3 } });
		expect(update.content).toEqual(pictures.map(content => ({ type: "content", content })));
		expect(update.rawOutput).toEqual({
			content: pictures.map(image => ({ ...image, data: "" })),
			details: { page: 3 },
		});
		expect(cutPaths(update)).toEqual([0, 1, 2, 3, 4].map(index => `rawOutput.content[${index}].data`));
	});

	it("puts a note in place of a picture that no line can hold", async () => {
		const huge = picture(12 * MIB);
		const result = {
			content: [{ type: "text", text: "saved" }, huge, picture(100)],
			details: { serverName: "shots", rawContent: [huge] },
		};
		const update = await sendToolResult(result);
		expect(update.content).toEqual([
			text("saved"),
			text("[image left out: 12.0MB]"),
			{ type: "content", content: picture(100) },
		]);
		expect(update).toMatchObject({
			toolCallId: "tc-1",
			status: "completed",
			rawOutput: { details: { serverName: "shots" } },
		});
		expect(truncationOf(update)).toEqual({
			limit: ACP_LINE_BYTE_LIMIT,
			originalBytes: expect.any(Number),
			parts: [
				{ path: "rawOutput.content[1].data", bytes: 12 * MIB },
				{ path: "rawOutput.details.rawContent[0].data", bytes: 12 * MIB },
				{ path: "content[1]", bytes: expect.any(Number) },
			],
		});
		expect(truncationOf(update)!.originalBytes).toBeGreaterThan(36 * MIB);
		// The conversation holds these same objects.
		expect(result.content[1]).toBe(huge);
		expect(huge.data).toHaveLength(12 * MIB);
		expect(result.details.rawContent[0]).toBe(huge);
	});

	it("cuts the text of a written file and the diff of an edit, and keeps how each begins", async () => {
		const args = { path: "src/big.txt", content: `first line\n${"x".repeat(12 * MIB)}` };
		const [call] = await sendUpdate(
			buildToolCallStartUpdate({ toolCallId: "tc-1", toolName: "write", args, cwd: "/repo" }),
		);
		expect(cutPaths(call!)).toEqual(["rawInput.content"]);
		expect(call).toMatchObject({
			rawInput: { path: "src/big.txt", content: expect.stringMatching(/^first line\nxxx/) },
		});
		expect(args.content).toHaveLength(12 * MIB + 11);

		const update = await sendToolResult({
			content: [{ type: "text", text: "[big.txt#A1B2]" }],
			details: { path: "src/big.txt", diff: `+first\n${"+y\n".repeat(4 * MIB)}` },
		});
		expect(cutPaths(update)).toEqual(["rawOutput.details.diff"]);
		expect(update).toMatchObject({ rawOutput: { details: { diff: expect.stringMatching(/^\+first\n\+y\n/) } } });
	});

	it("puts a note in place of a diff that no line can hold, and shortens long texts first", async () => {
		const [update] = await sendUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "tc-1",
			content: [
				{ type: "content", content: { type: "text", text: "z".repeat(MIB) } },
				{ type: "diff", path: "src/big.txt", oldText: "", newText: "n".repeat(12 * MIB) },
				{ type: "diff", path: "src/small.txt", oldText: "a", newText: "b" },
			],
		});
		expect(update!.content).toEqual([
			text(expect.stringMatching(/^z{3999}…$/)),
			text("[diff left out: 12.0MB]"),
			{ type: "diff", path: "src/small.txt", oldText: "a", newText: "b" },
		]);
		expect(cutPaths(update!)).toEqual(["content[0].content.text", "content[1]"]);
	});

	it("drops raw output of too many small parts, of too many long ones, or nested too deep", async () => {
		const shown = { content: [{ type: "text", text: "rows" }] };
		const dropped = [
			{ ...shown, details: Array.from({ length: 400_000 }, (_, index) => ({ id: index, name: `row ${index}` })) },
			{ ...shown, details: Array.from({ length: 40 }, () => "z".repeat(200_000)) },
			{ ...shown, details: { deep: nestedChain(), long: "z".repeat(6 * MIB) } },
		];
		for (const result of dropped) {
			const update = await sendToolResult(result);
			expect(update).not.toHaveProperty("rawOutput");
			expect(update.content).toEqual([text("rows")]);
			expect(cutPaths(update)).toEqual(["rawOutput"]);
		}
	});

	it("leaves one note for content of too many parts", async () => {
		const [update] = await sendUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "tc-1",
			content: Array.from({ length: 100 }, () => ({ type: "content", content: picture(200_000) })),
		});
		expect(update!.content).toEqual([text("[100 parts left out: 19.1MB]")]);
		expect(cutPaths(update!)).toEqual(["content"]);
	});

	it("sends long text whole, as several chunks of one message", async () => {
		// The odd first character puts a surrogate pair across every even offset; a control character and U+2028
		// each take six bytes.
		const long = `a${"😀\u0001é\u2028\n".repeat(500_000)}`;
		for (const sessionUpdate of ["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"] as const) {
			const chunks = await sendUpdate({
				sessionUpdate,
				content: { type: "text", text: long },
				messageId: "message-1",
			});
			expect(chunks.length).toBeGreaterThan(1);
			const pieces = chunks.map(({ content }) => {
				if (!isRecord(content) || typeof content.text !== "string") throw new Error("Expected a text");
				return content.text;
			});
			expect(pieces.join("") === long).toBe(true);
			expect(pieces.every(piece => piece.isWellFormed())).toBe(true);
			for (const chunk of chunks) {
				expect(chunk).toMatchObject({ sessionUpdate, messageId: "message-1" });
				expect(chunk).not.toHaveProperty("_meta");
			}
		}
	});

	it("puts a note in place of a message's picture that no line can hold", async () => {
		const [chunk] = await sendUpdate({
			sessionUpdate: "agent_message_chunk",
			content: picture(6 * MIB),
			messageId: "message-1",
		});
		expect(chunk).toMatchObject({
			messageId: "message-1",
			content: { type: "text", text: "[image left out: 6.0MB]" },
		});
		expect(cutPaths(chunk!)).toEqual(["content"]);
	});

	it("tells the client of a call whose intent, or whose tool name, no line can hold", async () => {
		const call = { toolCallId: "tc-1", args: { command: "echo hi" } };
		const intent = "w".repeat(5 * MIB);
		const [described] = await sendUpdate(buildToolCallStartUpdate({ ...call, toolName: "bash", intent }));
		expect(described).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "tc-1",
			title: "$ echo hi",
			status: "pending",
			rawInput: { command: "echo hi" },
			_meta: { intent: "w".repeat(4_000) },
		});
		expect(cutPaths(described!)).toEqual(["_meta.intent"]);

		const toolName = "\u0001".repeat(900_000);
		const [unknown] = await sendUpdate(buildToolCallStartUpdate({ ...call, toolName }));
		expect(unknown).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "tc-1", status: "pending" });
		expect(cutPaths(unknown!)).toContain("name");
	});

	it("tells the client of a call when each of its parts is just short enough to keep", async () => {
		// About 1 MiB in each of the four lists, and 24 KB in each of the two texts.
		const many = Array.from({ length: 9_400 }, (_, index) => `${index}${"p".repeat(104)}`);
		const escaped = "\u0001".repeat(4_000);
		const [update] = await sendUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-1",
			title: escaped,
			name: escaped,
			status: "completed",
			rawInput: many,
			rawOutput: many,
			locations: many.map(path => ({ path: path.slice(9) })),
			_meta: { many },
			content: [{ type: "content", content: picture(DEFAULT_IMAGE) }],
		});
		expect(update).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "tc-1", status: "completed" });
		expect(cutPaths(update!)?.length).toBeGreaterThan(0);
	});

	it("cuts an update that is neither a tool call nor a message", async () => {
		const entries = Array.from({ length: 200_000 }, (_, index) => ({
			content: `step ${index}`,
			priority: "medium" as const,
			status: "pending" as const,
		}));
		const [plan] = await sendUpdate({ sessionUpdate: "plan", entries });
		expect(plan).toMatchObject({ sessionUpdate: "plan", entries: [] });
		expect(cutPaths(plan!)).toEqual(["entries"]);

		const [info] = await sendUpdate({ sessionUpdate: "session_info_update", title: "t".repeat(6 * MIB) });
		expect(info!.title).toBe("t".repeat(4_000));
		expect(cutPaths(info!)).toEqual(["title"]);
	});

	it("says which file writes fit on a line, by the length of their JSON", async () => {
		await wire(async connection => {
			const bridge = createAcpClientBridge(connection, "session-1", { fs: { writeTextFile: true } });
			const fits = (content: string) => bridge.canWriteTextFile!({ path: "/repo/big.txt", content });
			expect(fits("x".repeat(4 * MIB - 1_000))).toBe(true);
			expect(fits("x".repeat(4 * MIB))).toBe(false);
			// A newline takes two bytes in JSON.
			expect(fits("\n".repeat(3 * MIB))).toBe(false);
		});
	});

	it("cuts the request to approve a very long command, and shows that the command goes on", async () => {
		const command = `echo hi # ${"z".repeat(6 * MIB)}`;
		const toolCall = {
			toolCallId: "tc-1",
			toolName: "bash",
			title: command,
			rawInput: { command },
			content: [{ type: "content" as const, content: { type: "text" as const, text: `$ ${command}` } }],
		};
		const options = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" as const }];
		const [message] = await wire(async connection => {
			const bridge = createAcpClientBridge(connection, "session-1", {});
			// No client answers here; only the request matters.
			void bridge.requestPermission!(toolCall, options).catch(() => undefined);
		});
		const { method, params } = message as { method: string; params: Record<string, unknown> };
		expect({ method, options: params.options }).toEqual({ method: "session/request_permission", options });
		const asked = params.toolCall as Record<string, unknown>;
		expect(asked.content).toEqual([text(expect.stringMatching(/^\$ echo hi # z+…$/))]);
		expect(cutPaths(asked)).toEqual(["rawInput.command", "title", "content[0].content.text"]);
		expect(toolCall.rawInput.command).toBe(command);
	});

	it("keeps what a failed prompt tells about a new try when the provider's text is too long", async () => {
		const output = new TransformStream<Uint8Array, Uint8Array>();
		const written = new Response(output.readable).text();
		const writer = createAcpTransport(output.writable, new ReadableStream()).writable.getWriter();
		const data = { message: "x".repeat(5 * MIB), provider: "stub", retryable: true, httpStatus: 503 };
		await writer.write({ jsonrpc: "2.0", id: 7, error: { code: -32603, message: "Internal error", data } });
		await writer.close();
		expect(JSON.parse(await written)).toEqual({
			jsonrpc: "2.0",
			id: 7,
			error: {
				code: -32603,
				message: "Internal error",
				data: {
					...data,
					message: "x".repeat(4_000),
					_meta: {
						[WIRE_TRUNCATED_META_KEY]: {
							limit: ACP_LINE_BYTE_LIMIT,
							originalBytes: expect.any(Number),
							parts: [{ path: "message", bytes: 5 * MIB }],
						},
					},
				},
			},
		});
	});
});
