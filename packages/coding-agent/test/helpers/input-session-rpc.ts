import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface WireMessage {
	role: string;
	content: unknown;
}

/** A tool definition as a `/v1/messages` request declares it. */
export interface WireTool {
	name: string;
	description?: string;
	input_schema?: unknown;
}

/** A `/v1/messages` request body, as far as the tests read it. */
export interface MessagesRequest {
	model?: string;
	system?: unknown;
	tools?: WireTool[];
	messages: WireMessage[];
	/** The thinking parameters, which Anthropic keys the messages cache on. */
	thinking?: unknown;
	output_config?: { effort?: unknown };
	/** The tool choice, which Anthropic keys the messages cache on too. */
	tool_choice?: unknown;
	/** On-demand compaction parameters, when the request asks for a summary block. */
	compaction?: { type?: string; instructions?: string };
}

/** Usage of the request a reply answers. */
export interface ReplyUsage {
	/** Tokens it sent uncached; 10 unless given. */
	inputTokens?: number;
	/** Tokens it wrote to the prompt cache; 0 unless given. */
	cacheWriteTokens?: number;
	/** The entry lifetime the reply reports its cache write under (`usage.cache_creation`); no split unless given. */
	cacheWriteTtl?: "5m" | "1h";
}

/** A streamed reply of one content block, the gateway's `turn`th. */
export function streamedAnswer(
	turn: number,
	block: Record<string, unknown>,
	deltas: unknown[],
	stopReason: string,
	{ inputTokens = 10, cacheWriteTokens = 0, cacheWriteTtl }: ReplyUsage = {},
): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: inputTokens,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: cacheWriteTokens,
					cache_creation:
						cacheWriteTtl === undefined
							? undefined
							: {
									ephemeral_5m_input_tokens: cacheWriteTtl === "5m" ? cacheWriteTokens : 0,
									ephemeral_1h_input_tokens: cacheWriteTtl === "1h" ? cacheWriteTokens : 0,
								},
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: block },
		...deltas.map(delta => ({ type: "content_block_delta", index: 0, delta })),
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A streamed reply calling `name` with `input`, the gateway's `turn`th. */
export function toolCallAnswer(
	turn: number,
	name: string,
	input: Record<string, unknown>,
	usage?: ReplyUsage,
): Response {
	return streamedAnswer(
		turn,
		{ type: "tool_use", id: `toolu_${turn}`, name, input: {} },
		[{ type: "input_json_delta", partial_json: JSON.stringify(input) }],
		"tool_use",
		usage,
	);
}

/** Every text a wire value carries: text blocks, string contents and nested tool results. */
export function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(textOf).join("\n");
	if (typeof value !== "object" || value === null) return "";
	const record = value as Record<string, unknown>;
	return [record.text, record.content].map(textOf).join("\n");
}

/** The tool result a request carries for the call `toolUseId`. */
export function toolResultOf(
	request: MessagesRequest | undefined,
	toolUseId: string,
): Record<string, unknown> | undefined {
	return request?.messages
		.flatMap(message => (Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : []))
		.find(block => block.type === "tool_result" && block.tool_use_id === toolUseId);
}

/**
 * Resolve once `file` exists, driven by change events on its directory rather than a polling timer.
 * Cross-process handshake that also works on Windows, where signals like SIGUSR1 do not exist.
 */
export async function waitForFile(file: string): Promise<void> {
	const controller = new AbortController();
	const events = fs.watch(path.dirname(file), { signal: controller.signal });
	try {
		if (await Bun.file(file).exists()) return;
		for await (const _ of events) {
			if (await Bun.file(file).exists()) return;
		}
		throw new Error(`watch on ${path.dirname(file)} ended before ${path.basename(file)} was created`);
	} finally {
		controller.abort();
	}
}
