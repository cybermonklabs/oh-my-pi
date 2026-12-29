import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { type AnthropicOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type {
	MessageCreateParams,
	MessageParam,
	Usage as AnthropicWireUsage,
} from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, Message, ProviderSessionState, StreamOptions } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { withEnv } from "./helpers";

const messagesModelId = "claude-opus-5-6";
const otherMessagesModelId = "claude-sonnet-4-5";
const responsesModelId = "gpt-5";
const prefix = "repeatable fixture input ".repeat(1100).trimEnd();
const returnText = "Return to the first model.";
const replyText = "OK";
const cacheControl = { type: "ephemeral", ttl: "1h" } as const;
const writtenTokens = 4050;

// The marker itself counts toward Anthropic's 20-position lookback.
const returns = [
	{ name: "keeps both adjacent markers", turns: 0, marks: [1, 2] },
	{ name: "keeps both markers when the earlier one is 19 positions away", turns: 9, marks: [19, 20] },
	{ name: "restores position zero and retains the tail after ten Responses turns", turns: 10, marks: [0, 22] },
];

describe("Anthropic cache breakpoints on return", () => {
	for (const { name, turns, marks } of returns) {
		it(name, async () => {
			let frozenPayload: MessageCreateParams | undefined;
			const fixture = startFixture("write", {
				onPayload: (payload, model) => {
					if (turns !== 10 || model?.api !== "anthropic-messages") return payload;
					const copy = structuredClone(payload as MessageCreateParams);
					const first = copy.messages[0];
					if (typeof first?.content === "string") first.content = [{ type: "text", text: first.content }];
					for (const message of copy.messages) {
						if (Array.isArray(message.content)) {
							for (const block of message.content) Object.freeze(block);
							Object.freeze(message.content);
						}
						Object.freeze(message);
					}
					Object.freeze(copy.messages);
					frozenPayload = Object.freeze(copy);
					return frozenPayload;
				},
			});
			const { body: initial, reply } = await fixture.seed();
			const history: Message[] = [user(prefix), reply];
			await fixture.detour(history, turns);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);

			expect(fixture.requests).toEqual([
				{ path: "/v1/messages", model: messagesModelId },
				...Array.from({ length: turns }, () => ({ path: "/v1/responses", model: responsesModelId })),
				{ path: "/v1/messages", model: messagesModelId },
			]);
			expect(body.messages.map(textOf)).toEqual([
				prefix,
				replyText,
				...Array.from({ length: turns }, (_, i) => [`Other turn ${i + 1}`, replyText]).flat(),
				returnText,
			]);
			expect(body.tools).toEqual(initial.tools);
			expect(body.system).toEqual(initial.system);
			expect(body.messages.at(-1)).toEqual({
				role: "user",
				content: [{ type: "text", text: returnText, cache_control: cacheControl }],
			});
			expectBreakpoints(body, marks);
			if (turns === 10) {
				if (!frozenPayload) throw new Error("Expected the hook's frozen Messages payload");
				expectBreakpoints(frozenPayload, [21, 22]);
				expect(body.messages[0]).toEqual(initial.messages[0]);
			}
		});
	}

	it("treats each parallel call and result run as one lookback position", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const history: Message[] = [user(prefix), reply, user("Look up both values.")];
		const ids = ["toolu_alpha", "toolu_beta"];
		history.push({
			...savedReply(""),
			content: ids.map(id => ({ type: "toolCall", id, name: "lookup", arguments: {} })),
			stopReason: "toolUse",
		});
		for (const id of ids) {
			history.push({
				role: "toolResult",
				toolCallId: id,
				toolName: "lookup",
				content: [{ type: "text", text: `Value for ${id}` }],
				isError: false,
				timestamp: 1,
			});
		}
		history.push(savedReply("Both lookups finished."));
		// The tool turn takes four positions. Seven text turns put the older tail marker at distance 19.
		await fixture.detour(history, 7);
		const { body } = await fixture.sendMessages([...history, user(returnText)]);
		expect(body.messages[3]?.content).toMatchObject(ids.map(id => ({ type: "tool_use", id })));
		expect(body.messages[4]?.content).toMatchObject(ids.map(id => ({ type: "tool_result", tool_use_id: id })));
		expectBreakpoints(body, [19, 20]);
	});

	it("leaves the tail markers when the earlier text was edited", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const edited = `${prefix} with an edit.`;
		const { body } = await fixture.sendMessages(continuedHistory(user(edited), reply));
		expect(textOf(body.messages[0])).toBe(edited);
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers when the old text survives at a shifted index", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const { body } = await fixture.sendMessages([
			user("A new opening question."),
			savedReply("A new opening answer."),
			...continuedHistory(user(prefix), reply),
		]);
		expect(textOf(body.messages[2])).toBe(prefix);
		expectBreakpoints(body, [23, 24]);
	});

	it("leaves the tail markers after a rejected first request", async () => {
		const fixture = startFixture("rejected");
		const { body: rejected, reply } = await fixture.sendMessages([user(prefix)]);
		expectBreakpoints(rejected, [0]);
		expect(reply.stopReason).toBe("error");
		expect(reply.errorMessage).toContain("Fixture request rejected");
		// Give the rejected request the same later history as a successful write to test acceptance of the write.
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), savedReply(replyText)));
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers when the first response only reports a cache read", async () => {
		const fixture = startFixture("read-only");
		const { reply } = await fixture.seed(0);
		expect(reply.usage.cacheRead).toBe(4096);
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers when the response has no message_stop", async () => {
		const fixture = startFixture("incomplete");
		const { reply } = await fixture.seed();
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expectBreakpoints(body, [21, 22]);
	});

	const thinkingDrop = {
		type: "thinking_dropped",
		reason: "prefix_binding_mismatch",
		path: "messages.1.content.0",
	};
	const dropReports = { delta: [thinkingDrop] };
	const lateUnknownReports = [{ ...thinkingDrop, type: "unknown" }];
	it.each([
		{ name: "restores after the first drop report", reports: dropReports, marks: [3, 25] },
		{
			name: "restores after an opening drop report with no terminal report",
			reports: { start: [thinkingDrop] },
			marks: [3, 25],
		},
		{
			name: "restores after an identical repeat report",
			reports: { start: [thinkingDrop], ...dropReports },
			marks: [3, 25],
		},
		{
			name: "restores a singleton first reported in the terminal frame after an empty opening report",
			reports: { start: [], ...dropReports },
			marks: [3, 25],
		},
		{
			name: "does not seed a checkpoint after a conflicting empty terminal report",
			reports: { start: [thinkingDrop], delta: [] },
			reportCount: 0,
			marks: [24, 25],
		},
		{
			name: "rejects a null terminal report after a recognized opening drop",
			reports: { start: [thinkingDrop], delta: null },
			marks: [24, 25],
		},
		{
			name: "rejects a null opening report before a recognized terminal drop",
			reports: { start: null, ...dropReports },
			marks: [24, 25],
		},
		{
			name: "retains ordinary admission for null-only reports",
			reports: { start: null, delta: null },
			reportCount: null,
			marks: [3, 25],
		},
		{
			name: "rejects a late transformation report after the terminal delta",
			reports: { start: [thinkingDrop], late: { frame: "delta" as const, reports: lateUnknownReports } },
			marks: [24, 25],
		},
		{
			name: "keeps message_stop as the response boundary despite a later transformation report",
			reports: { start: [thinkingDrop], late: { frame: "post-stop" as const, reports: lateUnknownReports } },
			marks: [3, 25],
		},
		{
			name: "keeps a late transformation report from changing ordinary admission",
			reports: { late: { frame: "delta" as const, reports: lateUnknownReports } },
			reportCount: null,
			marks: [3, 25],
		},
		{
			name: "rejects a late transformation report on a duplicate opening frame",
			reports: { start: [thinkingDrop], late: { frame: "start" as const, reports: lateUnknownReports } },
			marks: [24, 25],
		},
		{
			name: "ignores a write with an unknown initial report even if the terminal report is recognized",
			reports: { start: [{ ...thinkingDrop, type: "unknown" }], ...dropReports },
			marks: [24, 25],
		},
		{
			name: "ignores a write with a malformed report entry",
			reports: { delta: [thinkingDrop, { reason: "missing type" }] },
			marks: [24, 25],
		},
		{
			name: "ignores a drop report naming ordinary text",
			reports: { delta: [{ ...thinkingDrop, path: "messages.1.content.1" }] },
			marks: [24, 25],
		},
		{ name: "ignores a drop overlapping a message marker", reports: dropReports, overlap: true, marks: [24, 25] },
		{ name: "ignores a drop without a complete response", reports: dropReports, incomplete: true, marks: [24, 25] },
		{ name: "leaves the marker after changing the earlier input", reports: dropReports, edit: true, marks: [24, 25] },
		{
			name: "leaves the marker on a different route",
			reports: dropReports,
			scope: "route" as const,
			marks: [24, 25],
		},
		{
			name: "leaves the marker with a different issuer",
			reports: dropReports,
			scope: "credential" as const,
			marks: [24, 25],
		},
	])("$name", async ({ reports, reportCount, marks, overlap, incomplete, edit, scope }) => {
		const fixture = startFixture(incomplete ? "incomplete" : "write", {
			seedReports: reports,
			onPayload(payload, model) {
				const body = payload as MessageCreateParams;
				if (overlap && model?.api === "anthropic-messages" && body.messages.length === 3) {
					const first = body.messages[0]!;
					const content = body.messages[1]?.content;
					const text = Array.isArray(content) ? content[1] : undefined;
					if (text?.type === "text") delete text.cache_control;
					first.content = [{ type: "text", text: textOf(first), cache_control: cacheControl }];
				}
				return body;
			},
		});
		const history = replayThinkingHistory();
		const { body: initial, reply } = await fixture.sendMessages(history);
		expect(initial.thinking).toMatchObject({ block_binding: { prefix_mismatch_behavior: "drop_block" } });
		expect(reply.usage.cacheWrite).toBe(writtenTokens);
		expect(reply.inputTransformations?.length).toBe(reportCount === null ? undefined : (reportCount ?? 1));
		expectBreakpoints(initial, overlap ? [0, 3] : [2, 3]);
		history.push(reply);
		await fixture.detour(history, 10);
		if (edit) history[0] = user("Edited earlier question.");
		const { body } = await fixture.sendMessages([...history, user(returnText)], scope);
		expect(fixture.requests).toHaveLength(12);
		expect(body.messages[1]?.content).toMatchObject([
			{ type: "thinking", thinking: "Synthetic earlier thinking.", signature: "synthetic-bound-thinking" },
			{ type: "text", text: replyText },
		]);
		expectBreakpoints(body, [...marks]);
	});

	const fourDrops = Array.from({ length: 4 }, (_, block) => ({
		...thinkingDrop,
		path: `messages.1.content.${block}`,
	}));
	const sevenDrops = [
		...fourDrops,
		...Array.from({ length: 3 }, (_, block) => ({ ...thinkingDrop, path: `messages.3.content.${block}` })),
	];
	it.each([
		{ name: "restores after four drops in one message", reports: { delta: fourDrops }, restore: true },
		{
			name: "restores after seven drops across messages",
			reports: { start: sevenDrops },
			across: true,
			restore: true,
		},
		{
			name: "agrees on reordered complete drop reports",
			reports: { start: fourDrops, delta: fourDrops.toReversed() },
			restore: true,
		},
		{ name: "rejects a duplicate drop coordinate", reports: { delta: [...fourDrops, thinkingDrop] } },
		{
			name: "rejects two spellings of the same drop coordinate",
			reports: { delta: [...fourDrops, { ...thinkingDrop, path: "messages.01.content.00" }] },
		},
		{
			name: "rejects a list with a malformed drop entry",
			reports: { delta: [...fourDrops, { reason: thinkingDrop.reason }] },
		},
		{
			name: "rejects a list with an unknown drop type",
			reports: { delta: [{ ...thinkingDrop, type: "unknown" }, ...fourDrops.slice(1)] },
		},
		{
			name: "rejects a list with an unknown drop reason",
			reports: { delta: [{ ...thinkingDrop, reason: "unknown" }, ...fourDrops.slice(1)] },
		},
		{
			name: "rejects a list with an extra field in a drop report",
			reports: { delta: [{ ...thinkingDrop, extra: true }, ...fourDrops.slice(1)] },
		},
		{
			name: "rejects a report naming earlier assistant text",
			reports: { delta: [{ ...thinkingDrop, path: "messages.1.content.4" }, ...sevenDrops.slice(1)] },
			across: true,
		},
		{
			name: "rejects a list with an invalid drop coordinate",
			reports: { delta: [{ ...thinkingDrop, path: "messages.1.content.99" }, ...sevenDrops.slice(1)] },
			across: true,
		},
		{
			name: "rejects a list with a drop beyond the first marker",
			reports: { delta: sevenDrops },
			across: true,
			markerBeforeDrops: true,
		},
		{
			name: "rejects a changed drop set of the same size",
			reports: { start: sevenDrops.slice(0, 4), delta: sevenDrops.slice(3) },
			across: true,
		},
		{ name: "rejects a partial terminal drop report", reports: { start: fourDrops, delta: fourDrops.slice(0, 3) } },
		{ name: "rejects split drop reports", reports: { start: fourDrops.slice(0, 2), delta: fourDrops.slice(2) } },
		{ name: "rejects an empty replacement drop report", reports: { start: fourDrops, delta: [] } },
		{
			name: "restores multi-drop reports first populated on the terminal frame",
			reports: { start: [], delta: fourDrops },
			restore: true,
		},
		{ name: "rejects a later null report", reports: { start: fourDrops, delta: null } },
		{ name: "rejects an incomplete multi-drop response", reports: { delta: fourDrops }, incomplete: true },
		{ name: "rejects changed history after a multi-drop write", reports: { delta: fourDrops }, edit: true },
	])("$name", async ({ reports, across, markerBeforeDrops, restore, incomplete, edit }) => {
		const fixture = startFixture(incomplete ? "incomplete" : "write", {
			seedReports: reports,
			onPayload(payload, model) {
				const body = payload as MessageCreateParams;
				if (markerBeforeDrops && model?.api === "anthropic-messages" && body.messages.length === 5) {
					const earlier = body.messages[1]?.content;
					const later = body.messages[3]?.content;
					if (!Array.isArray(earlier) || !Array.isArray(later)) throw new Error("Expected thinking blocks");
					const first = earlier[4];
					const second = later[3];
					if (first?.type !== "text" || second?.type !== "text") throw new Error("Expected text after thinking");
					first.cache_control = cacheControl;
					delete second.cache_control;
				}
				return body;
			},
		});
		const history = replayThinkingHistory(4);
		if (across) history.push(replayThinkingHistory(3, 4)[1]!, user("Final synthetic seed."));
		const { body: initial, reply } = await fixture.sendMessages(history);
		expectBreakpoints(initial, markerBeforeDrops ? [5, 11] : across ? [10, 11] : [5, 6]);
		expect(reply.usage.cacheWrite).toBe(writtenTokens);
		history.push(reply);
		await fixture.detour(history, 10);
		if (edit) history[0] = user("Edited earlier question.");
		const { body } = await fixture.sendMessages([...history, user(returnText)]);
		expect(fixture.requests).toHaveLength(12);
		for (const index of across ? [1, 3] : [1]) {
			const replayed = body.messages[index]?.content;
			const sent = initial.messages[index]?.content;
			expect(Array.isArray(replayed) && Array.isArray(sent)).toBe(true);
			if (!Array.isArray(replayed) || !Array.isArray(sent)) throw new Error("Expected replayed thinking blocks");
			expect(replayed.filter(block => block.type === "thinking")).toEqual(
				sent.filter(block => block.type === "thinking"),
			);
			expect(sent.filter(block => block.type === "thinking")).toHaveLength(index === 1 ? 4 : 3);
		}
		expectBreakpoints(body, across ? [restore ? 11 : 32, 33] : [restore ? 6 : 27, 28]);
	});

	it.each([
		{ name: "accepts the empty opening placeholder", openingEmpty: true, replaces: true },
		{ name: "preserves the older write after an empty intermediate delta", deltaEmpty: true },
		{
			name: "keeps ordinary writes with empty delta reports eligible",
			deltaEmpty: true,
			ordinary: true,
			replaces: true,
		},
		{ name: "rejects a boolean opening count", openingCount: true },
		{ name: "rejects a string opening count", openingCount: "7000" },
		{ name: "rejects a boolean terminal count", terminalCount: true },
		{ name: "rejects a string terminal count", terminalCount: "7000" },
		{ name: "rejects a fractional terminal count", terminalCount: 7.5 },
		{ name: "rejects an unsafe terminal count", terminalCount: Number.MAX_SAFE_INTEGER + 1 },
		{
			name: "accepts the numeric count supplied by the terminal frame",
			openingCount: "7000",
			terminalCount: 7000,
			replaces: true,
		},
		{ name: "leaves ordinary write-count handling unchanged", terminalCount: "7000", ordinary: true, replaces: true },
	])(
		"checks transformed write evidence: $name",
		async ({ openingEmpty, deltaEmpty, openingCount, terminalCount, ordinary, replaces }) => {
			const fixture = startFixture("write", {
				seedReports: {},
				repeatWire(wire, headers) {
					const opening = wire.replace(/event: message_start\ndata: (.+)\n\n/, (_, data: string) => {
						const event = JSON.parse(data);
						if (openingEmpty) event.message.input_transformations = [];
						if (openingCount !== undefined) event.message.usage.cache_creation_input_tokens = openingCount;
						return `event: message_start\ndata: ${JSON.stringify(event)}\n\n`;
					});
					const terminal = opening.replace(/event: message_delta\ndata: (.+)\n\n/, (_, data: string) => {
						const event = JSON.parse(data);
						event.input_transformations = ordinary ? [] : fourDrops;
						if (terminalCount !== undefined) event.usage.cache_creation_input_tokens = terminalCount;
						const intermediate = deltaEmpty
							? 'event: message_delta\ndata: {"type":"message_delta","input_transformations":[]}\n\n'
							: "";
						return `${intermediate}event: message_delta\ndata: ${JSON.stringify(event)}\n\n`;
					});
					return new Response(terminal, { headers });
				},
			});
			const history = replayThinkingHistory(4);
			const older = await fixture.sendMessages(history);
			expect(older.reply.usage.cacheWrite).toBe(writtenTokens);
			expectBreakpoints(older.body, [5, 6]);
			history.push(older.reply, user("A newer cache boundary."));
			const newer = await fixture.sendMessages(history);
			expectBreakpoints(newer.body, [7, 8]);
			expect(newer.reply.inputTransformations).toEqual(ordinary ? [] : fourDrops);
			expect<unknown>(newer.reply.usage.cacheWrite).toBe(terminalCount ?? openingCount ?? writtenTokens);
			history.push(newer.reply);
			await fixture.detour(history, 10);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);
			expect(fixture.requests).toHaveLength(13);
			expectBreakpoints(body, [replaces ? 8 : 6, 30]);
		},
	);

	const lateUsage = JSON.stringify({
		type: "message_delta",
		usage: { iterations: [{ type: "compaction", cache_creation_input_tokens: 7_000 }] },
	});
	const serverToolBlock = {
		type: "server_tool_use",
		id: "srvtoolu_fixture",
		name: "bash_code_execution",
		input: { command: "printf fixture" },
	};
	const serverStart = (index: number) =>
		JSON.stringify({
			type: "content_block_start",
			index,
			content_block: serverToolBlock,
		});
	const envelopeCases: {
		name: string;
		event: string;
		data: string;
		phase?: "content" | "active" | "post-stop";
		coherent?: boolean;
	}[] = [
		{ name: "usage after terminal delta", event: "message_delta", data: lateUsage },
		{
			name: "server tool counters after terminal delta",
			event: "message_delta",
			data: JSON.stringify({ type: "message_delta", usage: { server_tool_use: { web_search_requests: 1 } } }),
		},
		{ name: "server tool start after terminal delta", event: "content_block_start", data: serverStart(1) },
		{
			name: "discarded duplicate server tool start",
			event: "content_block_start",
			data: serverStart(0),
			phase: "content",
		},
		{
			name: "content delta after terminal delta",
			event: "content_block_delta",
			data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } }),
		},
		{
			name: "content stop after terminal delta",
			event: "content_block_stop",
			data: JSON.stringify({ type: "content_block_stop", index: 1 }),
		},
		{ name: "malformed payload dropped by decoder", event: "message_delta", data: "{", phase: "active" },
		{
			name: "discarded unknown delta on an open block",
			event: "content_block_delta",
			data: '{"type":"content_block_delta","index":0,"delta":{"type":"future_delta","data":"fixture"}}',
			phase: "content",
		},
		{ name: "mismatched payload type", event: "content_block_delta", data: '{"type":"ping"}' },
		{ name: "unclassified payload", event: "future_payload", data: '{"type":"future_payload"}' },
		{
			name: "regular usage before terminal delta",
			event: "message_delta",
			data: '{"type":"message_delta","delta":{},"usage":{"output_tokens":1}}',
			phase: "active",
			coherent: true,
		},
		{ name: "ping before message_stop", event: "ping", data: '{"type":"ping"}', coherent: true },
		{ name: "usage after message_stop", event: "message_delta", data: lateUsage, phase: "post-stop", coherent: true },
	];
	it.each(envelopeCases.flatMap(row => [true, false].map(transformed => ({ ...row, transformed }))))(
		"preserves cache admission boundaries for $name (transformed=$transformed)",
		async ({ event, data, phase, coherent, transformed }) => {
			const delivered = Promise.withResolvers<void>();
			const seen: string[] = [];
			const fixture = startFixture("write", {
				seedReports: transformed ? dropReports : {},
				seedStreamOptions: {
					waitForTerminalDrain: phase === "post-stop",
					onSseEvent(frame) {
						if (frame.event === event && frame.data === data) {
							seen.push("injected");
							delivered.resolve();
						} else {
							seen.push(frame.event ?? "unnamed");
						}
					},
				},
				seedWire(wire, headers) {
					const injected = `event: ${event}\ndata: ${data}\n\n`;
					if (phase === "post-stop") return new Response(wire + injected, { headers });
					const stop = wire.indexOf("event: message_stop\n");
					const insertion =
						phase === "content"
							? wire.indexOf("event: content_block_stop\n")
							: phase === "active"
								? wire.indexOf("event: message_delta\n")
								: stop;
					expect(insertion).toBeGreaterThan(0);
					expect(insertion).toBeLessThanOrEqual(stop);
					const encoder = new TextEncoder();
					return new Response(
						new ReadableStream<Uint8Array>({
							async start(controller) {
								controller.enqueue(
									encoder.encode(wire.slice(0, insertion) + injected + wire.slice(insertion, stop)),
								);
								// Wait for delivery, with a deadline only to fail an unobserved fixture frame.
								const deadline = AbortSignal.timeout(1_000);
								const fail = () => delivered.reject(new Error("Seed did not receive the injected frame"));
								deadline.addEventListener("abort", fail, { once: true });
								try {
									await delivered.promise;
								} finally {
									deadline.removeEventListener("abort", fail);
								}
								controller.enqueue(encoder.encode(wire.slice(stop)));
								controller.close();
							},
						}),
						{ headers },
					);
				},
			});
			const history = replayThinkingHistory();
			const { body: initial, reply } = await fixture.sendMessages(history);
			expectBreakpoints(initial, [2, 3]);
			const injected = seen.indexOf("injected");
			const stop = seen.indexOf("message_stop");
			expect(seen.filter(frame => frame === "injected")).toHaveLength(1);
			expect(stop).toBeGreaterThan(0);
			if (phase === "post-stop") expect(injected).toBeGreaterThan(stop);
			else expect(injected).toBeLessThan(stop);
			expect(reply.content).toMatchObject([{ type: "text", text: replyText }]);
			expect(reply.content).toHaveLength(1);
			expect(reply.usage.cacheWrite).toBe(writtenTokens);
			expect(reply.inputTransformations).toEqual(transformed ? [thinkingDrop] : undefined);
			history.push(reply);
			await fixture.detour(history, 10);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);
			expect(fixture.requests).toHaveLength(12);
			expectBreakpoints(body, !transformed || coherent ? [3, 25] : [24, 25]);
		},
	);

	it.each([{ transformed: true }, { transformed: false }])(
		"preserves admission boundaries for discarded opening content (transformed=$transformed)",
		async ({ transformed }) => {
			const openingContent = `"content":${JSON.stringify([serverToolBlock])}`;
			let sawOpeningContent = false;
			const fixture = startFixture("write", {
				seedReports: transformed ? dropReports : {},
				seedStreamOptions: {
					onSseEvent(frame) {
						if (frame.event === "message_start" && frame.data.includes(openingContent)) {
							sawOpeningContent = true;
						}
					},
				},
				seedWire(wire, headers) {
					const firstFrameEnd = wire.indexOf("\n\n");
					expect(firstFrameEnd).toBeGreaterThan(0);
					const opening = wire.slice(0, firstFrameEnd);
					expect(opening).toContain('"content":[]');
					return new Response(opening.replace('"content":[]', openingContent) + wire.slice(firstFrameEnd), {
						headers,
					});
				},
			});
			const history = replayThinkingHistory();
			const { body: initial, reply } = await fixture.sendMessages(history);
			expect(sawOpeningContent).toBe(true);
			expectBreakpoints(initial, [2, 3]);
			expect(reply.content).toMatchObject([{ type: "text", text: replyText }]);
			expect(reply.content).toHaveLength(1);
			expect(reply.usage.cacheWrite).toBe(writtenTokens);
			expect(reply.inputTransformations).toEqual(transformed ? [thinkingDrop] : undefined);
			history.push(reply);
			await fixture.detour(history, 10);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);
			expect(fixture.requests).toHaveLength(12);
			expectBreakpoints(body, transformed ? [24, 25] : [3, 25]);
		},
	);

	it("does not renew a reported drop write from a later read without a report", async () => {
		const fixture = startFixture("write", { seedReports: dropReports, repeatCacheRead: writtenTokens });
		const startedAt = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(startedAt);
		try {
			const history = replayThinkingHistory();
			const { body: initial, reply } = await fixture.sendMessages(history);
			expectBreakpoints(initial, [2, 3]);
			expect(reply.inputTransformations).toEqual([thinkingDrop]);
			expect(reply.usage.cacheWrite).toBe(writtenTokens);
			clock.mockReturnValue(startedAt + 55 * 60_000);
			const { body: repeated, reply: read } = await fixture.sendMessages(history);
			expect(repeated).toEqual(initial);
			expect(read.inputTransformations).toBeUndefined();
			expect(read.usage.cacheRead).toBe(writtenTokens);
			expect(read.usage.cacheWrite).toBe(0);
			clock.mockReturnValue(startedAt + 65 * 60_000);
			history.push(reply);
			await fixture.detour(history, 10);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);
			expect(fixture.requests).toHaveLength(13);
			expectBreakpoints(body, [24, 25]);
		} finally {
			clock.mockRestore();
		}
	});

	const iterationOnlyWrite = {
		cache_creation_input_tokens: 0,
		cache_read_input_tokens: 0,
		iterations: [
			{ type: "compaction", cache_creation_input_tokens: writtenTokens },
			{ type: "message", cache_creation_input_tokens: 0 },
		],
	} as const;
	it.each([
		{
			name: "does not seed from a transformed iteration-only write",
			reports: dropReports,
			usage: iterationOnlyWrite,
			iterationOnly: true,
			marks: [24, 25],
		},
		{
			name: "does not seed a transformed write with server-tool usage",
			reports: dropReports,
			usage: { server_tool_use: { web_search_requests: 1 } },
			marks: [24, 25],
		},
		{
			name: "does not seed a transformed write when an omitted raw server tool ran",
			reports: dropReports,
			omittedTool: true,
			marks: [24, 25],
		},
		{
			name: "does not seed a transformed write with automatic top-level cache control",
			reports: dropReports,
			automatic: true,
			marks: [24, 25],
		},
		{
			name: "retains the ordinary checkpoint from a write reported in iterations",
			reports: {},
			usage: iterationOnlyWrite,
			iterationOnly: true,
			marks: [3, 25],
		},
	])("$name", async ({ reports, usage, iterationOnly, omittedTool, automatic, marks }) => {
		const fixture = startFixture(iterationOnly ? "read-only" : "write", {
			seedReports: reports,
			seedCacheRead: 0,
			seedUsageDelta: usage,
			seedOmittedTool: omittedTool,
			onPayload(payload, model) {
				const body = payload as MessageCreateParams;
				if (!automatic || model?.api !== "anthropic-messages" || body.messages.length !== 3) return body;
				const earlier = body.messages[1]?.content;
				const text = Array.isArray(earlier) ? earlier[1] : undefined;
				if (text?.type === "text") delete text.cache_control;
				return { ...body, cache_control: cacheControl };
			},
		});
		const history = replayThinkingHistory();
		const { body: initial, reply } = await fixture.sendMessages(history);
		expect(initial.thinking).toMatchObject({ block_binding: { prefix_mismatch_behavior: "drop_block" } });
		if (automatic) expect(initial).toHaveProperty("cache_control", cacheControl);
		expectBreakpoints(initial, automatic ? [3] : [2, 3]);
		expect(reply.inputTransformations).toEqual("delta" in reports ? [thinkingDrop] : undefined);
		expect(reply.usage.cacheWrite).toBe(writtenTokens);
		history.push(reply);
		await fixture.detour(history, 10);
		const { body } = await fixture.sendMessages([...history, user(returnText)]);
		expect(fixture.requests).toHaveLength(12);
		expectBreakpoints(body, [...marks]);
	});

	it("uses the earlier write after a complete token-limit response", async () => {
		const fixture = startFixture("length");
		const { reply } = await fixture.seed();
		expect(reply.stopReason).toBe("length");
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expectBreakpoints(body, [0, 22]);
	});

	it("keeps a short marker from getting ahead of a longer-lived message marker", async () => {
		const fixture = startFixture("write", {
			cacheRetention: "short",
			onPayload: payload => {
				const body = payload as MessageCreateParams;
				for (const tool of body.tools ?? []) delete tool.cache_control;
				if (Array.isArray(body.system)) body.system.at(-1)!.cache_control = cacheControl;
				const earlier = body.messages.at(-2)?.content;
				const block = Array.isArray(earlier) ? earlier.at(-1) : undefined;
				if (block?.type === "text") block.cache_control = cacheControl;
				return body;
			},
		});
		const { body: first, reply } = await fixture.sendMessages([user(prefix)]);
		expect(first.messages[0]?.content).toEqual([
			{ type: "text", text: prefix, cache_control: { type: "ephemeral" } },
		]);
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
		expect(body.messages[0]?.content).toBe(prefix);
		expect(body.messages[21]?.content).toMatchObject([{ cache_control: cacheControl }]);
		expect(body.messages[22]?.content).toEqual([
			{ type: "text", text: returnText, cache_control: { type: "ephemeral" } },
		]);
	});

	it("leaves the tail markers when the outgoing gateway credential changes", async () => {
		const fixture = startFixture("write", { provider: "anthropic" });
		await withEnv({ ANTHROPIC_CUSTOM_HEADERS: "X-Fixture-Key: first" }, async () => {
			const { reply } = await fixture.seed();
			await withEnv({ ANTHROPIC_CUSTOM_HEADERS: "X-Fixture-Key: second" }, async () => {
				const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
				expect(fixture.gatewayKeys).toEqual(["first", "second"]);
				expectBreakpoints(body, [21, 22]);
			});
		});
	});

	it.each([
		{ name: "restores position zero after the gateway's token was renewed", subject: "worker", marks: [0, 22] },
		{ name: "leaves the tail markers when the gateway's token names another identity", subject: "other", marks: [21, 22] },
	])("$name", async ({ subject, marks }) => {
		const fixture = startFixture();
		const { reply } = await fixture.sendMessages([user(prefix)], { apiKey: identityToken("worker", 1_800_000_000) });
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply), {
			apiKey: identityToken(subject, 1_800_002_880),
		});
		expectBreakpoints(body, marks);
	});

	it("keeps the earlier write after a different Messages model writes to its cache", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const other = await fixture.sendMessages([user(prefix), reply, user("Ask the other model.")], "model");
		expect(other.reply.usage.cacheWrite).toBe(writtenTokens);
		const history = continuedHistory(user(prefix), reply);
		history.splice(2, 2, user("Ask the other model."), other.reply);
		const { body } = await fixture.sendMessages(history);
		expect(fixture.requests.map(request => request.model)).toEqual([
			messagesModelId,
			otherMessagesModelId,
			messagesModelId,
		]);
		expectBreakpoints(body, [0, 22]);
	});

	it.each([
		{ scope: "session", path: "/v1/messages", model: messagesModelId },
		{ scope: "model", path: "/v1/messages", model: otherMessagesModelId },
		{ scope: "route", path: "/mirror/v1/messages", model: messagesModelId },
	] as const)("leaves the tail markers on a different $scope", async ({ scope, path, model }) => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply), scope);
		expect(fixture.requests).toEqual([
			{ path: "/v1/messages", model: messagesModelId },
			{ path, model },
		]);
		expectBreakpoints(body, [21, 22]);
	});

	it("leaves the tail markers after the one-hour cache write expires", async () => {
		const fixture = startFixture();
		const { reply } = await fixture.seed();
		const afterExpiry = Date.now() + 61 * 60_000;
		const clock = spyOn(Date, "now").mockReturnValue(afterExpiry);
		try {
			const { body } = await fixture.sendMessages(continuedHistory(user(prefix), reply));
			expectBreakpoints(body, [21, 22]);
		} finally {
			clock.mockRestore();
		}
	});

	it.each([
		{ name: "refreshes an exact read through the saved breakpoint", cacheRead: writtenTokens + 512, marks: [0, 22] },
		{ name: "does not refresh a read of just the head", cacheRead: 512, marks: [21, 22] },
		{ name: "requires the entire original cached extent", cacheRead: writtenTokens, marks: [21, 22] },
		{
			name: "does not refresh a different prefix with the same token count",
			cacheRead: writtenTokens + 512,
			edit: true,
			marks: [21, 22],
		},
		{
			name: "does not refresh from summed reads in multiple iterations",
			cacheRead: writtenTokens + 512,
			repeatUsageDelta: {
				iterations: [
					{ type: "compaction", cache_read_input_tokens: 2281 },
					{ type: "message", cache_read_input_tokens: 2281 },
				],
			},
			marks: [21, 22],
		},
		{
			name: "does not refresh from server-tool cache totals",
			cacheRead: writtenTokens + 512,
			repeatUsageDelta: {
				cache_read_input_tokens: writtenTokens + 512,
				server_tool_use: { web_search_requests: 1 },
			},
			marks: [21, 22],
		},
		{
			name: "does not refresh when an omitted server tool ran without usage counters",
			cacheRead: writtenTokens + 512,
			repeatUsageDelta: { cache_read_input_tokens: writtenTokens + 512 },
			repeatOmittedTool: true,
			marks: [21, 22],
		},
		{
			name: "does not refresh a boundary whose written extent came from multiple iterations",
			cacheRead: writtenTokens + 512,
			seedUsageDelta: {
				iterations: [
					{ type: "compaction", cache_read_input_tokens: 256, cache_creation_input_tokens: 2025 },
					{ type: "message", cache_read_input_tokens: 256, cache_creation_input_tokens: 2025 },
				],
			},
			marks: [21, 22],
		},
	])("$name", async ({ cacheRead, edit, marks, repeatUsageDelta, seedUsageDelta, repeatOmittedTool }) => {
		const fixture = startFixture("write", {
			seedCacheRead: 512,
			repeatCacheRead: repeatUsageDelta ? 512 : cacheRead,
			seedUsageDelta,
			repeatUsageDelta,
			repeatOmittedTool,
		});
		const startedAt = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(startedAt);
		try {
			const { body: initial, reply } = await fixture.seed();
			expect(reply.usage.cacheRead).toBe(512);
			clock.mockReturnValue(startedAt + 55 * 60_000);
			const { body: repeated, reply: read } = await fixture.sendMessages([
				user(edit ? `${prefix} (edited)` : prefix),
			]);
			expect(read.usage.cacheRead).toBe(cacheRead);
			expect(read.usage.cacheWrite).toBe(0);
			if (repeatOmittedTool) {
				expect(JSON.parse(JSON.stringify(read.content))).toEqual([{ type: "text", text: replyText }]);
				expect(read.inputTransformations).toBeUndefined();
			}
			if (edit) expect(textOf(repeated.messages[0]!)).not.toBe(prefix);
			else expect(repeated).toEqual(initial);
			expectBreakpoints(repeated, [0]);

			clock.mockReturnValue(startedAt + 65 * 60_000);
			const history = [user(prefix), reply];
			await fixture.detour(history, 10);
			const { body } = await fixture.sendMessages([...history, user(returnText)]);
			expect(fixture.requests).toHaveLength(13);
			expectBreakpoints(body, [...marks]);
			if (marks[0] === 0) expect(body.messages[0]).toEqual(initial.messages[0]);
		} finally {
			clock.mockRestore();
		}
	});
});

function expectBreakpoints(body: MessageCreateParams, positions: number[]): void {
	const tools = body.tools?.flatMap(tool => (tool.cache_control ? [tool.cache_control] : []));
	const system = Array.isArray(body.system)
		? body.system.flatMap(block => (block.cache_control ? [block.cache_control] : []))
		: [];
	expect(tools).toEqual([cacheControl]);
	expect(system).toEqual([cacheControl]);

	const actual: number[] = [];
	let position = -1;
	let previousType: string | undefined;
	for (const message of body.messages) {
		const blocks = typeof message.content === "string" ? [{ type: "text" }] : message.content;
		for (const block of blocks) {
			if (block.type !== previousType || (block.type !== "tool_use" && block.type !== "tool_result")) position++;
			if ("cache_control" in block && block.cache_control) {
				actual.push(position);
				expect(block.cache_control).toEqual(cacheControl);
			}
			previousType = block.type;
		}
	}
	expect(actual).toEqual(positions);
	expect(actual.length + (tools?.length ?? 0) + system.length).toBeLessThanOrEqual(4);
}

function textOf(message: MessageParam): string {
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

function user(content: string): Message {
	return { role: "user", content, timestamp: 1 };
}

function savedReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "loopback-messages",
		model: messagesModelId,
		content: [{ type: "text", text }],
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function replayThinkingHistory(count = 1, offset = 0): Message[] {
	const assistant = savedReply(replyText);
	for (let index = count - 1; index >= 0; index--) {
		const ordinal = index + offset;
		assistant.content.unshift({
			type: "thinking",
			thinking: ordinal ? `Synthetic earlier thinking ${ordinal}.` : "Synthetic earlier thinking.",
			thinkingSignature: ordinal ? `synthetic-bound-thinking-${ordinal}` : "synthetic-bound-thinking",
		});
	}
	return [user("An earlier question."), assistant, user(prefix)];
}

function continuedHistory(first: Message, reply: AssistantMessage): Message[] {
	const history = [first, reply];
	for (let turn = 1; turn <= 10; turn++) {
		history.push(user(`Other turn ${turn}`), savedReply(`Stored reply ${turn}`));
	}
	history.push(user(returnText));
	return history;
}

/** A signed token as a cluster gives it to a pod, one hour from `issuedAt` (seconds). */
function identityToken(subject: string, issuedAt: number): string {
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const claims = { iss: "https://cluster.test", sub: subject, aud: ["gateway"], iat: issuedAt, exp: issuedAt + 3600 };
	return `${part({ alg: "none" })}.${part(claims)}.signature`;
}

type FixtureUsageDelta = Omit<AnthropicWireUsage, "iterations"> & {
	iterations?: Readonly<AnthropicWireUsage["iterations"]>;
};

type FixtureTransformations = {
	start?: readonly unknown[] | null;
	delta?: readonly unknown[] | null;
	late?: { frame: "delta" | "post-stop" | "start"; reports: readonly unknown[] };
};

function messagesResponse(
	model: string,
	id: number,
	cacheWrite: number,
	cacheRead: number,
	stop: "end_turn" | "max_tokens",
	complete: boolean,
	usageDelta?: FixtureUsageDelta,
	omittedTool = false,
	transformations?: FixtureTransformations,
	wrapWire?: (wire: string, headers: Record<string, string>) => Response,
): Response {
	const late = transformations?.late;
	const lateFrame =
		late?.frame === "start"
			? { type: "message_start", message: { input_transformations: late.reports } }
			: { type: "message_delta", input_transformations: late?.reports };
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${id}`,
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				input_transformations: transformations?.start,
				usage: {
					input_tokens: 12,
					output_tokens: 0,
					cache_creation_input_tokens: cacheWrite,
					cache_read_input_tokens: cacheRead,
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: replyText } },
		{ type: "content_block_stop", index: 0 },
		...(omittedTool
			? [
					{
						type: "content_block_start",
						index: 1,
						content_block: {
							type: "server_tool_use",
							id: "srvtoolu_fixture",
							name: "bash_code_execution",
							input: { command: "printf fixture" },
						},
					},
					{ type: "content_block_stop", index: 1 },
					{
						type: "content_block_start",
						index: 2,
						content_block: {
							type: "bash_code_execution_tool_result",
							tool_use_id: "srvtoolu_fixture",
							content: {
								type: "bash_code_execution_result",
								stdout: "fixture",
								stderr: "",
								return_code: 0,
								content: [],
							},
						},
					},
					{ type: "content_block_stop", index: 2 },
				]
			: []),
		{
			type: "message_delta",
			delta: { stop_reason: stop, stop_sequence: null },
			input_transformations: transformations?.delta,
			usage: { output_tokens: 1, ...usageDelta },
		},
		...(late && late.frame !== "post-stop" ? [lateFrame] : []),
		...(complete ? [{ type: "message_stop" }] : []),
		...(late?.frame === "post-stop" ? [lateFrame] : []),
	];
	const wire = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	const headers = { "content-type": "text/event-stream" };
	return wrapWire ? wrapWire(wire, headers) : new Response(wire, { headers });
}

function responsesResponse(id: number): Response {
	const responseId = `resp_${id}`;
	const item = { id: `msg_${id}`, type: "message", role: "assistant" };
	const events = [
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: replyText },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text: replyText, annotations: [] }] },
		},
		{
			type: "response.completed",
			response: {
				id: responseId,
				status: "completed",
				usage: {
					input_tokens: 110,
					output_tokens: 1,
					total_tokens: 111,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

let stop: (() => void) | undefined;
afterEach(() => {
	stop?.();
	stop = undefined;
});

function startFixture(
	seedResponse: "write" | "rejected" | "read-only" | "incomplete" | "length" = "write",
	fixtureOptions?: {
		provider?: string;
		seedCacheRead?: number;
		repeatCacheRead?: number;
		seedUsageDelta?: FixtureUsageDelta;
		seedOmittedTool?: boolean;
		repeatUsageDelta?: FixtureUsageDelta;
		repeatOmittedTool?: boolean;
		seedReports?: FixtureTransformations;
		seedStreamOptions?: Pick<AnthropicOptions, "onSseEvent" | "waitForTerminalDrain">;
		seedWire?: (wire: string, headers: Record<string, string>) => Response;
		repeatWire?: (wire: string, headers: Record<string, string>) => Response;
	} & Pick<StreamOptions, "cacheRetention" | "onPayload">,
) {
	const requests: { path: string; model: string }[] = [];
	const gatewayKeys: (string | null)[] = [];
	const messageBodies: MessageCreateParams[] = [];
	const state = new Map<string, ProviderSessionState>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const raw = await request.arrayBuffer();
			const bytes = request.headers.get("content-encoding") === "gzip" ? Bun.gunzipSync(new Uint8Array(raw)) : raw;
			const body = JSON.parse(new TextDecoder().decode(bytes)) as MessageCreateParams;
			const id = requests.push({ path, model: body.model });
			if (path === "/v1/responses") return responsesResponse(id);
			if (path !== "/v1/messages" && path !== "/mirror/v1/messages") return new Response(null, { status: 404 });
			messageBodies.push(body);
			gatewayKeys.push(request.headers.get("x-fixture-key"));
			if (id === 1 && seedResponse === "rejected") {
				return Response.json(
					{ type: "error", error: { type: "invalid_request_error", message: "Fixture request rejected" } },
					{ status: 400 },
				);
			}
			const repeatCacheRead = id === 2 ? fixtureOptions?.repeatCacheRead : undefined;
			return messagesResponse(
				body.model,
				id,
				repeatCacheRead === undefined &&
					(seedResponse === "write" || (id === 1 && (seedResponse === "incomplete" || seedResponse === "length")))
					? writtenTokens
					: 0,
				repeatCacheRead ??
					(id === 1 ? (fixtureOptions?.seedCacheRead ?? (seedResponse === "read-only" ? 4096 : 0)) : 0),
				id === 1 && seedResponse === "length" ? "max_tokens" : "end_turn",
				id !== 1 || seedResponse !== "incomplete",
				id === 1 ? fixtureOptions?.seedUsageDelta : id === 2 ? fixtureOptions?.repeatUsageDelta : undefined,
				id === 1
					? fixtureOptions?.seedOmittedTool === true
					: id === 2 && fixtureOptions?.repeatOmittedTool === true,
				id === 1 ? fixtureOptions?.seedReports : undefined,
				id === 1 ? fixtureOptions?.seedWire : id === 2 ? fixtureOptions?.repeatWire : undefined,
			);
		},
	});
	stop = () => {
		for (const provider of state.values()) provider.close();
		void server.stop(true);
	};

	const limits = {
		contextWindow: 200_000,
		maxTokens: 8192,
		input: ["text"] as ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const messagesModel = (id: string, path = "") =>
		buildModel({
			...limits,
			id,
			name: id,
			api: "anthropic-messages",
			provider: fixtureOptions?.provider ?? "loopback-messages",
			baseUrl: `${server.url.origin}${path}`,
			reasoning: fixtureOptions?.seedReports !== undefined,
			compat: {
				supportsLongCacheRetention: true,
				...(fixtureOptions?.seedReports ? { supportsThinkingBindingControls: true } : {}),
			},
			promptCacheConfig: { long: 3600 },
		});
	const responsesModel = buildModel({
		...limits,
		id: responsesModelId,
		name: responsesModelId,
		api: "openai-responses",
		provider: "loopback-responses",
		baseUrl: `${server.url.origin}/v1`,
	});
	const options: StreamOptions = {
		apiKey: "sk-test",
		cacheRetention: fixtureOptions?.cacheRetention ?? "long",
		statefulResponses: false,
		sessionId: "return-cache-session",
		providerSessionState: state,
		onPayload: fixtureOptions?.onPayload ?? (payload => payload),
		wrapTransport: next => (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.origin !== server.url.origin) throw new Error("Expected a loopback request");
			return next(input, init);
		},
	};
	const context = (messages: Message[]): Context => ({
		messages,
		systemPrompt: ["Answer in plain text."],
		tools: [
			{ name: "lookup", description: "Look up a fixture value", parameters: { type: "object", properties: {} } },
		],
	});

	async function sendMessages(
		history: Message[],
		scope?: "session" | "model" | "route" | "credential" | { apiKey: string },
	) {
		const modelId = scope === "model" ? otherMessagesModelId : messagesModelId;
		const model = messagesModel(modelId, scope === "route" ? "/mirror" : "");
		const before = messageBodies.length;
		const reply = await streamAnthropic(model, context(history), {
			...options,
			...(before === 0 ? fixtureOptions?.seedStreamOptions : undefined),
			apiKey:
				typeof scope === "object" ? scope.apiKey : scope === "credential" ? "sk-other-fixture" : options.apiKey,
			reasoning: fixtureOptions?.seedReports ? Effort.Medium : undefined,
			sessionId: scope === "session" ? "other-return-cache-session" : options.sessionId,
		}).result();
		const body = messageBodies[before];
		if (!body) throw new Error(`No Messages request received: ${reply.errorMessage ?? reply.stopReason}`);
		expect(messageBodies).toHaveLength(before + 1);
		if (before === 0 && seedResponse === "length") expect(reply.stopReason).toBe("length");
		else if (before > 0 || seedResponse !== "rejected") expect(reply.stopReason).toBe("stop");
		return { body, reply };
	}

	return {
		requests,
		gatewayKeys,
		sendMessages,
		async seed(cacheWrite = writtenTokens) {
			const sent = await sendMessages([user(prefix)]);
			expect(sent.reply.usage.cacheWrite).toBe(cacheWrite);
			expect(sent.body.messages).toEqual([
				{ role: "user", content: [{ type: "text", text: prefix, cache_control: cacheControl }] },
			]);
			expectBreakpoints(sent.body, [0]);
			return sent;
		},
		async detour(history: Message[], turns: number) {
			for (let turn = 1; turn <= turns; turn++) {
				history.push(user(`Other turn ${turn}`));
				const reply = await streamOpenAIResponses(responsesModel, context(history), {
					...options,
					preferWebsockets: false,
				}).result();
				expect(reply.stopReason).toBe("stop");
				expect(reply.content).toMatchObject([{ type: "text", text: replyText }]);
				history.push(reply);
			}
		},
	};
}
